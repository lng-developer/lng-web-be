const service = require('./services/vendorSubmission.service');
const repository = require('./repositories/vendorSubmission.repository');
const { toFulfillmentSubmissionDto, toFulfillmentSubmissionTableDto } = require('./dtos/vendorSubmission.dto');
const { vendorSubmissionPermissions, vendorSubmissionStatuses } = require('./constants/vendorSubmission.constants');

const publicPort = {
  reviewVendorRefund: (...args) => require('./services/vendorRefund.service').reviewVendorRefund(...args),
  findBatchReferences: repository.findBatchReferences,
  fulfillmentReadSource: {
    findBatchReferences: repository.findBatchReferences,
    permission: vendorSubmissionPermissions.READ,
    collection: repository.fulfillmentCollection,
    externalOrderIdFields: [
      '$payloadSnapshot.orderItem.externalOrderId',
      '$payloadSnapshot.orderItemSnapshot.externalOrderId',
      '$payloadSnapshot.externalOrderId',
      '$payloadSnapshot.orderSnapshot.externalOrderId',
    ],
    vendorIdFields: ['$payloadSnapshot.vendorProduct.vendor.id', '$payloadSnapshot.vendorProduct.vendor._id'],
    statuses: vendorSubmissionStatuses,
    listByIds: repository.findFulfillmentRecords,
    tableSnapshotFields: repository.fulfillmentTableSnapshotFields,
    listCancelledByIds: repository.findCancelledFulfillmentRecords,
    toDto: toFulfillmentSubmissionDto,
    toTableDto: toFulfillmentSubmissionTableDto,
    manualVendorIdsForTable: service.manualVendorIdsForTable,
  },
  previewCostForOrderItem: service.previewCostForOrderItem,
  recordVendorOrderCode: service.recordVendorOrderCode,
  guardSubmittedTrackingWrite: repository.guardSubmittedTrackingWrite,
  cancel: service.cancel,
  cancelAfterExternalCancellation: service.cancelAfterExternalCancellation,
  dispatchAfterQc: service.dispatchAfterQc,
  createAndSubmitFromProductionTask: service.createAndSubmitFromProductionTask,
  createAndSubmitFulfillmentOrderFromProductionTask: service.createAndSubmitFulfillmentOrderFromProductionTask,
  createFromProductionTask: service.createFromProductionTask,
  getById: service.getSubmission,
  getByOrderItemId: service.getByOrderItemId,
  getByProviderExternalOrderId: service.getByProviderExternalOrderId,
  getByProductionTaskId: service.getByProductionTaskId,
  findClaimedBundleOwnerForProductionTask: service.findClaimedBundleOwnerForProductionTask,
  listLatestByProductionTaskIds: service.listLatestByProductionTaskIds,
  listTrackingSiblingIds: repository.listTrackingSiblingIds,
  listManualTrackingDetails: service.listManualTrackingDetails,
  listSubmittedForTracking: service.listSubmittedForTracking,
  listSubmittedHistoryForTracking: service.listSubmittedHistoryForTracking,
  listTrackingDiscoveryPage: service.listTrackingDiscoveryPage,
  recheckReadyProductionTasks: service.recheckReadyProductionTasks,
  reconcileMerchizeImports: service.reconcileMerchizeImports,
  summarizePerformance: service.summarizePerformance,
  summarizePerformancePage: service.summarizePerformancePage,
};

module.exports = publicPort;
