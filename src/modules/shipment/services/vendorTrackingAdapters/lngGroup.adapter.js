const {
  selectTracking, cleanString, trackingDates, trackingMethod,
  normalizeVendorTrackingPayload,
} = require('../vendorTrackingNormalizer.service');

function normalizeLngGroupTracking(externalOrderId, payload = {}) {
  const order = payload.data || payload;
  const shipment = order.shipment || {};
  const packages = Array.isArray(order.packages) ? order.packages.filter(Boolean) : [];
  const packageInfo = selectTracking(packages);
  const selected = selectTracking([shipment, order, packageInfo]);
  const shippedAt = cleanString(
    shipment.actualShipAt || packageInfo.shippedAt || packageInfo.shipDate || packageInfo.shipdate
    || order.shippedAt || order.shipDate || order.shipdate,
  );
  const trackingNumber = cleanString(selected.trackingNumber);
  const trackingSource = [shipment, order, packageInfo].find(entry => trackingNumber
    && cleanString(entry.trackingNumber) === trackingNumber);
  const matchingPackages = packages.filter(entry => !/^(cancelled|canceled|voided|failed_create)$/i.test(cleanString(entry.status))
    && cleanString(entry.trackingNumber) === trackingNumber);
  const dateSource = packages.length
    ? (matchingPackages.length === 1 ? matchingPackages[0] : null)
    : trackingSource;
  const vendorShipDate = cleanString(dateSource?.shipDate || dateSource?.shipdate || trackingDates(dateSource || {}).vendorShipDate);
  return {
    provider: 'LNG_GROUP',
    externalOrderId: cleanString(order.externalOrderId || externalOrderId),
    vendorExternalOrderId: cleanString(order.fulfillmentOrderId || order.vendorExternalOrderId),
    ...trackingMethod(dateSource, selected),
    carrier: cleanString(shipment.carrierCode || order.carrierCode || order.carrier || packageInfo.carrier),
    trackingNumber,
    trackingUrl: cleanString(shipment.labelUrl || packageInfo.trackingUrl || order.trackingUrl),
    vendorStatus: cleanString(shipment.status || packageInfo.status || order.orderStatus || order.eventType).toUpperCase(),
    rawStatus: cleanString(shipment.status || packageInfo.status || order.orderStatus || order.eventType),
    shippedAt,
    reportedShippedAt: cleanString(trackingSource?.actualShipAt || trackingSource?.shippedAt),
    vendorShipDate: trackingNumber && Number.isFinite(Date.parse(vendorShipDate)) ? vendorShipDate : '',
  };
}

module.exports = Object.freeze({
  normalizeLngGroupTracking,

  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },

  async fetchTrackingByExternalOrderId(externalOrderId, { credential, orderExternalOrderId, signal, reviewOrderStatus } = {}) {
    const baseUrl = credential?.baseUrl;
    const token = credential?.accessToken;
    if (!baseUrl || !token) {
      const error = new Error('LNG Group tracking credentials are not configured');
      error.vendorHttpStatus = null;
      throw error;
    }

    const targetOrderId = orderExternalOrderId || externalOrderId;
    let response = await fetch(
      `${baseUrl.replace(/\/+$/, '')}/api/portal/orders/${encodeURIComponent(targetOrderId)}`,
      { ...(signal && { signal }), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } },
    );
    if (response.status === 404 && targetOrderId !== externalOrderId) {
      response = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/api/portal/orders/${encodeURIComponent(externalOrderId)}`,
        { ...(signal && { signal }), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } },
      );
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.success === false) {
      const error = new Error('LNG Group tracking request failed');
      error.vendorHttpStatus = response.status;
      error.retryAfter = response.headers?.get?.('retry-after');
      error.vendorMessage = payload?.error?.message || payload?.message || null;
      throw error;
    }

    if (reviewOrderStatus) {
      const order = payload.data || payload;
      const reference = cleanString(order.externalOrderId);
      if (!reference || (reference !== targetOrderId && reference !== externalOrderId)) throw new Error('LNG Group returned a different order');
      return { provider: 'LNG_GROUP', externalOrderId: reference, vendorOrderStatus: cleanString(order.orderStatus || order.status) };
    }
    return normalizeLngGroupTracking(externalOrderId, payload);
  },
});
