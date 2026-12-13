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
// US shipping confirmation codes, plus the existing UniUni US integration.
// Other requires a separate verified carrier name. Never use it for vendor placeholders.
const AMAZON_CARRIER_CODES = Object.freeze([
  '4PX', 'A-1', 'AAA Cooper', 'ABF', 'Asendia', 'Best Buy',
  'Blue Package', 'Canada Post', 'CEVA', 'China Post', 'Conway', 'DHL',
  'DHL eCommerce', 'Estes', 'FedEx', 'Fedex Freight', 'FedEx SmartPost', 'First Mile',
  'Hongkong Post', 'Hunter Logistics', 'India Post', 'JCEX', 'Lasership', 'Newgistics',
  'Old Dominion', 'OnTrac', 'OSM', 'Pilot Freight', 'R+L', 'Roadrunner',
  'Royal Mail', 'Saia', 'SF Express', 'SFC', 'StreamLite', 'UPS',
  'UPS Freight', 'UPS Mail Innovations', 'Urban Express', 'USPS', 'XPO Freight', 'Yanwen',
  'Yellow Freight', 'Yun Express', 'UniUni',
]);

const AMAZON_SHIPPING_SERVICES = Object.freeze({
  'USPS First Class': 'USPS',
  'USPS Ground Advantage': 'USPS',
  'USPS Priority Mail': 'USPS',
  'USPS Priority Mail Express': 'USPS',
  'USPS Media Mail': 'USPS',
  'USPS Parcel Select': 'USPS',
  'UPS Ground': 'UPS',
  'UPS Ground Saver': 'UPS',
  'UPS 3 Day Select': 'UPS',
  'UPS 2nd Day Air': 'UPS',
  'UPS Next Day Air': 'UPS',
  'UPS Next Day Air Saver': 'UPS',
  'UPS Next Day Air Early': 'UPS',
  'UPS Mail Innovations': 'UPS Mail Innovations',
  'FedEx Ground': 'FedEx',
  'FedEx Home Delivery': 'FedEx',
  'FedEx 2Day': 'FedEx',
  'FedEx Express Saver': 'FedEx',
  'FedEx First Overnight': 'FedEx',
  'FedEx Priority Overnight': 'FedEx',
  'FedEx Standard Overnight': 'FedEx',
  'FedEx SmartPost': 'FedEx SmartPost',
  'DHL Express Worldwide': 'DHL',
  'DHL Parcel Ground': 'DHL eCommerce',
  'DHL Parcel Expedited': 'DHL eCommerce',
  'DHL Parcel Expedited Max': 'DHL eCommerce',
  'DHL Parcel Plus Ground': 'DHL eCommerce',
  'DHL Parcel Plus Expedited': 'DHL eCommerce',
  'DHL Parcel Plus Expedited Max': 'DHL eCommerce',
  'Canada Post Tracked Packet USA': 'Canada Post',
  'Canada Post Expedited Parcel USA': 'Canada Post',
  'Canada Post Xpresspost USA': 'Canada Post',
  'Royal Mail International Tracked': 'Royal Mail',
  'OnTrac Express': 'OnTrac',
  'SF Standard Express': 'SF Express',
  'SF Economy Express': 'SF Express',
  'YunExpress Standard Express': 'Yun Express',
  'UniUni Standard': 'UniUni',
});

const SUPPORTED_TRACKING_PROVIDERS = Object.freeze([
  'LNG_GROUP',
  'MERCHIZE',
  'PRINTWAY',
  'LENFUL',
  'MERCHFOX',
  'TWINKLPRINT',
  'MANGOTEE',
  'BURGERPRINTS',
  'BEEFUL',
]);

module.exports = {
  marketplaceConfirmationStatuses,
  shipmentPermissions,
  shipmentStatuses,
  vendorWebhookOutcomes,
  MANUAL_TRACKING_ALLOCATION_REQUIRED,
  SUPPORTED_TRACKING_PROVIDERS,
  AMAZON_TRACKING_NUMBER_PATTERN,
  AMAZON_CARRIER_CODES,
  AMAZON_SHIPPING_SERVICES,
};
