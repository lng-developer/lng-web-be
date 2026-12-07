const { cleanString, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

function manualAllocation() {
  return Object.assign(new Error('BURGERPRINTS returned multiple tracking numbers requiring manual review'),
    { manualAllocation: true });
}

function trackingForItem(rows, items, snapshot) {
  const sku = cleanString(snapshot?.vendorCostCenter?.sku).toUpperCase();
  const matches = items.filter(item => sku && cleanString(item.sku).toUpperCase() === sku
    && Number(item.quantity) === Number(snapshot.fulfillQty ?? snapshot.orderItem?.quantity));
  if (matches.length !== 1 || !Array.isArray(matches[0].trackings) || !matches[0].trackings.length) {
    throw manualAllocation();
  }
  const numbers = new Set();
  for (const entry of matches[0].trackings) {
    const code = cleanString(entry.tracking_code || entry.code);
    const candidates = rows.filter(row => code ? cleanString(row.tracking_code) === code
      : entry.package_id && row.package_id === entry.package_id);
    if (!candidates.length) throw manualAllocation();
    for (const row of candidates) numbers.add(cleanString(row.tracking_code));
  }
  if (numbers.size !== 1 || numbers.has('')) throw manualAllocation();
  return rows.find(row => numbers.has(cleanString(row.tracking_code)));
}

async function readOrder(url, credential, signal) {
  const response = await fetch(url, {
    ...(signal && { signal }), headers: { Accept: 'application/json', 'api-key': credential.accessToken },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.data || (body.code != null && Number(body.code) !== 200)) {
    const error = new Error('BURGERPRINTS tracking request failed');
    error.vendorHttpStatus = response.status;
    error.retryAfter = response.headers?.get?.('retry-after');
    throw error;
  }
  return body.data;
}

module.exports = Object.freeze({
  normalizeTracking: normalizeVendorTrackingPayload,
  async fetchTrackingByExternalOrderId(externalOrderId, { credential, signal, orderExternalOrderId } = {}) {
    const base = String(credential?.baseUrl || 'https://api.burgerprints.com/v2').replace(/\/+$/, '');
    if (!credential?.accessToken) throw new Error('BURGERPRINTS tracking credentials are not configured');
    const url = base + '/order/' + encodeURIComponent(externalOrderId);
    const rows = await readOrder(url + '/tracking', credential, signal);
    if (!Array.isArray(rows)) throw new Error('BURGERPRINTS tracking request failed');
    const numbers = new Set(rows.map(row => cleanString(row.tracking_code)).filter(Boolean));
    const normalize = (tracking = {}) => ({
      provider: 'BURGERPRINTS', externalOrderId,
      trackingNumber: cleanString(tracking.tracking_code), carrier: cleanString(tracking.tracking_carrier),
      trackingUrl: cleanString(tracking.url), shippedAt: null, vendorStatus: '',
    });
    if (numbers.size <= 1) return normalize(rows.find(row => cleanString(row.tracking_code)));
    if (!orderExternalOrderId) throw manualAllocation();
    const detail = await readOrder(url, credential, signal);
    if (detail.id !== externalOrderId || detail.reference_id !== orderExternalOrderId || !Array.isArray(detail.items)) {
      throw manualAllocation();
    }
    return { forItem: snapshot => normalize(trackingForItem(rows, detail.items, snapshot)) };
  },
});
