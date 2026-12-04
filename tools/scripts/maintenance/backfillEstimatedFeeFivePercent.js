const fs = require('fs');
const mongoose = require('mongoose');
const config = require('../../../src/config');
const Snapshot = require('../../../src/modules/finance/models/financeSnapshot.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const Fee = require('../../../src/modules/finance/models/marketplaceFeeLine.model');
const audit = require('../../../src/modules/audit/public');
const { MARKETPLACE_FEE_ESTIMATE_BPS } = require('../../../src/modules/finance/constants/finance.constants');

const backupPath = 'C:/Users/admin/.codex/visualizations/2026/11/30/01a22b4f-b7f7-7f62-8278-3d7544be53b2/fee-15-to-5-backfill-before-2026-12-03.json';
const isCancelled = item => [item?.status, item?.externalStatus].some(value => ['CANCELLED', 'CANCELED'].includes(String(value || '').toUpperCase()));
function feeUpdate(snapshot, item, hasFeeEvidence) {
  if (snapshot.feeSource !== 'ESTIMATED_15_PERCENT' || snapshot.feeConfidence !== 'ESTIMATED') return { reason: 'not_estimated_15' };
  if (!item) return { reason: 'missing_item' };
  if (hasFeeEvidence || item.finance?.feeAmount != null || item.externalData?.finance?.feeAmount != null) return { reason: 'actual_fee_evidence' };
  if ([item.status, item.externalStatus].some(x => String(x || '').toUpperCase().includes('PARTIALLY_CANCEL'))) return { reason: 'partial_cancellation' };
  const gross = (item.price?.itemPriceAmount || 0) + (item.price?.shippingPriceAmount || 0);
  if (!Number.isSafeInteger(gross) || gross < 0 || snapshot.customerPaidAmount !== gross || !Number.isSafeInteger(snapshot.feeAmount)) return { reason: 'gross_or_fee_mismatch' };
  const cancelled = isCancelled(item);
  if ((snapshot.financialStatus === 'CANCELLED') !== cancelled) return { reason: 'status_mismatch' };
  if (!cancelled && snapshot.feeAmount !== Math.round(gross * 0.15)) return { reason: 'old_fee_mismatch' };
  const feeAmount = cancelled ? 0 : Math.round(gross * MARKETPLACE_FEE_ESTIMATE_BPS / 10000);
  const delta = snapshot.feeAmount - feeAmount;
  const update = { feeAmount, feeSource: 'ESTIMATED_5_PERCENT' };
  const before = snapshot.calculationVersion === 2 ? snapshot.profitBeforeAdsAmount : snapshot.grossProfitAmount;
  if (before != null) {
    update.grossProfitAmount = before + delta;
    update.grossMarginBps = gross > 0 ? Math.round(update.grossProfitAmount / gross * 10000) : null;
    if (snapshot.calculationVersion === 2) update.profitBeforeAdsAmount = update.grossProfitAmount;
  } else if (snapshot.calculationVersion === 2 && snapshot.grossProfitAmount != null) {
    return { reason: 'profit_fields_inconsistent' };
  }
  return { update };
}

async function feeEvidence(item, session) {
  const opts = session ? { session } : {};
  return Boolean(await Fee.findOne({ $or: [
    { orderItemId: item._id, 'allocations.0': { $exists: false } },
    { 'allocations.orderItemId': item._id },
    { orderId: item.orderId, orderItemId: null, 'allocations.0': { $exists: false } },
  ] }, { _id: 1 }, opts).lean());
}

async function run({ apply = false, backupFile = backupPath } = {}) {
  await mongoose.connect(config.database.uri, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
  try {
    if (mongoose.connection.name !== 'lng_web_be') throw new Error('Unexpected database');
    const snapshots = await Snapshot.find({ feeSource: 'ESTIMATED_15_PERCENT', feeConfidence: 'ESTIMATED' }).sort({ _id: 1 }).lean();
    const items = await OrderItem.find({ _id: { $in: snapshots.map(x => x.orderItemId) } }).lean();
    const byId = new Map(items.map(item => [String(item._id), item]));
    const candidates = [];
    const skipped = {};
    for (const snapshot of snapshots) {
      const item = byId.get(String(snapshot.orderItemId));
      const evidence = item ? await feeEvidence(item) : false;
      const result = feeUpdate(snapshot, item, evidence);
      if (result.reason) { skipped[result.reason] = (skipped[result.reason] || 0) + 1; continue; }
      candidates.push({ snapshot, item, update: result.update });
    }
    const summary = { database: mongoose.connection.name, apply, scanned: snapshots.length, eligible: candidates.length, skipped,
      cancelled: candidates.filter(x => isCancelled(x.item)).length,
      byCurrency: candidates.reduce((groups, x) => { const currency = x.snapshot.currency || 'UNKNOWN';
        groups[currency] ||= { count: 0, beforeMinor: 0, afterMinor: 0 }; groups[currency].count++;
        groups[currency].beforeMinor += x.snapshot.feeAmount; groups[currency].afterMinor += x.update.feeAmount; return groups; }, {}) };
    if (!apply) return summary;
    fs.writeFileSync(backupFile, JSON.stringify({ database: mongoose.connection.name, createdAt: new Date(),
      snapshots: candidates.map(x => x.snapshot) }, null, 2), { flag: 'wx', mode: 0o600 });
    const result = { updated: 0, skippedChanged: [], failed: [], backupPath: backupFile };
    for (const entry of candidates) {
      const itemId = String(entry.item._id);
      const session = await mongoose.startSession();
      try {
        let changed = false;
        await session.withTransaction(async () => {
          const current = await Snapshot.findOne({ _id: entry.snapshot._id, updatedAt: entry.snapshot.updatedAt }, null, { session }).lean();
          const item = await OrderItem.findById(itemId, null, { session }).lean();
          if (!current || !item || String(item.updatedAt) !== String(entry.item.updatedAt)) { changed = true; return; }
          const next = feeUpdate(current, item, await feeEvidence(item, session));
          if (next.reason) { changed = true; return; }
          const write = await Snapshot.updateOne({ _id: current._id, updatedAt: current.updatedAt }, { $set: next.update }, { session, runValidators: true });
          if (write.modifiedCount !== 1) throw new Error('Concurrent snapshot change');
          await audit.record({ actorType: 'SYSTEM', actorAccountId: null, actorSnapshot: {}, action: 'FINANCE_ESTIMATED_FEE_BACKFILL',
            entityType: 'ORDER_ITEM', entityId: itemId, scopeType: 'SHOP', scopeId: String(item.shopId), outcome: 'SUCCEEDED', source: 'SYSTEM',
            metadata: { previousFee: current.feeAmount, newFee: next.update.feeAmount, previousSource: current.feeSource, newSource: next.update.feeSource },
            deduplicationKey: `finance-estimated-fee-5pct-${itemId}-20261203` }, { session });
        });
        if (changed) result.skippedChanged.push(itemId); else result.updated++;
      } catch (error) { result.failed.push({ itemId, message: error.message }); }
      finally { await session.endSession(); }
    }
    return { ...summary, ...result };
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) run({ apply: process.argv.includes('--apply'), backupFile: process.argv.find(arg => arg.startsWith('--backup='))?.slice(9) || backupPath })
  .then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
  .catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
module.exports = { feeUpdate, run };
