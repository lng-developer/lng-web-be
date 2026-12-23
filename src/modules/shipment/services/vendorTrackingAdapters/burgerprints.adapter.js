const { cleanString, isDispatchStatus, trackingDates, trackingMethod, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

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

function shipmentDates(rows, detail, trackingNumber, single) {
  if (!trackingNumber) return { shippedAt: null, vendorShipDate: null };
  // create_tracking_date records label creation, which can precede carrier handoff.
  const items = Array.isArray(detail?.items) ? detail.items : [];
  const records = [...rows, ...(Array.isArray(detail?.trackings) ? detail.trackings : []),
    ...items.flatMap(item => item?.trackings || [])];
  const matching = records.filter(row => cleanString(row?.tracking_code || row?.code) === trackingNumber);
  const dates = matching.map(trackingDates);
  const times = new Set(dates.map(row => row.reportedShippedAt).filter(Boolean));
  if (times.size > 1) return { shippedAt: null, vendorShipDate: null };
  const orderTime = single ? trackingDates(detail || {}).reportedShippedAt : null;
  const shippedAt = [...times][0] || orderTime || null;
  const labels = new Set(dates.map(row => row.vendorShipDate).filter(Boolean));
  const states = new Set(matching.map(row => cleanString(row.state || row.tracking_status).toLowerCase()).filter(Boolean));
  const [state] = states;
  const vendorStatus = states.size === 1 && isDispatchStatus(state) ? state : '';
  return { shippedAt, vendorStatus, vendorShipDate: labels.size === 1 ? [...labels][0] : null };
}

async function readOrder(url, credential, signal) {
  const response = await fetch(url, {
    ...(signal && { signal }), headers: { Accept: 'application/json', 'api-key': credential.accessToken },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.data || (body.code != null && Number(body.code) !== 200)) {
    const error = new Error('BURGERPRINTS tracking request failed');
    error.vendorHttpStatus = response.status;
    const code = Number(body?.code);
    const missingOrder = code === 404 || /^order[ _-]not[ _-]found[.!]?$/i.test(String(body?.message || '').trim());
    error.vendorOrderNotFound = ![401, 403].includes(code) && (response.status === 404
      || ([400, 422].includes(response.status) && missingOrder));
    error.retryAfter = response.headers?.get?.('retry-after');
    throw error;
  }
  return body.data;
}

module.exports = Object.freeze({
  normalizeTracking: normalizeVendorTrackingPayload,
  async fetchTrackingByExternalOrderId(externalOrderId, { credential, signal, orderExternalOrderId, reviewOrderStatus } = {}) {
    const base = String(credential?.baseUrl || 'https://api.burgerprints.com/v2').replace(/\/+$/, '');
    if (!credential?.accessToken) throw new Error('BURGERPRINTS tracking credentials are not configured');
    const url = base + '/order/' + encodeURIComponent(externalOrderId);
    if (reviewOrderStatus) {
      const order = await readOrder(url, credential, signal);
      if (order.id !== externalOrderId || (orderExternalOrderId && order.reference_id !== orderExternalOrderId)) {
        throw new Error('BurgerPrints returned a different order');
      }
      return {
        provider: 'BURGERPRINTS', externalOrderId,
        vendorOrderStatus: cleanString(order.state || order.status || order.fulfill_state),
      };
    }
    const rows = await readOrder(url + '/tracking', credential, signal);
    if (!Array.isArray(rows)) throw new Error('BURGERPRINTS tracking request failed');
    const numbers = new Set(rows.map(row => cleanString(row.tracking_code)).filter(Boolean));
    let detail;
    if (numbers.size && orderExternalOrderId) {
      try {
        detail = await readOrder(url, credential, signal);
      } catch (error) {
        // A single tracking code can still be saved while order detail is unavailable.
        if (numbers.size > 1 || signal?.aborted || error.vendorHttpStatus === 429) throw error;
      }
      if (detail && (detail.id !== externalOrderId || detail.reference_id !== orderExternalOrderId)) throw manualAllocation();
    }
    const normalize = (tracking = {}) => {
      const trackingNumber = cleanString(tracking.tracking_code);
      const { shippedAt, vendorShipDate, vendorStatus = '' } = shipmentDates(rows, detail, trackingNumber, numbers.size === 1);
      return {
        provider: 'BURGERPRINTS', externalOrderId, trackingNumber,
        ...trackingMethod(tracking),
        carrier: cleanString(tracking.tracking_carrier), trackingUrl: cleanString(tracking.url),
        shippedAt, reportedShippedAt: shippedAt, vendorShipDate, vendorStatus,
      };
    };
    if (numbers.size <= 1) return normalize(rows.find(row => cleanString(row.tracking_code)));
    if (!Array.isArray(detail?.items)) throw manualAllocation();
    return { forItem: snapshot => normalize(trackingForItem(rows, detail.items, snapshot)) };
  },
});
