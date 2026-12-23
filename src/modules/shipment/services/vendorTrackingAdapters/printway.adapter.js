const {
  selectTracking, cleanString, trackingDates, trackingMethod,
  normalizeVendorTrackingPayload,
} = require('../vendorTrackingNormalizer.service');
const requestJson = require('./requestJson');

function normalizePrintwayTracking(externalOrderId, payload = {}) {
  const rows = Array.isArray(payload.data) ? payload.data : [payload.data || payload];
  const matches = rows.filter((entry) => (
    cleanString(entry?.order_name) === externalOrderId
    || cleanString(entry?.pw_order_id) === externalOrderId
  ));
  const entries = matches.flatMap(row => {
    const records = Array.isArray(row.trackings) ? row.trackings : [row.trackings];
    return records.filter(Boolean).map(tracking => ({ row, tracking, status: tracking.status || row.status }));
  });
  const { row = matches[0] || {}, tracking = {} } = selectTracking(entries,
    entry => entry.tracking.trackingNumber || entry.tracking.tracking_number);
  return {
    ...trackingDates(tracking),
    provider: 'PRINTWAY',
    externalOrderId,
    ...trackingMethod(tracking),
    carrier: cleanString(tracking.carrierName || tracking.carrierCode || tracking.carrier),
    trackingNumber: cleanString(tracking.trackingNumber || tracking.tracking_number),
    trackingUrl: cleanString(tracking.trackingUrl || tracking.tracking_url),
    vendorStatus: cleanString(row.shipment_status || row.status).toUpperCase(),
    rawStatus: cleanString(row.status || row.shipment_status),
  };
}

function formatPrintwayDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
  ].join('-') + ` ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function buildPrintwayOrderListBody(externalOrderId, options = {}) {
  const now = options instanceof Date ? options : new Date();
  const dateFrom = !(options instanceof Date) && options.dateFrom ? new Date(options.dateFrom) : null;
  const dateTo = !(options instanceof Date) && options.dateTo ? new Date(options.dateTo) : null;
  const defaultMin = new Date(now);
  defaultMin.setUTCFullYear(defaultMin.getUTCFullYear() - 2);
  return {
    created_at_min: process.env.PRINTWAY_TRACKING_CREATED_AT_MIN || formatPrintwayDate(dateFrom || defaultMin),
    created_at_max: process.env.PRINTWAY_TRACKING_CREATED_AT_MAX || formatPrintwayDate(dateTo || now),
    limit: Number(process.env.PRINTWAY_TRACKING_LIMIT || 1),
    page: Number(process.env.PRINTWAY_TRACKING_PAGE || 1),
    search: externalOrderId,
  };
}

module.exports = Object.freeze({
  buildPrintwayOrderListBody,
  normalizePrintwayTracking,

  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },

  async fetchTrackingByExternalOrderId(externalOrderId, options = {}) {
    const { credential } = options;
    const baseUrl = credential?.baseUrl;
    const token = credential?.accessToken;
    if (!baseUrl || !token) {
      const error = new Error('PRINTWAY tracking credentials are not configured');
      error.vendorHttpStatus = null;
      throw error;
    }

    const base = baseUrl.replace(/\/+$/, '');
    const normalizedBase = base.endsWith('/v3') ? base : `${base}/v3`;
    const url = new URL(`${normalizedBase}/order/list`);
    const result = await requestJson(url, {
      method: 'POST', token, ...(options.signal && { signal: options.signal }), body: buildPrintwayOrderListBody(externalOrderId, options),
    });
    if (result.statusCode < 200 || result.statusCode >= 300 || result.json?.success === false) {
      const error = new Error('PRINTWAY tracking request failed');
      error.vendorHttpStatus = result.statusCode;
      error.vendorMessage = result.json?.message || result.json?.error || null;
      throw error;
    }

    if (options.reviewOrderStatus) {
      const rows = Array.isArray(result.json?.data) ? result.json.data : [result.json?.data || {}];
      const matches = rows.filter(row => cleanString(row.order_name) === externalOrderId || cleanString(row.pw_order_id) === externalOrderId);
      return { provider: 'PRINTWAY', externalOrderId, vendorOrderStatus: matches.length === 1 ? cleanString(matches[0].status) : '' };
    }
    return normalizePrintwayTracking(externalOrderId, result.json || {});
  },
});
