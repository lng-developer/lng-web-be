const { cleanString, trackingDates, trackingMethod, isValidTrackingNumber,
  normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

async function fetchTrackingByExternalOrderId(externalOrderId, { credential, orderExternalOrderId, reviewOrderStatus }) {
  const order = await require('../../../vendor/public').getBeefulSubmittedOrder(externalOrderId, {
    credential, reference: orderExternalOrderId,
  });
  const rawStatus = cleanString(order.status).toLowerCase();
  const result = { provider: 'BEEFUL', externalOrderId, rawStatus, vendorStatus: rawStatus.toUpperCase() };
  if (reviewOrderStatus) return { ...result, vendorOrderStatus: rawStatus };
  if (rawStatus === 'cancelled') return result;
  if (!['new', 'in_production', 'shipped'].includes(rawStatus)) throw new Error('Unknown BeeFul status');

  const number = cleanString(order.trackingId);
  const scanned = cleanString(order.tracking?.trackingNumber);
  if (number && scanned && number !== scanned) throw new Error('Conflicting BeeFul tracking numbers');
  const trackingNumber = number || scanned;
  if (!trackingNumber) return result;
  const carrier = cleanString(order.shippingProvider).toUpperCase();
  if (!isValidTrackingNumber(trackingNumber)) throw new Error('Incomplete BeeFul tracking');
  const { reportedShippedAt } = trackingDates({ shippedAt: order.tracking?.pickedUpAt });
  const delivered = trackingDates({ shippedAt: order.tracking?.deliveredAt }).reportedShippedAt;
  return {
    ...result, carrier, trackingNumber, ...trackingMethod(order),
    ...(reportedShippedAt && { reportedShippedAt, shippedAt: reportedShippedAt }),
    shipmentStatus: delivered ? 'DELIVERED' : reportedShippedAt || rawStatus === 'shipped' ? 'SHIPPED' : 'TRACKING_PENDING',
  };
}

module.exports = { normalizeTracking: normalizeVendorTrackingPayload, fetchTrackingByExternalOrderId };
