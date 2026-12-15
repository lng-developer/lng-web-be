const { SUPPORTED_TRACKING_PROVIDERS, AMAZON_SHIPPING_SERVICES, AMAZON_CARRIER_CODES, AMAZON_TRACKING_NUMBER_PATTERN } = require('../constants/shipment.constants');
const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

const shippingKey = value => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
const carriers = new Map(AMAZON_CARRIER_CODES.map(code => [shippingKey(code), code]));
carriers.set('yunexpress', 'Yun Express');
carriers.set('dhl express', 'DHL');
carriers.set('dhl ecommerce us', 'DHL eCommerce');
const methods = new Map(Object.keys(AMAZON_SHIPPING_SERVICES).map(method => [shippingKey(method), method]));
methods.set('ups surepost', 'UPS Ground Saver');
const uniuniTracking = /^UUS[A-Z0-9]{16}$/i;

// PostalPro Appendix I (2026-06-24) and USPS Global Direct Entry Table B.
// Only outbound services with a known mapping. Keep leading zeros in each STC.
const uspsServiceCodes = {
  'USPS Ground Advantage': [
    '001', '021', '073', '109', '144', '145', '152', '153', '159', '160', '164', '166',
    '174', '175', '177', '179', '180', '184', '185', '186', '194', '195', '196', '209',
    '211', '212', '213', '214', '215', '220', '223', '329', '344', '345', '346', '347',
    '348', '349', '352', '355', '356', '358', '359', '361', '362', '363', '365', '367',
    '368', '370', '376', '382', '383', '386', '394', '406', '603', '861', '928', '929',
    '931', '932', '936', '937', '967', '968', '974', '975',
  ],
  'USPS Priority Mail': [
    '026', '032', '033', '052', '053', '055', '058', '061', '063', '072', '075', '078',
    '079', '088', '089', '106', '107', '108', '112', '113', '114', '115', '116', '120',
    '121', '124', '125', '323', '602', '681', '682', '683', '684', '687', '688', '689',
    '690', '772', '773', '774', '775', '776', '777', '893', '896', '910',
  ],
  'USPS Parcel Select': [
    '076', '395', '483', '612', '613', '615', '616', '619', '624', '628', '640', '646',
    '691', '692', '696', '697', '698', '699', '895',
  ],
  'USPS Priority Mail Express': [
    '090', '091', '093', '665', '701', '712', '714', '716', '718', '720', '724', '725',
    '726', '727', '729', '730', '731', '732', '760', '761', '762', '763', '764', '817',
    '919', '920', '921',
  ],
  'USPS Media Mail': [
    '490', '491', '493', '494', '497', '502', '518', '520', '965', '977',
  ],
};
const uspsMethods = new Map(Object.entries(uspsServiceCodes)
  .flatMap(([method, codes]) => codes.map(code => [code, method])));

function uspsBarcode(barcode) {
  const trackingNumber = barcode.match(/^(?:420\d{5}(?:\d{4})?)?(9[234]\d{20})$/)?.[1];
  if (!trackingNumber) return null;
  const checksum = [...trackingNumber].reduce((sum, digit, index) => (
    sum + Number(digit) * (index % 2 === 0 ? 3 : 1)
  ), 0);
  if (checksum % 10 !== 0) return null;
  const method = uspsMethods.get(trackingNumber.slice(2, 5));
  return method ? { trackingNumber, method } : null;
}

function backlogShipMethod(provider, carrier, trackingNumber, usps) {
  const forwarder = provider === 'LNG_GROUP' && ['', 'viettel post', 'gke logistics'].includes(carrier);
  const mangotee = provider === 'MANGOTEE' && ['fastus', 'supplier'].includes(carrier)
    && usps?.trackingNumber.startsWith('921449');
  if (usps && (carrier === 'usps' || forwarder || mangotee)) return usps.method;
  if ((forwarder || carrier === 'uniuni') && uniuniTracking.test(trackingNumber)) return 'UniUni Standard';
  return '';
}

function normalizeForAmazon(
  { carrier, vendorShipMethod, trackingNumber, reportedShippedAt, vendorShipDate, shippedAt, firstSeen, provider } = {},
  { now = new Date(), allowBacklogTrackingFallback = false } = {},
) {
  const reported = shippingKey(carrier);
  const reportedCode = carriers.get(reported);
  // Older shipments can have a full service name in the carrier field.
  const legacyMethod = methods.get(reported);
  const service = shippingKey(vendorShipMethod);
  const directCode = reportedCode || AMAZON_SHIPPING_SERVICES[legacyMethod];
  const explicitMethod = service
    ? methods.get(service) || (directCode && methods.get(shippingKey(directCode + ' ' + service)))
    : legacyMethod;
  const validTracking = AMAZON_TRACKING_NUMBER_PATTERN.test(String(trackingNumber || '')) ? String(trackingNumber) : '';
  const usps = uspsBarcode(validTracking);
  const supported = SUPPORTED_TRACKING_PROVIDERS.includes(provider);
  const mangoteeStandard = provider === 'MANGOTEE' && ['fastus', 'supplier'].includes(reported) && service === 'standard';
  const twinklStandard = provider === 'TWINKLPRINT' && service === 'standard'
    && ['', 'twinklprint', 'usps'].includes(reported) && usps && /^92(?:1449|3599)/.test(usps.trackingNumber);
  let fallback = '';
  if (!explicitMethod && supported && allowBacklogTrackingFallback) {
    if (twinklStandard) fallback = usps.method;
    else if (!service || mangoteeStandard) fallback = backlogShipMethod(provider, reported, validTracking, usps);
  }
  const shipMethod = explicitMethod || fallback;
  const methodCarrier = AMAZON_SHIPPING_SERVICES[shipMethod];
  const carrierCode = directCode || methodCarrier || '';
  const carrierMethodMismatch = Boolean(methodCarrier && carrierCode !== methodCarrier);
  const trackingCarrierMismatch = Boolean(carrierCode && (
    (uniuniTracking.test(validTracking) && carrierCode !== 'UniUni')
    || (usps && carrierCode !== 'USPS')
    || (carrierCode === 'UniUni' && /^92\d{20}$/.test(validTracking))
  ));
  const label = supported && vendorShipDate;
  const twinkl = provider === 'TWINKLPRINT';
  // TwinklPrint assigns barcodes before production. Only a confirmed dispatch can date the shipment.
  let vendorDate = reportedShippedAt || (!twinkl && label);
  if (provider === 'LNG_GROUP' && label) vendorDate = label;
  // Keep date-only dispatches on the vendor's calendar day instead of shifting midnight UTC to Pacific.
  if (twinkl && reportedShippedAt && /^\d{4}-\d{2}-\d{2}$/.test(label)
    && new Date(reportedShippedAt).getTime() === Date.parse(label)) vendorDate = label;
  const estimated = !twinkl && !vendorDate && allowBacklogTrackingFallback && supported && firstSeen;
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
    trackingNumber: carrierCode === 'USPS' && usps ? usps.trackingNumber : validTracking,
    trackingCarrierMismatch,
    carrierMethodMismatch,
    trackingMethodMismatch: Boolean(usps && methodCarrier === 'USPS' && shipMethod !== usps.method),
    trackingFallbackApplied: Boolean(fallback),
    shipDate: validShipDate,
  };
}

module.exports = { normalizeForAmazon };
