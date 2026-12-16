const PROVIDER_ALIASES = Object.freeze([
  ['BEEFUL', ['beeful']],
  ['GRABINK', ['grabink']],
  ['MERCHFOX', ['merchfox', 'merch fox']],
  ['MERCHIZE', ['merchize']],
  ['PRINTWAY', ['printway', 'print way', 'pw']],
  ['TWINKLPRINT', ['twinklprint', 'twinkl print']],
  ['MANGOTEE', ['mangotee', 'mango tee']],
  ['SS88', ['ss88', 'mmoseller']],
  ['LUXURY_PRO', ['luxurypro', 'luxury pro']],
  ['ONOSPOD', ['onos', 'onospod']],
  ['LENFUL', ['lenful']],
  ['PGPRINT', ['pgprint']],
  ['LNG_GROUP', ['lng', 'fulfillment-platform-v2', 'fulfillment_platform_v2']],
]);

function cleanString(value) {
  if (value === null || value === undefined || typeof value === 'object') return '';
  const result = String(value).trim();
  if (!result || /^\[object\s+Object\]$/i.test(result)) return '';
  return result;
}

function parseVendorTime(value) {
  const iso = cleanString(value).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(iso)) return null;
  const date = new Date(iso);
  const day = new Date(iso.slice(0, 10));
  if (!Number.isFinite(date.getTime()) || date.getTime() > Date.now()) return null;
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== iso.slice(0, 10)) return null;
  return date.toISOString();
}

// Only read explicit shipment or label dates from the selected tracking record.
function trackingDates(row = {}) {
  const actual = row.actualShipAt || row.shipped_at || row.shippedAt || row.shipped_date;
  const label = row.shipDate || row.shipdate || row.ship_date || row.create_tracking_date || row.createTrackingDate;
  const reportedShippedAt = parseVendorTime(/^\d{4}-\d{2}-\d{2}$/.test(actual) ? actual + 'T00:00:00Z' : actual);
  const value = /^\d{4}-\d{2}-\d{2}$/.test(actual) ? actual : label;
  const vendorShipDate = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? (parseVendorTime(value + 'T00:00:00Z') ? value : null)
    : parseVendorTime(value);
  return {
    ...(reportedShippedAt && { reportedShippedAt }),
    ...(vendorShipDate && { vendorShipDate }),
  };
}

function normalizeProviderKey(value) {
  const source = cleanString(value).toLowerCase();
  if (!source) return 'CUSTOM';
  const alias = PROVIDER_ALIASES.find(([, values]) => values.some((entry) => source.includes(entry)));
  return alias ? alias[0] : source.replace(/[^A-Z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'CUSTOM';
}

function lower(value) {
  return cleanString(value).toLowerCase();
}

function normalizeShipmentStatus(value) {
  const status = lower(value).replace(/[\s-]+/g, '_');
  if (['delivered'].includes(status)) return 'DELIVERED';
  if (['shipped', 'fulfilled', 'completed', 'complete', 'in_transit', 'carrier_handoff_confirmed'].includes(status)) return 'SHIPPED';
  if (['exception', 'failed', 'failure', 'delivery_exception'].includes(status)) return 'EXCEPTION';
  if (['returned', 'return_to_sender'].includes(status)) return 'RETURNED';
  if ([
    'cancelled',
    'canceled',
    'cancelled_production',
    'canceled_production',
    'cancel_order',
    'cancel',
  ].includes(status)) return 'CANCELLED';
  return null;
}

// Observe the first explicit dispatch signal. Generic order completion and label creation are insufficient.
function isDispatchStatus(status) {
  return /^(shipped|in[ _-]transit|carrier[ _-]handoff[ _-]confirmed)$/i.test(cleanString(status));
}

function dispatchObservation(tracking) {
  return isDispatchStatus(tracking.rawStatus || tracking.vendorStatus || tracking.shipmentStatus) ? new Date() : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getPayloadRoot(payload = {}) {
  if (isPlainObject(payload.data)) return payload.data;
  if (isPlainObject(payload.order)) return payload.order;
  return payload;
}

function firstValue(...values) {
  for (const value of values) {
    const cleaned = cleanString(value);
    if (cleaned) return cleaned;
  }
  return '';
}

function trackingMethod(...records) {
  for (const row of records) {
    if (!isPlainObject(row)) continue;
    const method = firstValue(row.shipMethod, row.ship_method, row.shippingMethod, row.shipping_method);
    if (method) return { vendorShipMethod: method };
  }
  return {};
}

function objectTrackingValue(value) {
  if (!isPlainObject(value)) return value;
  return firstValue(
    value.tracking_number,
    value.trackingNumber,
    value.tracking,
    value.tracking_code,
    value.trackingCode,
    value.tracking_id,
    value.trackingId,
    value.number,
    value.code,
  );
}

function objectCarrierValue(value) {
  if (!isPlainObject(value)) return '';
  return firstValue(
    value.carrier,
    value.carrier_name,
    value.carrierName,
    value.tracking_company,
    value.shipping_carrier,
    value.shippingCarrier,
    value.shipping_provider,
    value.shippingProvider,
  );
}

function isValidTrackingNumber(value) {
  const tracking = cleanString(value);
  if (!tracking || tracking === '-' || tracking === '---') return false;
  if (/^0+$/.test(tracking)) return false;
  return tracking.length >= 8 && /[A-Za-z0-9]/.test(tracking);
}

function collectTrackingCandidates(root) {
  const candidates = [];
  const seen = new Set();

  const push = (obj = {}) => {
    if (!isPlainObject(obj) || seen.has(obj)) return;
    seen.add(obj);
    const trackingNumber = firstValue(
      obj.tracking_number,
      obj.trackingNumber,
      objectTrackingValue(obj.tracking),
      obj.tracking_code,
      obj.trackingCode,
      obj.tracking_id,
      obj.trackingId,
      obj.number,
      obj.code,
    );
    const carrier = firstValue(
      obj.carrier,
      obj.carrierCode,
      obj.carrier_code,
      objectCarrierValue(obj.tracking),
      obj.carrier_name,
      obj.carrierName,
      obj.tracking_company,
      obj.shipping_carrier,
      obj.shippingCarrier,
      obj.shipping_provider,
      obj.shippingProvider,
    );
    const status = firstValue(
      obj.shipmentStatus,
      obj.shipment_status,
      obj.fulfillment_status,
      obj.vendorStatus,
      obj.vendor_status,
      obj.rawStatus,
      obj.raw_status,
      obj.status,
      obj.production_status,
    );
    const trackingUrl = firstValue(
      obj.tracking_url,
      obj.trackingUrl,
      obj.url,
      isPlainObject(obj.tracking) ? obj.tracking.url : '',
    );
    const updatedAt = firstValue(
      obj.updated_at,
      obj.updatedAt,
      obj.shipped_at,
      obj.shippedAt,
      obj.created_at,
      obj.createdAt,
      obj.created,
      obj.updated,
    );
    const updatedAtMs = updatedAt ? new Date(updatedAt).getTime() : 0;

    if (trackingNumber || carrier || status || trackingUrl) {
      candidates.push({
        dates: trackingNumber ? trackingDates(obj) : {},
        ...trackingMethod(obj.tracking, obj),
        trackingNumber,
        carrier,
        status,
        trackingUrl,
        updatedAt,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      });
    }
  };

  const pushDeep = (obj) => {
    if (!isPlainObject(obj)) return;
    push(obj);
    push(obj.data);
    push(obj.tracking);
    push(obj.order);
    push(obj.shipment);
    push(obj.shipping);
    [
      'trackings',
      'tracking_list',
      'shipments',
      'shipment_events',
      'events',
      'fulfillments',
      'items',
      'line_items',
    ].forEach((key) => {
      if (Array.isArray(obj[key])) obj[key].forEach(pushDeep);
    });
  };

  pushDeep(root);
  pushDeep(root?.data);
  return candidates;
}

function pickBestTracking(payload) {
  const picked = collectTrackingCandidates(payload)
    .filter((candidate) => (
      isValidTrackingNumber(candidate.trackingNumber)
      || candidate.carrier
      || candidate.status
      || candidate.trackingUrl
    ))
    .sort((a, b) => {
      const aHasTracking = isValidTrackingNumber(a.trackingNumber) ? 1 : 0;
      const bHasTracking = isValidTrackingNumber(b.trackingNumber) ? 1 : 0;
      if (aHasTracking !== bHasTracking) return bHasTracking - aHasTracking;
      return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
    })[0] || {};

  return {
    trackingNumber: isValidTrackingNumber(picked.trackingNumber) ? picked.trackingNumber : '',
    carrier: picked.carrier || '',
    vendorShipMethod: picked.vendorShipMethod,
    status: lower(picked.status),
    trackingUrl: picked.trackingUrl || '',
    dates: picked.dates || {},
    updatedAt: picked.updatedAt || null,
  };
}

function caseEvidence(input, observedAt = new Date()) {
  const allowed = /^(ON_HOLD|HOLD|PRODUCTION_FAILED|IN_PRODUCTION|PRODUCTION_COMPLETED|SHIPPED|IN_TRANSIT|CARRIER_HANDOFF_CONFIRMED|DELIVERED|EXCEPTION|DELIVERY_EXCEPTION)$/;
  const status = cleanString(input.rawStatus || input.vendorStatus || input.shipmentStatus).toUpperCase().replace(/[ -]/g, '_');
  const production = cleanString(input.productionStatus || input.production_status).toUpperCase();
  const mangoProcessing = input.provider === 'MANGOTEE' && (status === 'PROCESSING' || production === 'PROCESSING');
  const reasonCode = input.reasonCode || input.error?.reason_code;
  return {
    vendorStatus: allowed.test(status) ? status : null,
    productionStatus: mangoProcessing && production !== 'FAILED' ? 'IN_PRODUCTION'
      : /^(FAILED|PENDING|IN_PRODUCTION|COMPLETED|SUCCESS)$/.test(production) ? production : null,
    reasonCode: reasonCode === 'ORM1_FACTORY_CAPACITY_FULL' ? reasonCode : null,
    evidenceAt: new Date(parseVendorTime(input.evidenceAt || input.updated_at || input.updatedAt) || observedAt),
  };
}

function normalizeVendorTrackingPayload(provider, payload = {}) {
  const root = getPayloadRoot(payload);
  const picked = pickBestTracking(payload);
  const vendorStatus = picked.status || lower(
    root.shipmentStatus
    || payload.shipmentStatus
    || root.vendorStatus
    || payload.vendorStatus
    || root.rawStatus
    || payload.rawStatus
    || root.status
    || payload.status
    || root.shipment_status
    || root.fulfillment_status,
  );
  const evidence = caseEvidence({ ...root, provider: normalizeProviderKey(provider), vendorStatus: root.status || vendorStatus });
  const evidenceAt = parseVendorTime(root.updated_at || root.updatedAt);
  const shipmentStatus = evidence.productionStatus === 'FAILED' && vendorStatus === 'failed'
    ? null : normalizeShipmentStatus(vendorStatus);
  return {
    provider: normalizeProviderKey(provider),
    vendorSubmissionId: firstValue(root.vendorSubmissionId, payload.vendorSubmissionId, root.vendor_submission_id, payload.vendor_submission_id),
    orderItemId: firstValue(root.orderItemId, payload.orderItemId, root.order_item_id, payload.order_item_id),
    vendorExternalOrderId: firstValue(
      root.fulfillmentOrderId,
      payload.fulfillmentOrderId,
      root.fulfillment_order_id,
      payload.fulfillment_order_id,
      root.vendorExternalOrderId,
      payload.vendorExternalOrderId,
      root.vendor_external_order_id,
      payload.vendor_external_order_id,
      root.externalOrderId,
      payload.externalOrderId,
      root.external_order_id,
      payload.external_order_id,
      root.external_number,
      payload.external_number,
      root.order_id,
      payload.order_id,
    ),
    trackingNumber: picked.trackingNumber,
    carrier: picked.carrier,
    ...(picked.vendorShipMethod && { vendorShipMethod: picked.vendorShipMethod }),
    trackingUrl: picked.trackingUrl,
    ...picked.dates,
    shippedAt: picked.dates.reportedShippedAt || picked.updatedAt || null,
    vendorStatus,
    ...(evidence.productionStatus && { productionStatus: evidence.productionStatus }),
    ...(evidence.reasonCode && { reasonCode: evidence.reasonCode }),
    ...(evidenceAt && { evidenceAt }),
    shipmentStatus,
    delivered: shipmentStatus === 'DELIVERED',
    shipped: ['SHIPPED', 'DELIVERED'].includes(shipmentStatus) || Boolean(picked.trackingNumber),
  };
}

function selectTracking(rows, getNumber = row => row.trackingNumber || row.tracking_number) {
  const active = rows.filter(row => row && !/^(cancelled|canceled|voided|failed_create)$/i.test(cleanString(row.status)));
  let selected;
  let number;
  for (const row of active) {
    const candidate = cleanString(getNumber(row));
    if (!candidate) continue;
    if (number && number !== candidate) {
      throw Object.assign(new Error('Ambiguous vendor tracking numbers'), { manualAllocation: true });
    }
    number = candidate;
    selected ||= row;
  }
  return selected || active[0] || {};
}

module.exports = {
  caseEvidence,
  parseVendorTime,
  trackingMethod,
  trackingDates,
  selectTracking,
  cleanString,
  collectTrackingCandidates,
  isValidTrackingNumber,
  normalizeProviderKey,
  normalizeShipmentStatus,
  dispatchObservation,
  isDispatchStatus,
  normalizeVendorTrackingPayload,
};
