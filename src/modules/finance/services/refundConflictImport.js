const { groups, sourceGroups, sameEvidence, fingerprint } = require('./refundConflictGroups');
const { splitRefundKey } = require('./financeImport.parser');
const repository = require('../repositories/financeRefundConflict.repository');
const { listForecastSources } = require('./financeForecastSource.service');
const { commit, linked } = require('./financeRefundConflict.service');

async function prepareTransactions(context, rows, retryRows) {
  const handled = new Set();
  if (context.salesChannelCode !== 'AMAZON') return handled;
  const refunds = rows.filter(splitRefundKey);
  const orders = [...new Set(refunds.map(row => row.externalOrderId))];
  const existing = await repository.list(context, orders);
  const byKey = new Map(existing.map(doc => [doc.row.dedupKey, doc]));
  for (const group of groups(context, refunds)) {
    const saved = byKey.get(group.row.dedupKey);
    if (!saved && !context.dryRun && group.batchId && !retryRows) await repository.remember(group);
    if (!saved || saved.decision === 'PENDING' || !sameEvidence(group, saved)) continue;
    if (group.row.transactionStatus === 'Released' && !context.dryRun && !retryRows) {
      await repository.markReleased(group);
    }
    for (const key of group.rowKeys) handled.add(key);
  }
  // A later partial file cannot overwrite a previous allocation or silently clear a review.
  for (const row of refunds) {
    const saved = byKey.get(row.dedupKey);
    if (!saved || handled.has(row.importKey)) continue;
    if (saved.decision === 'DUPLICATE' && !row.refundConflict && fingerprint(row) === saved.fingerprint) {
      if (row.transactionStatus === 'Released' && !context.dryRun && !retryRows) await repository.markReleased(saved);
      handled.add(row.importKey);
    } else {
      row.refundConflict = true;
    }
  }
  return handled;
}

function settlementItems(group, rows, eligible) {
  const { row } = group;
  const byItem = Map.groupBy(rows, line => line.externalItemId);
  if (byItem.size !== group.rowKeys.length || new Set(rows.map(line => line.settlementId)).size !== 1) return null;
  const ids = [];
  for (const [externalItemId, lines] of byItem) {
    const matches = eligible.filter(item => item.externalItemId === externalItemId);
    if (!externalItemId || matches.length !== 1 || lines.some(line => !line.settlementId || line.settlementId === '---'
      || line.currency !== row.currency || !line.postedAt || line.postedAt < row.postedAt
      || !Number.isSafeInteger(line.amount))) return null;
    let principal = 0;
    let shipping = 0;
    let fees = 0;
    const seen = new Set();
    for (const line of lines) {
      const key = line.amountType + ':' + line.amountDescription;
      if (seen.has(key)) return null;
      seen.add(key);
      if (key === 'ItemPrice:Principal') principal = line.amount;
      else if (key === 'ItemPrice:Shipping') shipping = line.amount;
      else if (line.amountType === 'ItemFees') fees += line.amount;
      else return null;
    }
    if (principal !== row.productSalesAmount || shipping !== row.shippingCreditsAmount + row.otherAmount
      || fees !== row.sellingFeesAmount || principal + shipping + fees !== row.totalAmount) return null;
    ids.push(String(matches[0]._id || matches[0].id));
  }
  return ids;
}

async function reconcileSettlement(context, rows) {
  const refunds = rows.filter(row => row.transactionType?.toUpperCase() === 'REFUND' && row.externalOrderId);
  if (!refunds.length || context.salesChannelCode !== 'AMAZON' || !context.importBatchId) return;
  if (rows.some(row => row.isHeader && row.currency !== 'USD')) return;
  const byOrder = Map.groupBy(refunds, row => row.externalOrderId);
  const stored = await repository.list(context, [...byOrder.keys()]);
  const candidates = new Map(stored.map(doc => [doc._id, doc]));
  // Reports imported before conflict tracking may have only a collapsed ledger entry.
  const [source] = await listForecastSources({
    shopId: String(context.shopId), marketplaceCode: context.marketplaceCode, now: new Date(),
  });
  if (source?.status === 'CURRENT') {
    for (const group of sourceGroups(source)) {
      if (!byOrder.has(group.externalOrderId)) continue;
      const doc = candidates.get(group._id);
      if (!doc) candidates.set(group._id, group);
      else if (!sameEvidence(group, doc)) candidates.delete(group._id);
    }
  }
  for (const group of candidates.values()) {
    if (group.decision && group.decision !== 'PENDING') continue;
    if ([...candidates.values()].some(other => other._id !== group._id && other.externalOrderId === group.externalOrderId)) continue;
    const lines = byOrder.get(group.externalOrderId);
    const { eligible } = await linked(group);
    const itemIds = settlementItems(group, lines, eligible);
    if (!itemIds) continue;
    try {
      await commit(group, { decision: 'SEPARATE', revision: group.revision || 0, itemIds },
        { system: true, source: 'FINANCE_IMPORT' }, lines[0].settlementId);
    } catch (error) {
      if (error.statusCode !== 409) throw error;
    }
  }
}

module.exports = { prepareTransactions, reconcileSettlement };
