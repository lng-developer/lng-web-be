const { refundGross } = require('../services/financeImport.parser');

function toRefundConflictDto(group, items) {
  const { row } = group;
  return {
    conflictId: group._id, shopId: String(group.shopId), marketplaceCode: group.marketplaceCode,
    batchId: String(group.batchId), externalOrderId: group.externalOrderId, sourceRef: group.sourceRef,
    revision: group.revision || 0, decision: group.decision || 'PENDING',
    rowKeys: group.rowKeys, currency: row.currency, postedAt: row.postedAt,
    gross: refundGross(row), feeCredit: row.sellingFeesAmount, net: row.totalAmount,
    ...(items && { items: items.map(item => ({
      id: String(item._id || item.id), externalItemId: item.externalItemId, sku: item.sku || null,
    })) }),
    history: (group.history || []).map(entry => ({
      decision: entry.decision, source: entry.source, at: entry.at, note: entry.note,
      actorId: entry.actorId ? String(entry.actorId) : null,
      itemIds: entry.itemIds.map(String), settlementId: entry.settlementId || null,
    })),
  };
}

module.exports = { toRefundConflictDto };
