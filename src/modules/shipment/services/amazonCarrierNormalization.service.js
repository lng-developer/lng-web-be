const { SUPPORTED_TRACKING_PROVIDERS, AMAZON_SHIPPING_SERVICES, AMAZON_TRACKING_NUMBER_PATTERN } = require('../constants/shipment.constants');
const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

function backlogShipMethod(carrier, trackingNumber) {
  const forwarder = ['', 'viettel_post', 'gke_logistics'].includes(carrier);
  if ((forwarder || carrier === 'usps') && /^92\d{20}$/.test(trackingNumber)) return 'USPS Ground Advantage';
  if ((forwarder || carrier === 'uniuni') && /^UUS[A-Z0-9]{16}$/i.test(trackingNumber)) return 'UniUni Standard';
  return '';
}

function backlogShipMethodForProvider(provider, carrier, trackingNumber) {
  if (provider === 'MANGOTEE' && carrier === 'fastus') {
    // USPS IMpb channel 92 and service type 144 identify Ground Advantage Global Direct Entry.
    if (!/^921449\d{16}$/.test(trackingNumber)) return '';
    const checksum = [...trackingNumber].reduce((sum, digit, index) => (
      sum + Number(digit) * (index % 2 === 0 ? 3 : 1)
    ), 0);
    return checksum % 10 === 0 ? 'USPS Ground Advantage' : '';
  }

  if (provider === 'LNG_GROUP' || (['BURGERPRINTS', 'MERCHIZE'].includes(provider) && carrier === 'usps')) {
    return backlogShipMethod(carrier, trackingNumber);
  }
  return '';
}

function normalizeForAmazon(
  { carrier, trackingNumber, reportedShippedAt, vendorShipDate, shippedAt, firstSeen, provider } = {},
  { now = new Date(), allowBacklogTrackingFallback = false } = {},
) {
  const reportedService = String(carrier || '').trim().toLowerCase();
  const explicitMethod = Object.keys(AMAZON_SHIPPING_SERVICES)
    .find(service => service.toLowerCase() === reportedService) || '';
  const validTracking = AMAZON_TRACKING_NUMBER_PATTERN.test(String(trackingNumber || '')) ? String(trackingNumber) : '';
  const fallback = !explicitMethod && allowBacklogTrackingFallback
    ? backlogShipMethodForProvider(provider, reportedService, validTracking)
    : '';
  const shipMethod = explicitMethod || fallback;
  const carrierCode = AMAZON_SHIPPING_SERVICES[shipMethod] || '';
  const matchedCarrier = AMAZON_SHIPPING_SERVICES[backlogShipMethod('', validTracking)];
  const trackingCarrierMismatch = Boolean(explicitMethod && matchedCarrier
    && ['USPS', 'UniUni'].includes(carrierCode) && carrierCode !== matchedCarrier);
  // LNG Group's package date is authoritative for existing shipments.
  const supported = SUPPORTED_TRACKING_PROVIDERS.includes(provider);
  const label = supported && vendorShipDate;
  const vendorDate = (provider === 'LNG_GROUP' && label) || reportedShippedAt || label;
  const estimated = !vendorDate && allowBacklogTrackingFallback && supported && firstSeen;
  const sourceDate = vendorDate || estimated || (fallback && provider === 'MERCHIZE' ? shippedAt : null);
  const date = sourceDate ? new Date(sourceDate) : null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(sourceDate);
  const shipDate = date && Number.isFinite(date.getTime()) && date <= now
    && (!dateOnly || date.toISOString().slice(0, 10) === sourceDate)
    ? (dateOnly ? sourceDate : pacificDate.format(date))
    : '';

  const validShipDate = shipDate <= pacificDate.format(now) ? shipDate : '';
  return {
    ...(estimated && validShipDate && { shipDateEstimated: true }),
    carrier: carrierCode,
    carrierCode,
    carrierName: '',
    shipMethod,
    trackingNumber: validTracking,
    trackingCarrierMismatch,
    trackingFallbackApplied: Boolean(fallback),
    shipDate: validShipDate,
  };
}

module.exports = { normalizeForAmazon };
