const { shipmentPermissions, shipmentStatuses } = require('./constants/shipment.constants');
const repository = require('./repositories/shipment.repository');
const { toShipmentDto } = require('./dtos/shipment.dto');
const { getTrackingAdapter } = require('./services/vendorTrackingAdapterRegistry.service');
const genericTrackingAdapter = require('./services/vendorTrackingAdapters/generic.adapter');

const service = () => require('./services/shipment.service');

const publicPort = {
  trackingSyncPermission: shipmentPermissions.WRITE,
  fulfillmentReadSource: {
    permission: shipmentPermissions.READ,
    collection: repository.fulfillmentCollection,
    externalOrderIdFields: ['$externalOrderId'],
    statuses: shipmentStatuses,
    listByIds: repository.findFulfillmentRecords,
    toDto: toShipmentDto,
  },
  ensureFromVendorSubmission(vendorSubmissionId, authContext = {}) {
    return service().createFromVendorSubmission(vendorSubmissionId, {
      ...authContext,
      permissions: [...new Set([...(authContext.permissions || []), shipmentPermissions.WRITE])],
      system: true,
      source: authContext.source || 'SYSTEM',
    });
  },
  getShipmentByOrderItem(...args) {
    return service().getShipmentByOrderItem(...args);
  },
  hasTrackingHistoryForOrderItem(...args) {
    return service().hasTrackingHistoryForOrderItem(...args);
  },
  listSummariesByOrderItemIds(...args) {
    return service().listSummariesByOrderItemIds(...args);
  },
  summarizeShippedByOrderItemIds(...args) {
    return service().summarizeShippedByOrderItemIds(...args);
  },
  summarizeShipments(...args) {
    return service().summarizeShipments(...args);
  },
  findByIds(...args) {
    return service().findByIds(...args);
  },
  findReadyForMarketplaceUpload(...args) {
    return service().findReadyForMarketplaceUpload(...args);
  },
  findShippedByShop(...args) {
    return service().findShippedByShop(...args);
  },
  findAmazonPendingPreviewCandidates(...args) {
    return service().findAmazonPendingPreviewCandidates(...args);
  },
  summarizeAmazonPendingPreview(...args) {
    return service().summarizeAmazonPendingPreview(...args);
  },
  listTrackingOrders: repository.listTrackingOrders,
  updateMarketplaceConfirmation(...args) {
    return service().updateMarketplaceConfirmation(...args);
  },
  cancelUntrackedForVendorRematch(...args) { return service().cancelUntrackedForVendorRematch(...args); },
  updateStatus(...args) { return service().updateStatus(...args); },
  normalizeTrackingForAmazon(input, options) {
    const amazonCarrierNormalization = require('./services/amazonCarrierNormalization.service');
    return amazonCarrierNormalization.normalizeForAmazon(input, options);
  },
  getVendorTrackingAdapter(provider) {
    const adapter = getTrackingAdapter(provider);
    return adapter === genericTrackingAdapter ? null : adapter;
  },
};

module.exports = publicPort;
