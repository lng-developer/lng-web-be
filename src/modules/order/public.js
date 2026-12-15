const orderImportService = require('./services/orderImport.service');
const orderRepository = require('./repositories/order.repository');
const orderItemRepository = require('./repositories/orderItem.repository');
const orderTimelineRepository = require('./repositories/orderTimeline.repository');
const orderTimelineService = require('./services/orderTimeline.service');
const orderAddressValidationService = require('./services/orderAddressValidation.service');
const orderReadinessService = require('./services/orderReadiness.service');
const orderCostCenterStatusService = require('./services/orderCostCenterStatus.service');
const orderItemStatusTransitionService = require('./services/orderItemStatusTransition.service');
const orderWorkflowService = require('./services/orderWorkflow.service');
const orderCaseService = require('./services/orderCase.service');
const orderWorkbenchProjectionService = require('./services/orderWorkbenchProjection.service');
const orderRecheckJobService = require('./services/orderRecheckJob.service');
const orderSellerBackfillService = require('./services/orderSellerBackfill.service');
const orderTrackingDeadlineScannerService = require('./services/orderTrackingDeadlineScanner.service');
const { addressValidationStatuses } = require('./constants/orderStatuses');
const { personalSellerCode, personalSellerItemIds } = require('./services/orderAccess.service');

const publicPort = {
  dashboardOrderRevisions: orderItemRepository.dashboardOrderRevisions,
  async getOrderSummary(query, auth) {
    const result = await require('./services/orderQuery.service').getOrderSummary(query, auth);
    return require('./dtos/order.dto').toOrderSummaryDto(result);
  },
  personalSellerItemIds,
  personalSellerCode,
  get orderItemCollection() { return orderItemRepository.orderItemCollection; },
  get fulfillmentOrderIdentity() {
    return {
      orderCollection: require('./models/order.model').collection.name,
      orderItemCollection: orderItemRepository.orderItemCollection,
      sellerSkuFilter: orderItemRepository.sellerSkuFilter,
    };
  },
  assertMarketplaceAllowsFulfillment: require('./services/orderFulfillmentGuard.service').assertMarketplaceAllowsFulfillment,
  processListingImage: require('./services/etsyListingImage.service').processListingImage,
  importExternalOrder: orderImportService.importExternalOrder,
  listUnchangedAmazonImportOrders: orderImportService.listUnchangedAmazonImportOrders,
  relinkImportedOrderFinance: orderImportService.relinkImportedOrderFinance,
  findById: orderRepository.findById,
  findOrdersByIds: orderRepository.findByIds,
  findAssignedOrderIds: orderRepository.findIdsByAssignedStaff,
  findOrderIdsByBuyerSearch: orderRepository.findIdsByBuyerSearch,
  findByExternalIdentity: orderRepository.findByExternalIdentity,
  findOrderByFinanceIdentity: orderRepository.findByFinanceIdentity,
  findItemById: orderItemRepository.findById,
  pageItemIds: orderItemRepository.pageIds,
  pageFinanceItems: orderItemRepository.pageFinanceItems,
  pageSellerBackfillItems: orderSellerBackfillService.pageSellerBackfillItems,
  applySellerBackfillSku: orderSellerBackfillService.applySellerBackfillSku,
  findItemIds: orderItemRepository.findIds,
  findItemListingRefs: orderItemRepository.findItemListingRefs,
  findItemsByIds: orderItemRepository.findByIds,
  findItemsForMarketplaceConfirmation: require('./services/orderMarketplaceQuantity.service').findItemsForMarketplaceConfirmation,
  findItemByFinanceIdentity: orderItemRepository.findByFinanceIdentity,
  findListingIdsByOrderIds: orderItemRepository.findListingIdsByOrderIds,
  findDistinctAsins: orderItemRepository.findDistinctAsins,
  findDistinctAsinsByListingId: orderItemRepository.findDistinctAsinsByListingId,
  countItemsByListingId: orderItemRepository.countByListingId,
  hasActiveItemsByListingId: orderItemRepository.hasActiveByListingId,
  listItems: orderItemRepository.list,
  listItemsByOrder: orderItemRepository.listAllByOrder,
  listItemsByOrderIds: orderItemRepository.listByOrderIds,
  summarizeProductSales: orderRepository.summarizeProductSales,
  summarizeBuyerInsights: orderRepository.summarizeBuyerInsights,
  summarizeNewBuyersByChannel: orderRepository.summarizeNewBuyersByChannel,
  summarizeOrderItems: orderItemRepository.summarize,
  listTopSalesByListing: orderItemRepository.listTopSalesByListing,
  countSalesByListing: orderItemRepository.countSalesByListing,
  summarizeSalesByAsins: orderItemRepository.summarizeSalesByAsins,
  summarizeSalesByListingIds: orderItemRepository.summarizeSalesByListingIds,
  transitionItemStatus: orderItemStatusTransitionService.transitionItemStatus,
  updateItemStatus: orderItemStatusTransitionService.transitionItemStatus,
  markOrderDelivered: orderItemStatusTransitionService.markOrderDelivered,
  updateItemExternalItemId: orderItemRepository.updateExternalItemId,
  updateItemAsin: orderItemStatusTransitionService.updateItemAsin,
  updateItemListingId: orderItemStatusTransitionService.updateItemListingId,
  relinkItemsForCatalogMerge: orderItemRepository.relinkItemsForCatalogMerge,
  firstTrackingDates: orderTimelineRepository.firstTrackingDates,
  hasShipmentTrackingEvent: orderTimelineRepository.hasShipmentTrackingEvent,
  appendTimeline: orderTimelineService.appendTimeline,
  appendTimelineOnce: orderTimelineService.appendTimelineOnce,
  recordAddressFailure: orderAddressValidationService.recordAddressFailure,
  validateAddress: orderAddressValidationService.validateAddress,
  updateShippingAddress: orderAddressValidationService.updateShippingAddress,
  markFulfillmentReady: orderReadinessService.markFulfillmentReady,
  updateCostCenterStatusForOrder: orderCostCenterStatusService.updateCostCenterStatusForOrder,
  updatePsdStatusForOrder: orderCostCenterStatusService.updatePsdStatusForOrder,
  refreshFulfillmentStatusesForOrder: orderCostCenterStatusService.refreshFulfillmentStatusesForOrder,
  updatePsdStatusesForListing: orderCostCenterStatusService.updatePsdStatusesForListing,
  listTimelineByOrder: orderTimelineService.listByOrder,
  listTimelineByOrderItem: orderTimelineService.listByOrderItem,
  deriveOrderItemWorkflow: orderWorkflowService.deriveOrderItemWorkflow,
  ...require('./services/autoCase.service'),
  filterCaseRecoveries(...args) { return require('./services/autoCaseReconciliation.service').filterCaseRecoveries(...args); },
  runAutoCaseScan(...args) { return require('./services/autoCaseReconciliation.service').runAutoCaseScan(...args); },
  startAutoCaseScheduler() { return require('./services/autoCaseReconciliation.service').startAutoCaseScheduler(); },
  stopAutoCaseScheduler() { return require('./services/autoCaseReconciliation.service').stopAutoCaseScheduler(); },
  ensureOpenOrderCase: orderCaseService.ensureOpenOrderCase,
  upsertOrderWorkbenchBase: orderWorkbenchProjectionService.upsertOrderWorkbenchBase,
  updateOrderWorkbenchOrder: orderWorkbenchProjectionService.updateOrderWorkbenchOrder,
  updateOrderWorkbenchItem: orderWorkbenchProjectionService.updateOrderWorkbenchItem,
  syncOrderWorkbenchListingImage: orderWorkbenchProjectionService.syncOrderWorkbenchListingImage,
  syncOrderWorkbenchListingPsd: orderWorkbenchProjectionService.syncOrderWorkbenchListingPsd,
  syncOrderWorkbenchListingVariantPsd: orderWorkbenchProjectionService.syncOrderWorkbenchListingVariantPsd,
  requestRecheckJob: orderRecheckJobService.requestRecheckJob,
  getRecheckJob: orderRecheckJobService.getRecheckJob,
  scanOrderTrackingDeadlines: orderTrackingDeadlineScannerService.scanOrderTrackingDeadlines,
  startOrderTrackingDeadlineScheduler: orderTrackingDeadlineScannerService.startOrderTrackingDeadlineScheduler,
  stopOrderTrackingDeadlineScheduler: orderTrackingDeadlineScannerService.stopOrderTrackingDeadlineScheduler,
  addressValidationStatuses,
};

module.exports = publicPort;
