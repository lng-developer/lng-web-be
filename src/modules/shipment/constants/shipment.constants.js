const shipmentStatuses = Object.freeze({
  TRACKING_PENDING: 'TRACKING_PENDING',
  SHIPPED: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  EXCEPTION: 'EXCEPTION',
  RETURNED: 'RETURNED',
  CANCELLED: 'CANCELLED',
});

const marketplaceConfirmationStatuses = Object.freeze({
  PENDING: 'PENDING',
  SUBMITTED: 'SUBMITTED',
  CONFIRMED: 'CONFIRMED',
  FAILED: 'FAILED',
});

const shipmentPermissions = Object.freeze({
  READ: 'SHIPMENTS:READ',
  WRITE: 'SHIPMENTS:WRITE',
});

const vendorWebhookOutcomes = Object.freeze({
  SUCCESS: 'SUCCESS',
  ERROR: 'ERROR',
  SKIPPED: 'SKIPPED',
});

const MANUAL_TRACKING_ALLOCATION_REQUIRED = 'MANUAL_TRACKING_ALLOCATION_REQUIRED';
const AMAZON_TRACKING_NUMBER_PATTERN = /^[A-Z0-9]{1,50}(?![\s\S])/i;
const AMAZON_SHIPPING_SERVICES = Object.freeze({
  'FedEx Ground': 'FedEx',
  'UniUni Standard': 'UniUni',
  'UPS Ground': 'UPS',
  'UPS Mail Innovations': 'UPS Mail Innovations',
  'USPS First Class': 'USPS',
  'USPS Ground Advantage': 'USPS',
  'USPS Priority Mail': 'USPS',
});

const SUPPORTED_TRACKING_PROVIDERS = Object.freeze([
  'LNG_GROUP',
  'MERCHIZE',
  'PRINTWAY',
  'LENFUL',
  'MERCHFOX',
  'MANGOTEE',
  'BURGERPRINTS',
]);

module.exports = {
  marketplaceConfirmationStatuses,
  shipmentPermissions,
  shipmentStatuses,
  vendorWebhookOutcomes,
  MANUAL_TRACKING_ALLOCATION_REQUIRED,
  SUPPORTED_TRACKING_PROVIDERS,
  AMAZON_TRACKING_NUMBER_PATTERN,
  AMAZON_SHIPPING_SERVICES,
};
