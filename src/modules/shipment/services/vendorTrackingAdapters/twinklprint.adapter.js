const { cleanString, trackingDates, trackingMethod, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

module.exports = {
  normalizeTracking: normalizeVendorTrackingPayload,
  async fetchTrackingByExternalOrderId(externalOrderId, options) {
    const order = await require('../../../vendor/public').getTwinklprintOrder(externalOrderId, options);
    const rawStatus = cleanString(order.tracking_status || order.Status);
    return {
      provider: 'TWINKLPRINT', externalOrderId, rawStatus, vendorStatus: rawStatus.toUpperCase(),
      trackingNumber: cleanString(order.tracking_number), trackingUrl: cleanString(order.tracking_url),
      carrier: cleanString(order.carrier || order.carrier_code),
      ...trackingMethod(order), ...trackingDates({ ship_date: order.tracking_date }),
    };
  },
};
