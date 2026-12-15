const rules = {};
function register(group, caseType, blocking, names) {
  for (const code of names) rules[code] = Object.freeze({ group, caseType, blocking });
}
register('address', 'ADDRESS', true, ['ADDRESS_INVALID', 'ADDRESS_WARNING', 'ADDRESS_API_FAILED']);
register('vendor', 'VENDOR_SUBMISSION', true, [
  'VENDOR_SUBMIT_FAILED',
  'VENDOR_OUT_OF_STOCK',
  'VENDOR_SELECTION_CHANGED',
  'VENDOR_NEEDS_REVIEW',
]);
register('tracking', 'VENDOR_SUBMISSION', false, ['VENDOR_ON_HOLD', 'VENDOR_PRODUCTION_FAILED']);
register('tracking', 'SHIPMENT', false, [
  'TRACKING_DELAYED',
  'SHIP_BY_OVERDUE',
  'TRACKING_INCOMPLETE',
  'SHIPMENT_EXCEPTION',
]);
register('amazon', 'SHIPMENT', false, ['AMAZON_UPLOAD_FAILED']);
register('refund', 'REFUND', false, ['REFUND']);
register('cancellation', 'OTHER', true, ['MARKETPLACE_CANCELLED']);
module.exports = Object.freeze(rules);
