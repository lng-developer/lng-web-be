const { selectTracking, cleanString, trackingDates, trackingMethod, normalizeVendorTrackingPayload } = require('../vendorTrackingNormalizer.service');

function normalizeMangoteeTracking(externalOrderId, payload = {}) {
  const data = payload.data || payload;
  const events = Array.isArray(data.events) ? data.events : [];
  const selected = selectTracking([data, ...events]);
  const trackingNumber = selected.tracking_number || selected.trackingNumber;
  const trackingEvent = events.find((event) => (
    cleanString(event.tracking_number || event.trackingNumber) === cleanString(trackingNumber)
  )) || {};
  const vendorStatus = cleanString(data.tracking_status || data.trackingStatus || data.status).toUpperCase();
  const shippedAt = data.shipped_at
    || data.shippedAt
    || data.fulfilled_at
    || data.fulfilledAt
    || trackingEvent.created_at
    || trackingEvent.createdAt
    || (['SHIPPED', 'FULFILLED', 'COMPLETED', 'DELIVERED'].includes(vendorStatus) || trackingNumber
      ? data.updated_at || data.updatedAt
      : null);
  const normalized = normalizeVendorTrackingPayload('MANGOTEE', {
    ...payload,
    data: {
      ...data,
      order_id: data.order_id || externalOrderId,
      tracking_number: trackingNumber,
      tracking_status: data.tracking_status || data.trackingStatus,
      tracking_provider: data.tracking_provider || data.trackingProvider,
    },
  });
  return {
    ...normalized,
    ...trackingDates(trackingEvent),
    ...trackingDates(data),
    provider: 'MANGOTEE',
    externalOrderId,
    ...trackingMethod(trackingEvent, data),
    carrier: cleanString(
      trackingEvent.carrier
      || data.preferred_carrier
      || data.preferredCarrier
      || data.carrier
      || data.tracking_provider
      || data.trackingProvider,
    ),
    vendorStatus,
    shippedAt: shippedAt || (normalized.trackingNumber ? normalized.shippedAt : null),
  };
}

module.exports = Object.freeze({
  normalizeMangoteeTracking,
  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },
  async fetchTrackingByExternalOrderId(externalOrderId, { credential, signal, reviewOrderStatus } = {}) {
    const baseUrl = String(credential?.baseUrl || '').replace(/\/+$/, '');
    const apiKey = credential?.accessToken;
    if (!baseUrl || !apiKey) {
      const error = new Error('MANGOTEE tracking credentials are not configured');
      error.vendorHttpStatus = null;
      throw error;
    }

    const response = await fetch(`${baseUrl}/orders/${encodeURIComponent(externalOrderId)}`, {
      ...(signal && { signal }),
      headers: { Accept: 'application/json', 'X-API-Key': apiKey },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.status === false) {
      const error = new Error('MANGOTEE tracking request failed');
      error.vendorHttpStatus = response.status;
      error.retryAfter = response.headers?.get?.('retry-after');
      error.vendorMessage = body.message || body.error || null;
      throw error;
    }
    if (reviewOrderStatus) {
      const order = body.data || body;
      if (cleanString(order.order_id) !== externalOrderId) throw new Error('MangoTee returned a different order');
      return { provider: 'MANGOTEE', externalOrderId, vendorOrderStatus: cleanString(order.status),
        rawStatus: cleanString(order.tracking_status || order.trackingStatus) };
    }
    return normalizeMangoteeTracking(externalOrderId, body);
  },
});
