const { normalizeForAmazon, validTrackingNumber } = require('./amazonCarrierNormalization.service');

const DELAY = 48 * 3600000;
const idOf = row => row._id || row.id;
const same = (left, right) => Boolean(left && right && String(left) === String(right));
const ended = row => row.deliveredAt || ['DELIVERED', 'CANCELLED', 'REFUNDED', 'RETURNED'].includes(row.status);

function missingTrackingReasons({ submittedAt, shipByDate, eligible, validTracking }, now) {
  if (!eligible || validTracking) return [];
  const reasons = [];
  if (submittedAt && +now >= +new Date(submittedAt) + DELAY) reasons.push('TRACKING_DELAYED');
  if (shipByDate && +now >= +new Date(shipByDate)) reasons.push('SHIP_BY_OVERDUE');
  return reasons;
}

function completeTracking(order, item, shipment, now) {
  if ((item.salesChannelCode || order.salesChannelCode) !== 'AMAZON') return Boolean(shipment.carrier?.trim());
  const row = normalizeForAmazon(shipment, { now, allowBacklogTrackingFallback: true });
  return Boolean(row.carrierCode && row.shipMethod && row.shipDate && shipment.externalOrderId
    && !row.trackingCarrierMismatch && !row.carrierMethodMismatch && !row.trackingMethodMismatch
    && Number.isSafeInteger(item.marketplaceQuantity) && item.marketplaceQuantity > 0
    && (!item.replacementOfOrderItemId || (item.marketplaceExternalItemId && item.marketplaceExternalOrderId)));
}

function deadlineSignals(order, items, submissions, shipments, now) {
  const result = [];
  const orderId = idOf(order);
  const belongs = row => same(row.orderId, orderId) && same(row.shopId, order.shopId);
  for (const item of items) {
    const orderItemId = idOf(item);
    if (!same(item.orderId, orderId) || (item.shopId && !same(order.shopId, item.shopId))) continue;
    const forItem = row => belongs(row) && same(row.orderItemId, orderItemId);
    const packages = shipments.filter(forItem);
    const tracked = submissions.filter(row => forItem(row) && (row.status === 'SUBMITTED'
      || packages.some(pkg => pkg.status === 'CANCELLED' && same(pkg.vendorSubmissionId, idOf(row)))));
    const base = { orderId, orderItemId, shopId: order.shopId, scopeType: 'ITEM', scopeId: orderItemId };
    const done = ended(order) || ended(item);
    const emit = (scope, reasonCode, state, version) => {
      const evidenceAt = new Date(Math.min(+now, +new Date(version || now)));
      result.push({ ...scope, reasonCode, state, evidenceAt,
        eventId: [reasonCode, scope.scopeId, state, +evidenceAt].join(':') });
    };
    if (packages.some(pkg => !tracked.some(sub => same(idOf(sub), pkg.vendorSubmissionId)
      && (sub.status === 'SUBMITTED' || pkg.status === 'CANCELLED')))) {
      emit(base, 'SHIP_BY_OVERDUE', 'UNKNOWN');
      continue;
    }
    let invalid = false;
    let allRetired = true;
    for (const sub of tracked.length ? tracked : [null]) {
      const vendorSubmissionId = sub && idOf(sub);
      const scope = sub ? { ...base, vendorSubmissionId, scopeType: 'SUBMISSION', scopeId: vendorSubmissionId } : base;
      const children = packages.filter(pkg => same(pkg.vendorSubmissionId, vendorSubmissionId));
      const retired = done || (children.length > 0 && children.every(ended));
      if (!retired) allRetired = false;
      let malformed = false;
      for (const pkg of children.length ? children : [null]) {
        const current = pkg ? { ...scope, shipmentId: idOf(pkg), scopeType: 'SHIPMENT', scopeId: idOf(pkg) } : scope;
        if (done || (pkg && ended(pkg))) {
          if (sub) emit(current, 'TRACKING_DELAYED', 'OBSOLETE');
          emit(current, 'SHIP_BY_OVERDUE', 'OBSOLETE');
          if (pkg) emit(current, 'TRACKING_INCOMPLETE', 'OBSOLETE');
          continue;
        }
        const number = pkg?.trackingNumber?.trim();
        const validTracking = validTrackingNumber(number);
        if (number) {
          const complete = validTracking && completeTracking(order, item, pkg, now);
          emit(current, 'TRACKING_INCOMPLETE', complete ? 'CLEARED' : 'ACTIVE', pkg.updatedAt);
          if (!validTracking) {
            malformed = true;
            invalid = true;
            continue;
          }
        }
        const submittedAt = sub?.submittedAt;
        const { shipByDate } = order;
        const missing = missingTrackingReasons({ submittedAt, shipByDate, validTracking, eligible: true }, now);
        for (const reason of missing) {
          const deadline = reason === 'TRACKING_DELAYED' ? +new Date(submittedAt) + DELAY : +new Date(shipByDate);
          emit(current, reason, 'ACTIVE', Math.max(+new Date(pkg?.createdAt || 0), +new Date(order.updatedAt || 0), deadline));
        }
        if (validTracking) emit(current, 'TRACKING_DELAYED', 'CLEARED', pkg.updatedAt);
        if (validTracking || (shipByDate && +new Date(shipByDate) > +now)) {
          emit(current, 'SHIP_BY_OVERDUE', 'CLEARED', validTracking ? pkg.updatedAt : order.updatedAt);
        }
      }
      // The child signals must be reconciled in the same transaction before retiring the aggregate.
      if (children.length && !malformed) {
        emit(scope, 'TRACKING_DELAYED', retired ? 'OBSOLETE' : 'CLEARED');
        emit(scope, 'SHIP_BY_OVERDUE', retired ? 'OBSOLETE' : 'CLEARED');
      }
    }
    if (tracked.length && !invalid) emit(base, 'SHIP_BY_OVERDUE', allRetired ? 'OBSOLETE' : 'CLEARED');
  }
  return result;
}

module.exports = { missingTrackingReasons, deadlineSignals };
