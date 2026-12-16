const addressReasons = ['ADDRESS_INVALID', 'ADDRESS_WARNING', 'ADDRESS_API_FAILED'];
const partialCancellation = ['PARTIALLY_CANCELLED', 'CANCELLATION_PENDING'];

function orderSignal(order, reasonCode, evidenceAt, state = 'ACTIVE') {
  const orderId = order._id || order.id;
  return {
    shopId: order.shopId, orderId, scopeType: 'ORDER', scopeId: orderId,
    reasonCode, state, evidenceAt,
    eventId: [orderId, reasonCode, state, +new Date(evidenceAt)].join(':'),
  };
}

function addressSignals(order, now) {
  if (order.status === 'CANCELLED' || order.shippingAddress?.countryCode !== 'US') return [];
  const status = order.addressValidationStatus;
  const validation = order.externalData?.addressValidation;
  if (validation?.skipped || (validation?.status && status !== validation.status)) return [];
  const failed = status === 'NOT_CHECKED' && validation?.retryExhausted === true;
  if (!failed && !['VALID', 'OVERRIDDEN', 'INVALID', 'WARNING'].includes(status)) return [];
  const active = failed ? 'ADDRESS_API_FAILED' : 'ADDRESS_' + status;
  const evidenceAt = validation?.checkedAt || order.updatedAt || now;
  if (!evidenceAt) return [];
  return addressReasons.map(code => orderSignal(order, code, evidenceAt, code === active ? 'ACTIVE' : 'CLEARED'));
}

function reviewSignal(order, reasonCode, now) {
  const signal = orderSignal(order, reasonCode, order.externalUpdatedAt || order.importedAt || order.updatedAt || now);
  // A local projection rebuild is not a new marketplace event.
  if (order.externalUpdatedAt) signal.incidentId = [reasonCode, order.externalStatus, +new Date(order.externalUpdatedAt)].join(':');
  return signal;
}

async function reconcileReview(order, reasonCode) {
  const service = require('./autoCase.service');
  const mode = service.getAutoCaseMode(reasonCode, order.shopId);
  if (mode === 'off') return false;
  await service.reconcileOrderCase(reviewSignal(order, reasonCode, new Date()));
  return mode === 'live';
}

function getOrderCaseSignals(order, items = [], { now = new Date() } = {}) {
  const signals = addressSignals(order, now);
  if (order.salesChannelCode === 'ETSY' && (['REFUNDED', 'PARTIALLY_REFUNDED'].includes(order.externalStatus)
    || order.paymentStatus === 'REFUNDED')) signals.push(reviewSignal(order, 'REFUND', now));
  const active = items.filter(item => !['CANCELLED', 'REFUNDED'].includes(item.status));
  const afterHandoff = active.some(item => ['SENT_TO_VENDOR', 'IN_PRODUCTION', 'SHIPPED', 'DELIVERED'].includes(item.status));
  if (['AMAZON', 'ETSY'].includes(order.salesChannelCode) && order.status !== 'CANCELLED' && active.length
    && (partialCancellation.includes(order.externalStatus) || (afterHandoff && ['CANCELLED', 'CANCELED'].includes(order.externalStatus)))) {
    signals.push(reviewSignal(order, 'MARKETPLACE_CANCELLED', now));
  }
  return signals;
}

module.exports = { getOrderCaseSignals, reconcileReview, addressSignals, addressReasons, partialCancellation };
