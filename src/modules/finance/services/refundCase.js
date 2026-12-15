const orderPublic = require('../../order/public');

async function ensureRefundCase(payload, context, { shopId, refundedAt, updatedAt, refundRecordIds }) {
  const mode = orderPublic.getAutoCaseMode?.('REFUND', shopId) || 'off';
  if (mode !== 'off') {
    const { orderId, orderItemId } = payload;
    const evidenceAt = refundedAt || updatedAt || new Date();
    const result = await orderPublic.reconcileOrderCase({
      shopId, orderId, orderItemId, scopeType: orderItemId ? 'ITEM' : 'ORDER', scopeId: orderItemId || orderId,
      state: 'ACTIVE', reasonCode: 'REFUND', evidenceAt,
      incidentId: refundRecordIds?.length ? refundRecordIds.map(String).sort().join(':') : null,
      eventId: ['refund', orderItemId || orderId, +new Date(evidenceAt)].join(':'),
    });
    if (mode === 'live') return { id: result.caseId };
  }
  return orderPublic.ensureOpenOrderCase(payload, context);
}

module.exports = { ensureRefundCase };
