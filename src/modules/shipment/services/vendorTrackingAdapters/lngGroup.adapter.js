const {
  cleanString,
  normalizeShipmentStatus,
  normalizeVendorTrackingPayload,
} = require('../vendorTrackingNormalizer.service');

function isRetiredPackage(entry) {
  return /^(cancelled|canceled|voided|failed_create)$/i.test(cleanString(entry.status));
}

function activePackage(packages, externalItemId) {
  const hasMembership = packages.some((entry) => Array.isArray(entry.externalItemIds) && entry.externalItemIds.length);
  const scoped = packages.filter((entry) => !isRetiredPackage(entry) && (!hasMembership
    || (externalItemId && Array.isArray(entry.externalItemIds)
      && entry.externalItemIds.map(cleanString).includes(externalItemId))));
  const nonException = scoped.filter((entry) => normalizeShipmentStatus(entry.status) !== 'EXCEPTION');
  const candidates = nonException.length ? nonException : scoped;
  return candidates.length === 1 ? candidates[0] : null;
}

function normalizeLngGroupTracking(externalOrderId, payload = {}, { externalItemId } = {}) {
  const order = payload.data || payload;
  const packages = Array.isArray(order.packages) ? order.packages.filter(Boolean) : [];
  const orderStatus = cleanString(order.orderStatus || order.eventType);
  const isOrderCancelled = normalizeShipmentStatus(orderStatus) === 'CANCELLED';
  const packageInfo = isOrderCancelled ? null : activePackage(packages, cleanString(externalItemId));
  const shipment = order.shipment || {};
  const legacy = packages.length === 0 && !isOrderCancelled && normalizeShipmentStatus(shipment.status) !== 'CANCELLED';
  const explicitCancellation = isOrderCancelled && packages.every(isRetiredPackage);
  const rawStatus = explicitCancellation ? orderStatus
    : cleanString(legacy ? shipment.status || orderStatus : packageInfo?.status);
  const handoffConfirmed = ['SHIPPED', 'DELIVERED'].includes(normalizeShipmentStatus(rawStatus));
  return {
    provider: 'LNG_GROUP',
    externalOrderId: cleanString(order.externalOrderId || externalOrderId),
    vendorExternalOrderId: cleanString(order.fulfillmentOrderId || order.vendorExternalOrderId),
    carrier: cleanString(legacy ? shipment.carrierCode || order.carrierCode || order.carrier : packageInfo?.carrierCode || packageInfo?.carrier),
    trackingNumber: cleanString(legacy ? shipment.trackingNumber || order.trackingNumber : packageInfo?.trackingNumber),
    trackingUrl: cleanString(legacy ? shipment.labelUrl || order.trackingUrl : packageInfo?.trackingUrl),
    vendorStatus: rawStatus.toUpperCase(),
    rawStatus,
    shippedAt: handoffConfirmed ? cleanString(legacy
      ? shipment.actualShipAt || order.shippedAt || order.shipDate || order.shipdate
      : packageInfo?.actualShipAt || packageInfo?.shippedAt || packageInfo?.shipDate || packageInfo?.shipdate) : '',
  };
}

module.exports = Object.freeze({
  normalizeLngGroupTracking,

  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },

  async fetchTrackingByExternalOrderId(externalOrderId, { credential, orderExternalOrderId, externalItemId, signal } = {}) {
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

    const returnedRef = cleanString((payload.data || payload).externalOrderId);
    if (orderExternalOrderId && returnedRef && returnedRef !== orderExternalOrderId) {
      throw new Error('LNG Group tracking order reference does not match');
    }
    return normalizeLngGroupTracking(externalOrderId, payload, { externalItemId });
  },
});
