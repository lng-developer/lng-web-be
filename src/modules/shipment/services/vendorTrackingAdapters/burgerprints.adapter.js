const { cleanString, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

module.exports = Object.freeze({
  normalizeTracking: normalizeVendorTrackingPayload,
  async fetchTrackingByExternalOrderId(externalOrderId, { credential, signal } = {}) {
    const base = String(credential?.baseUrl || 'https://api.burgerprints.com/v2').replace(/\/+$/, '');
    if (!credential?.accessToken) throw new Error('BURGERPRINTS tracking credentials are not configured');
    const response = await fetch(`${base}/order/${encodeURIComponent(externalOrderId)}/tracking`, {
      ...(signal && { signal }), headers: { Accept: 'application/json', 'api-key': credential.accessToken },
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(body?.data) || (body.code != null && Number(body.code) !== 200)) {
      const error = new Error('BURGERPRINTS tracking request failed');
      error.vendorHttpStatus = response.status;
      error.retryAfter = response.headers?.get?.('retry-after');
      throw error;
    }
    const numbers = [...new Set(body.data.map((row) => cleanString(row.tracking_code)).filter(Boolean))];
    if (numbers.length > 1) throw new Error('BURGERPRINTS returned multiple tracking numbers requiring manual review');
    const tracking = body.data.find((row) => cleanString(row.tracking_code)) || {};
    return {
      provider: 'BURGERPRINTS', externalOrderId,
      trackingNumber: cleanString(tracking.tracking_code), carrier: cleanString(tracking.tracking_carrier),
      trackingUrl: cleanString(tracking.url), shippedAt: null, vendorStatus: '',
    };
  },
});
