const { createHash } = require('node:crypto');
const { refundGross, splitRefundKey } = require('./financeImport.parser');
const { hashRawLedgerRow } = require('./ledgerSourceEvidence');
const repository = require('../repositories/financeRefundConflict.repository');

function hash(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function fingerprint(row) {
  return hash([row.dedupKey, row.postedAt, row.currency, row.productSalesAmount,
    row.shippingCreditsAmount, row.otherAmount, row.sellingFeesAmount, row.totalAmount,
    row.promotionalRebatesAmount, row.marketplaceWithheldTaxAmount, row.fbaFeesAmount, row.otherTransactionFeesAmount]);
}

function groups(scope, rows) {
  const result = [];
  for (const [externalOrderId, refunds] of Map.groupBy(rows.filter(splitRefundKey), row => row.externalOrderId)) {
    const [first] = refunds;
    if (refunds.length < 2 || !first.refundConflict) continue;
    const sourceRowHash = hashRawLedgerRow(first.raw);
    if (!first.postedAt || first.currency !== 'USD'
      || first.fbaFeesAmount || first.otherTransactionFeesAmount || first.marketplaceWithheldTaxAmount
      || first.promotionalRebatesAmount || first.otherAmount > 0 || first.shippingCreditsAmount > 0
      || first.totalAmount !== -refundGross(first) + first.sellingFeesAmount
      || !['Deferred', 'Released'].includes(first.transactionStatus)
      || !refunds.every(row => row.refundConflict && hashRawLedgerRow(row.raw) === sourceRowHash)) continue;
    const { raw, ...row } = first;
    row.sourceRowHash = sourceRowHash;
    result.push({
      _id: hash([String(scope.shopId), scope.marketplaceCode, first.dedupKey]),
      shopId: scope.shopId, marketplaceCode: scope.marketplaceCode, externalOrderId,
      sourceRef: scope.sourceRef, batchId: scope.batchId || scope.importBatchId,
      fingerprint: fingerprint(first), row, rowKeys: refunds.map(entry => entry.importKey),
    });
  }
  return result;
}

function sourceGroups(source) {
  return groups(source, source.rows.map(row => row.refundRow).filter(Boolean));
}

function sameEvidence(group, saved) {
  return group.fingerprint === saved.fingerprint && group.rowKeys.length === saved.rowKeys.length;
}

function postingKey(group, index) {
  return index === 0 ? group.row.dedupKey : hash([group._id, index]);
}

async function applyForecastDecisions(source, canWrite) {
  const refunds = source.rows.filter(row => row.refundRow);
  if (!refunds.length) return source;
  const saved = await repository.list(source, [...new Set(refunds.map(row => row.externalOrderId))]);
  const byKey = new Map(saved.map(doc => [doc.row.dedupKey, doc]));
  const current = new Map(sourceGroups(source).map(group => [group.row.dedupKey, group]));
  const counts = new Map();
  const rows = source.rows.flatMap(row => {
    if (!row.refundRow) return [row];
    const group = current.get(row.dedupKey);
    const doc = byKey.get(row.dedupKey);
    if (!group && !doc) return [row];
    if (!group && doc?.decision === 'DUPLICATE' && !row.refundConflict && fingerprint(row.refundRow) === doc.fingerprint) {
      return [{ ...row, splitKey: null, resolvedConflictId: doc._id }];
    }
    if (!group || (doc && !sameEvidence(group, doc))) {
      return [{ ...row, refundConflict: true }];
    }
    if (!doc || doc.decision === 'PENDING') {
      return [{ ...row, refundConflictId: group._id, canResolveRefund: canWrite && source.status === 'CURRENT' }];
    }
    const index = counts.get(group._id) || 0;
    counts.set(group._id, index + 1);
    if (doc.settlementId || doc.row.transactionStatus === 'Released' || (doc.decision === 'DUPLICATE' && index > 0)) return [];
    return [{ ...row, refundConflict: false, resolvedConflictId: doc._id, splitKey: null, dedupKey: postingKey(group, index) }];
  });
  return { ...source, rows };
}

module.exports = { groups, sourceGroups, sameEvidence, postingKey, applyForecastDecisions, fingerprint };
