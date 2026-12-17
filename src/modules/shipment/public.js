const { shipmentPermissions, shipmentStatuses, SUPPORTED_TRACKING_PROVIDERS } = require('./constants/shipment.constants');
const repository = require('./repositories/shipment.repository');
const { toShipmentDto, toFulfillmentShipmentTableDto } = require('./dtos/shipment.dto');
const { getTrackingAdapter } = require('./services/vendorTrackingAdapterRegistry.service');
const genericTrackingAdapter = require('./services/vendorTrackingAdapters/generic.adapter');

const service = () => require('./services/shipment.service');

const publicPort = {
  findBatchReferences: repository.findBatchReferences,
  trackingSyncPermission: shipmentPermissions.WRITE,
  supportedTrackingProviders: SUPPORTED_TRACKING_PROVIDERS,
  recheckSelectedShipments(...args) {
    return service().recheckSelectedShipments(...args);
  },
  fulfillmentReadSource: {
    findBatchReferences: repository.findBatchReferences,
    permission: shipmentPermissions.READ,
    collection: repository.fulfillmentCollection,
    externalOrderIdFields: ['$externalOrderId'],
    statuses: shipmentStatuses,
    listByIds: repository.findFulfillmentRecords,
    tableSnapshotFields: repository.fulfillmentTableSnapshotFields,
    toDto: toShipmentDto,
    toTableDto(shipment) {
      const parsed = shipment.trackingNumber && publicPort.normalizeTrackingForAmazon(shipment, {
        allowBacklogTrackingFallback: true,
      });
      return toFulfillmentShipmentTableDto(shipment, parsed);
    },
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
  listTrackingOrders(...args) {
    return service().listTrackingOrders(...args);
  },
  updateMarketplaceConfirmation(...args) {
    return service().updateMarketplaceConfirmation(...args);
  },
  cancelShippedForVendorRematch(...args) { return service().cancelShippedForVendorRematch(...args); },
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
