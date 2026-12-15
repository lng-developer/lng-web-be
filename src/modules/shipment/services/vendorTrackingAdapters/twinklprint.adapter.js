const { cleanString, trackingDates, trackingMethod, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

module.exports = {
  normalizeTracking: normalizeVendorTrackingPayload,
  async fetchTrackingByExternalOrderId(externalOrderId, options) {
    const order = await require('../../../vendor/public').getTwinklprintOrder(externalOrderId, options);
    const rawStatus = cleanString(order.tracking_status || order.Status);
    const dispatched = /^(shipped|in[ _-]transit|carrier[ _-]handoff[ _-]confirmed|delivered)$/i.test(rawStatus);
    const dates = trackingDates({ ship_date: order.tracking_date });
    if (dispatched && dates.vendorShipDate) {
      dates.reportedShippedAt = new Date(dates.vendorShipDate).toISOString();
    }
    return {
      provider: 'TWINKLPRINT', externalOrderId, rawStatus, vendorStatus: rawStatus.toUpperCase(),
      trackingNumber: cleanString(order.tracking_number), trackingUrl: cleanString(order.tracking_url),
      carrier: cleanString(order.carrier || order.carrier_code),
      ...trackingMethod(order), ...dates,
    };
  },
};
