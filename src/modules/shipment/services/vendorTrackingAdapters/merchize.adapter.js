const {
  selectTracking, cleanString, trackingDates, trackingMethod,
  normalizeVendorTrackingPayload,
} = require('../vendorTrackingNormalizer.service');
const requestJson = require('./requestJson');

function matchingOrder(externalOrderId, payload, vendorOrderCode) {
  const rows = Array.isArray(payload.data) ? payload.data : [payload.data || payload];
  const matches = rows.filter((row) => {
    const reference = cleanString(row?.external_number || row?.externalNumber || row?.external_order_number || row?.externalOrderNumber);
    if (reference && externalOrderId !== vendorOrderCode) return reference === externalOrderId;
    const name = cleanString(row?.name);
    if (vendorOrderCode && name.startsWith(`${vendorOrderCode}-F`) && /^\d+$/.test(name.slice(vendorOrderCode.length + 2))) return true;
    return Boolean(vendorOrderCode && cleanString(row?.code) === vendorOrderCode)
      || cleanString(row?.code) === externalOrderId;
  });
  if (matches.length > 1) throw Object.assign(new Error('MERCHIZE order response is ambiguous'), { manualAllocation: true });
  return matches[0] || {};
}

function normalizeMerchizeTracking(externalOrderId, payload = {}, vendorOrderCode) {
  const row = matchingOrder(externalOrderId, payload, vendorOrderCode);
  const selected = selectTracking([row, ...(Array.isArray(row.shipment_statuses) ? row.shipment_statuses : [])]);
  const status = cleanString(row?.order_status || row?.production_status || row?.shipment_status || row?.status);
  const dates = { ...trackingDates(row), ...trackingDates(selected) };
  const shippedAt = dates.reportedShippedAt || dates.vendorShipDate || cleanString(row?.created || row?.updated || row?.shipped_at || row?.shippedAt);
  return {
    ...dates,
    provider: 'MERCHIZE',
    externalOrderId,
    vendorOrderCode: cleanString(row?.code) || (row?.name && vendorOrderCode ? vendorOrderCode : null),
    ...trackingMethod(selected, row),
    carrier: cleanString(selected.tracking_company || selected.carrier || row.tracking_company || row.carrier),
    trackingNumber: cleanString(selected.tracking_number || selected.trackingNumber),
    trackingUrl: cleanString(selected.tracking_url || selected.trackingUrl || row.tracking_url || row.trackingUrl),
    shippedAt: shippedAt || null,
    vendorStatus: status.toUpperCase(),
    rawStatus: status,
  };
}

function normalizeMerchizeOrderDetail(externalOrderId, payload = {}, vendorOrderCode) {
  const row = matchingOrder(externalOrderId, payload, vendorOrderCode);
  const statuses = Array.isArray(row.shipment_statuses) ? row.shipment_statuses : [];
  const shipment = selectTracking([...statuses, row]);
  const status = cleanString(row?.order_status || row?.production_status || row?.status || shipment?.status || shipment?.shipment_status);
  const dates = { ...trackingDates(row), ...trackingDates(shipment) };
  const shippedAt = dates.reportedShippedAt || dates.vendorShipDate || cleanString(
    shipment?.created
    || shipment?.updated
    || shipment?.shipped_at
    || shipment?.shippedAt
    || row?.created
    || row?.updated
    || row?.shipped_at
    || row?.shippedAt,
  );

  return {
    ...dates,
    provider: 'MERCHIZE',
    externalOrderId,
    vendorOrderCode: cleanString(row?.code) || null,
    ...trackingMethod(shipment, row),
    carrier: cleanString(shipment?.tracking_company || shipment?.carrier || row?.tracking_company || row?.carrier),
    trackingNumber: cleanString(shipment?.tracking_number || shipment?.trackingNumber),
    trackingUrl: cleanString(shipment?.tracking_url || shipment?.trackingUrl || row?.tracking_url || row?.trackingUrl),
    shippedAt: shippedAt || null,
    vendorStatus: status.toUpperCase(),
    rawStatus: status,
  };
}

module.exports = Object.freeze({
  normalizeMerchizeTracking,
  normalizeMerchizeOrderDetail,

  normalizeTracking(provider, payload) {
    return normalizeVendorTrackingPayload(provider, payload);
  },

  async fetchTrackingByExternalOrderId(externalOrderId, options = {}) {
    const credential = options.credential;
    const baseUrl = credential?.baseUrl;
    const token = credential?.accessToken;
    if (!baseUrl || !token) {
      const error = new Error('MERCHIZE tracking credentials are not configured');
      error.vendorHttpStatus = null;
      throw error;
    }

    const identifier = cleanString(credential?.metadata?.identifier || process.env.MERCHIZE_IDENTIFIER || 'lng-web-be');
    const orderNumber = cleanString(options.orderExternalOrderId || options.externalOrderId || externalOrderId);

    const vendorOrderCode = cleanString(options.vendorOrderCode)
      || (/^R[A-Z0-9]-/i.test(externalOrderId) ? externalOrderId : '');
    const reference = orderNumber && !/^[a-f0-9]{24}$/i.test(orderNumber)
      && orderNumber !== vendorOrderCode ? orderNumber : '';
    if (!reference && !vendorOrderCode) throw new Error('MERCHIZE order reference is missing');
    const candidateOrders = reference
      ? [{ code: '', external_number: reference, identifier }]
      : [{ code: vendorOrderCode, external_number: '', identifier: '' }];

    const detailUrl = new URL(`${baseUrl.replace(/\/+$/, '')}/order/external/orders/list-orders-detail`);
    if (options.reviewOrderStatus) {
      const result = await requestJson(detailUrl, {
        method: 'POST', token, ...(options.signal && { signal: options.signal }),
        body: { orders: candidateOrders },
      });
      if (result.statusCode < 200 || result.statusCode >= 300 || result.json?.success === false) {
        throw new Error('MERCHIZE order detail request failed');
      }
      const rows = Array.isArray(result.json?.data) ? result.json.data : [];
      // For an exact reference the stored ID can be an import receipt, not the vendor order ID.
      const matches = rows.filter(row => reference
        ? row?.external_number === reference && row.identifier === identifier
        : row?.code === vendorOrderCode && (!row.identifier || row.identifier === identifier)
          && (externalOrderId === vendorOrderCode || row._id === externalOrderId));
      const [row] = matches;
      if (matches.length !== 1 || !cleanString(row.code) || (vendorOrderCode && row.code !== vendorOrderCode)) {
        throw new Error('Merchize returned a different or ambiguous order');
      }
      return {
        provider: 'MERCHIZE', externalOrderId,
        vendorOrderStatus: cleanString(row.order_status || row.production_status || row.status),
      };
    }

    const trackingUrl = new URL(
      credential?.trackingEndpointUrl || `${baseUrl.replace(/\/+$/, '')}/order/external/orders/list-orders-tracking`,
    );
    const result = await requestJson(trackingUrl, {
      method: 'POST',
      token,
      ...(options.signal && { signal: options.signal }),
      body: { orders: candidateOrders },
    });

    const tracking = normalizeMerchizeTracking(reference || vendorOrderCode, result.json || {}, vendorOrderCode);
    const trackingOk = result.statusCode >= 200 && result.statusCode < 300 && result.json?.success !== false;
    if (trackingOk && tracking.trackingNumber && tracking.vendorOrderCode) return tracking;

    let detailResult;
    try {
      detailResult = await requestJson(detailUrl, {
        method: 'POST',
        token,
        ...(options.signal && { signal: options.signal }),
        body: { orders: candidateOrders },
      });
    } catch (error) {
      if (trackingOk && tracking.trackingNumber) return tracking;
      throw error;
    }

    if (
      detailResult.statusCode >= 200
      && detailResult.statusCode < 300
      && detailResult.json?.success !== false
      && Array.isArray(detailResult.json?.data)
      && detailResult.json.data.length > 0
    ) {
      const detail = normalizeMerchizeOrderDetail(reference || vendorOrderCode, detailResult.json, vendorOrderCode);
      if (trackingOk) selectTracking([tracking, detail]);
      if (trackingOk && tracking.trackingNumber) return {
        ...tracking,
        ...(detail.trackingNumber === tracking.trackingNumber && !tracking.vendorShipMethod
          && detail.vendorShipMethod && { vendorShipMethod: detail.vendorShipMethod }),
        vendorOrderCode: detail.vendorOrderCode || tracking.vendorOrderCode,
      };
      if (trackingOk && detail.vendorOrderCode) {
        const matched = normalizeMerchizeTracking(reference || detail.vendorOrderCode, result.json || {}, detail.vendorOrderCode);
        if (matched.trackingNumber) return matched;
      }
      return detail;
    }

    if (result.statusCode < 200 || result.statusCode >= 300 || result.json?.success === false) {
      const error = new Error('MERCHIZE tracking request failed');
      error.vendorHttpStatus = result.statusCode;
      error.vendorMessage = result.json?.message || result.json?.error || null;
      throw error;
    }

    return tracking;
  },
});
