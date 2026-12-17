const { AMAZON_SHIPPING_SERVICES, AMAZON_CARRIER_CODES, AMAZON_TRACKING_NUMBER_PATTERN } = require('../constants/shipment.constants');
const { isValidTrackingNumber } = require('./vendorTrackingNormalizer.service');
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

const uspsPattern = /^(?:420\d{5}(?:\d{4})?)?(9[234]\d{20})$/;
function uspsBarcode(barcode) {
  const trackingNumber = barcode.match(uspsPattern)?.[1];
  if (!trackingNumber) return null;
  const checksum = [...trackingNumber].reduce((sum, digit, index) => (
    sum + Number(digit) * (index % 2 === 0 ? 3 : 1)
  ), 0);
  if (checksum % 10 !== 0) return null;
  const method = uspsMethods.get(trackingNumber.slice(2, 5));
  return { trackingNumber, method };
}

function validTrackingNumber(number) {
  const value = String(number || '');
  if (!isValidTrackingNumber(value) || !AMAZON_TRACKING_NUMBER_PATTERN.test(value)
    || /^(?:undefined|notavailable|notfound|unassigned)$/i.test(value)) return '';
  if (uspsPattern.test(value) && !uspsBarcode(value)) return '';
  return value;
}

function resolveVendorTrackingNumber(incoming, stored) {
  const number = String(incoming || '').trim();
  return validTrackingNumber(number) || validTrackingNumber(stored);
}

function amazonShipDate(value, now = new Date(), { previewOnly = false } = {}) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || (!previewOnly && date > now)) return '';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (typeof value === 'string') {
    const day = value.slice(0, 10);
    const parsedDay = new Date(day);
    if (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) || !Number.isFinite(parsedDay.getTime())
      || parsedDay.toISOString().slice(0, 10) !== day) return '';
  }
  const day = dateOnly ? value : pacificDate.format(date);
  const today = pacificDate.format(now);
  if (day > today) return previewOnly ? today : '';
  return day;
}

function normalizeForAmazon(
  { provider, carrier, vendorShipMethod, trackingNumber, reportedShippedAt, vendorShipDate, observedDispatchedAt, firstSeen } = {},
  { now = new Date(), allowBacklogTrackingFallback = false } = {},
) {
  const validTracking = validTrackingNumber(trackingNumber);
  const usps = uspsBarcode(validTracking);
  const barcodeCarrier = usps ? 'USPS' : uniuniTracking.test(validTracking) ? 'UniUni' : '';
  const inferredCarrier = allowBacklogTrackingFallback ? barcodeCarrier : '';
  const reported = shippingKey(carrier);
  // Legacy rows may carry a complete shipping service in the carrier field.
  const legacyMethod = methods.get(reported);
  const directCode = carriers.get(reported) || AMAZON_SHIPPING_SERVICES[legacyMethod];
  const service = shippingKey(vendorShipMethod);
  const code = directCode || inferredCarrier;
  const explicitMethod = methods.get(service) || (service && code && methods.get(shippingKey(code + ' ' + service))) || legacyMethod;
  const carrierCode = directCode || AMAZON_SHIPPING_SERVICES[explicitMethod] || inferredCarrier;
  const trackingCarrierMismatch = Boolean(carrierCode && barcodeCarrier && carrierCode !== barcodeCarrier);
  const barcodeMethod = usps?.method || (barcodeCarrier === 'UniUni' ? 'UniUni Standard' : '');
  // TwinklPrint's Priority package does not specify a USPS mail class.
  const twinklPriority = provider === 'TWINKLPRINT' && service === 'priority' && usps?.method && carrierCode === 'USPS';
  const conflictingService = !twinklPriority && /\b(express|expedited|priority|overnight)\b/.test(service) && !explicitMethod;
  const fallback = inferredCarrier && !trackingCarrierMismatch && !conflictingService && !explicitMethod ? barcodeMethod : '';
  const shipMethod = explicitMethod || fallback;
  const methodCarrier = AMAZON_SHIPPING_SERVICES[shipMethod];
  const carrierMethodMismatch = Boolean(methodCarrier && carrierCode !== methodCarrier);

  // A label or TRACKING_AVAILABLE event alone does not establish dispatch.
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(vendorShipDate)
    && reportedShippedAt && new Date(reportedShippedAt).getTime() === Date.parse(vendorShipDate);
  const actual = amazonShipDate(dateOnly ? vendorShipDate : reportedShippedAt, now);
  const observed = !actual && allowBacklogTrackingFallback && amazonShipDate(observedDispatchedAt, now);
  const shipDate = actual || observed || '';
  // Keep capped estimates separate so the upload flow can apply its own confirmation rules.
  const previewDate = !shipDate && allowBacklogTrackingFallback && validTracking && (
    amazonShipDate(vendorShipDate, now, { previewOnly: true })
    || amazonShipDate(firstSeen, now, { previewOnly: true })
  );
  return {
    ...(previewDate && { previewDate }),
    ...((observed || previewDate) && { shipDateEstimated: true }),
    carrier: carrierCode,
    carrierCode,
    carrierName: '',
    shipMethod,
    trackingNumber: carrierCode === 'USPS' && usps ? usps.trackingNumber : validTracking,
    trackingCarrierMismatch,
    carrierMethodMismatch,
    trackingMethodMismatch: Boolean((usps?.method && methodCarrier === 'USPS' && shipMethod !== usps.method)
      || (barcodeMethod && conflictingService)),
    trackingFallbackApplied: Boolean(fallback || (!directCode && !methodCarrier && inferredCarrier)),
    shipDate,
  };
}

module.exports = { normalizeForAmazon, validTrackingNumber, resolveVendorTrackingNumber, amazonShipDate };
