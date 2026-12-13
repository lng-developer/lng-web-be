const fs = require('fs');
const mongoose = require('mongoose');
const config = require('../../../src/config');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const Snapshot = require('../../../src/modules/finance/models/financeSnapshot.model');
const planRepository = require('../../../src/modules/mapping/repositories/fulfillmentPlan.repository');
const Task = require('../../../src/modules/production/models/productionTask.model');
const Submission = require('../../../src/modules/vendorSubmission/models/vendorSubmission.model');
const Shipment = require('../../../src/modules/shipment/models/shipment.model');
const { calculateSnapshotFinancials } = require('../../../src/modules/finance/services/financeCalculation.service');
const { unpackBsonFields } = require('../../../src/shared/utils/packedBson');
const audit = require('../../../src/modules/audit/public');

const itemIds = [
  '6ad02dae42f08abb13473892', '6ad02db042f08abb134738a2', '6ad02db242f08abb134738b3',
  '6ad02db442f08abb134738c3', '6ad0b8af4b657d27af091767', '6ad0b8b14b657d27af091770',
  '6ad0b8b34b657d27af091779', '6ad0b8b54b657d27af091782', '6ad0b8b74b657d27af09178b',
  '6ad0b8b84b657d27af09178d', '6ad0b8b84b657d27af09178f', '6b10d5230426d3e940980a30',
];
const backupPath = 'C:/Users/admin/.codex/visualizations/2026/11/30/01a22b4f-b7f7-7f62-8278-3d7544be53b2/cancelled-cost-before-2026-12-03.json';

async function inspect(itemId, session) {
  const opts = session ? { session } : {};
  const item = await OrderItem.findById(itemId, null, opts).lean();
  const snapshot = unpackBsonFields(await Snapshot.findOne({ orderItemId: itemId }, null, opts).lean());
  const plan = await planRepository.findByOrderItem(itemId, opts);
  const task = await Task.findOne({ orderItemId: itemId }, { _id: 1 }, opts).lean();
  const submission = await Submission.findOne({ orderItemId: itemId }, { _id: 1 }, opts).lean();
  const shipment = await Shipment.findOne({ orderItemId: itemId }, { _id: 1 }, opts).lean();
  const cancelled = ['CANCELLED', 'CANCELED'].includes(item?.status) || ['CANCELLED', 'CANCELED'].includes(item?.externalStatus);
  const unmatched = !plan || (plan.status === 'BLOCKED' && !plan.snapshot?.vendor && !plan.snapshot?.vendorProduct
    && !plan.snapshot?.vendorCostCenter && !plan.snapshot?.costEstimate);
  const oldCost = snapshot?.calculationVersion === 2 ? snapshot.effectiveFulfillmentCostAmount : snapshot?.totalCostAmount;
  if (!item || !snapshot || !cancelled || !unmatched || task || submission || shipment
      || snapshot.actualVendorTotalAmount != null || oldCost != null) return null;
  const canonical = calculateSnapshotFinancials({ ...snapshot, financialStatus: 'CANCELLED',
    costStatus: 'PRESENT', totalCostAmount: 0, costLines: [] });
  if (canonical.effectiveFulfillmentCostAmount !== 0 || canonical.profitBeforeAdsAmount == null) throw new Error(`Unexpected calculation for ${itemId}`);
  const calculatedAt = new Date();
  const update = {
    financialStatus: 'CANCELLED', netRevenueAmount: 0, baseCostAmount: 0, totalCostAmount: 0,
    costLines: [], costBasis: 'RATE_CARD', snapshotStatus: 'ESTIMATED', missingCostReason: null,
    ...canonical, grossProfitAmount: canonical.profitBeforeAdsAmount,
    grossMarginBps: snapshot.customerPaidAmount > 0 ? Math.round(canonical.profitBeforeAdsAmount / snapshot.customerPaidAmount * 10000) : null,
    calculatedAt, calculationHistory: [{ calculationVersion: canonical.calculationVersion, calculatedAt,
      snapshotStatus: 'ESTIMATED', costStatus: canonical.costStatus, missingCostReason: null }, ...(snapshot.calculationHistory || [])].slice(0, 20),
  };
  return { item, snapshot, update };
}

async function run({ apply = false } = {}) {
  await mongoose.connect(config.database.uri, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
  try {
    if (mongoose.connection.name !== 'lng_web_be') throw new Error('Unexpected database');
    const preview = [];
    for (const id of itemIds) {
      const candidate = await inspect(id);
      if (!candidate) throw new Error(`Item ${id} no longer meets the reviewed criteria`);
      preview.push(candidate);
    }
    const summary = { database: mongoose.connection.name, apply, items: preview.length,
      orders: new Set(preview.map(x => x.item.externalOrderId)).size,
      channels: preview.reduce((counts, x) => { const key = x.snapshot.salesChannelCode; counts[key] = (counts[key] || 0) + 1; return counts; }, {}),
      feesPreservedMinor: preview.reduce((sum, x) => sum + (x.snapshot.feeAmount || 0), 0),
      refundsPreservedMinor: preview.reduce((sum, x) => sum + (x.snapshot.refundAmount || 0), 0),
      staleFinancialStatus: preview.filter(x => x.snapshot.financialStatus !== 'CANCELLED').length,
      projectedProfitMinor: preview.reduce((sum, x) => sum + x.update.profitBeforeAdsAmount, 0) };
    if (!apply) return summary;
    fs.writeFileSync(backupPath, JSON.stringify({ database: mongoose.connection.name, createdAt: new Date(),
      snapshots: preview.map(x => x.snapshot) }, null, 2), { flag: 'wx' });
    const results = { updated: 0, skipped: [], failed: [], backupPath };
    for (const original of preview) {
      const id = String(original.item._id);
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const current = await inspect(id, session);
          if (!current || String(current.snapshot.updatedAt) !== String(original.snapshot.updatedAt)) {
            throw new Error('Record changed or no longer eligible');
          }
          const result = await Snapshot.updateOne({ _id: current.snapshot._id, updatedAt: current.snapshot.updatedAt },
            { $set: current.update, $unset: { _packedBson: 1 } }, { session, runValidators: true });
          if (result.modifiedCount !== 1) throw new Error('Concurrent snapshot change');
          await audit.record({ actorType: 'SYSTEM', actorAccountId: null, actorSnapshot: {},
            action: 'FINANCE_CANCELLED_ZERO_COST_BACKFILL', entityType: 'ORDER_ITEM', entityId: id,
            scopeType: 'SHOP', scopeId: String(current.item.shopId), outcome: 'SUCCEEDED', source: 'SYSTEM',
            metadata: { externalOrderId: current.item.externalOrderId, previousCost: null, newCost: 0,
              feePreserved: current.snapshot.feeAmount, refundPreserved: current.snapshot.refundAmount },
            deduplicationKey: `finance-cancelled-zero-cost-${id}-20261203` }, { session });
        });
        results.updated++;
      } catch (error) { results.failed.push({ itemId: id, message: error.message }); }
      finally { await session.endSession(); }
    }
    return { ...summary, ...results };
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) run({ apply: process.argv.includes('--apply') })
  .then(value => process.stdout.write(`${JSON.stringify(value)}\n`))
  .catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
module.exports = { inspect, run };
