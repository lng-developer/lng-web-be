const {
  selectTracking, cleanString, trackingDates, trackingMethod,
  normalizeVendorTrackingPayload,
} = require('../vendorTrackingNormalizer.service');

function normalizeMerchfoxTracking(externalOrderId, payload = {}) {
  const order = payload.data || {};
  const tracking = selectTracking(Array.isArray(order.tracking) ? order.tracking : [order.tracking], entry => entry.number);
  return {
    ...trackingDates(tracking),
    provider: 'MERCHFOX',
    externalOrderId,
    ...trackingMethod(tracking),
    carrier: cleanString(tracking.carrier),
    trackingNumber: cleanString(tracking.number),
    trackingUrl: cleanString(tracking.url),
    vendorStatus: cleanString(order.status).toUpperCase(),
    rawStatus: cleanString(order.status),
  };
}

module.exports = Object.freeze({
  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },

  async fetchTrackingByExternalOrderId(externalOrderId, { credential, signal, reviewOrderStatus } = {}) {
    const baseUrl = String(credential?.baseUrl || '').replace(/\/+$/, '');
    const apiKey = credential?.apiKey;
    const apiSecret = credential?.apiSecret;
    if (!baseUrl || !apiKey || !apiSecret) {
      throw new Error('MERCHFOX tracking credentials are not configured');
    }
    const response = await fetch(`${baseUrl}/api/v1/orders/${encodeURIComponent(externalOrderId)}`, {
      ...(signal && { signal }),
      headers: { Accept: 'application/json', 'X-Mfx-App-Key': apiKey, 'X-Mfx-App-Secret': apiSecret },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.code !== 0) {
      const error = new Error('MERCHFOX tracking request failed');
      error.vendorHttpStatus = response.status;
      error.retryAfter = response.headers?.get?.('retry-after');
      error.vendorMessage = body.message || null;
      throw error;
    }
    if (reviewOrderStatus) {
      const returnedId = cleanString(body.data?.id);
      if (!returnedId || returnedId !== externalOrderId) throw new Error('Merchfox returned a different order');
      return { provider: 'MERCHFOX', externalOrderId: returnedId, vendorOrderStatus: cleanString(body.data.status) };
    }
    return normalizeMerchfoxTracking(externalOrderId, body);
  },
});
