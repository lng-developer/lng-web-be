const fulfillmentPlanService = require('./services/fulfillmentPlan.service');
const mappingRuleService = require('./services/mappingRule.service');
const fulfillmentPlanRepository = require('./repositories/fulfillmentPlan.repository');
const sellerMappingBackfill = require('./services/sellerMappingBackfill.service');
const { isVendorSelectionSyncPending } = require('./repositories/fulfillmentSideEffectRequest.repository');

const publicPort = {
  startSellerMappingBackfillScheduler: sellerMappingBackfill.startSellerMappingBackfillScheduler,
  stopSellerMappingBackfillScheduler: sellerMappingBackfill.stopSellerMappingBackfillScheduler,
  syncOrderItemQuantity: fulfillmentPlanService.syncOrderItemQuantity,
  getFulfillmentPlanForOrderItem: fulfillmentPlanService.getFulfillmentPlanForOrderItem,
  resetFulfillmentPlanForVendorRematch: fulfillmentPlanService.resetFulfillmentPlanForVendorRematch,
  listFulfillmentPlansForOrderItems: fulfillmentPlanService.listFulfillmentPlansForOrderItems,
  previewFulfillmentPlan: fulfillmentPlanService.previewFulfillmentPlan,
  previewRule: mappingRuleService.previewRule,
  normalizeAmazonAdsSellerRows: mappingRuleService.normalizeAmazonAdsSellerRows,
  normalizeSkuForContext: mappingRuleService.normalizeSkuForContext,
  resolveFulfillmentPlan: fulfillmentPlanService.resolveFulfillmentPlan,
  recheckFulfillmentPlan: fulfillmentPlanService.recheckFulfillmentPlan,
  recheckBlockedFulfillmentPlansForListingVariant: fulfillmentPlanService.recheckBlockedFulfillmentPlansForListingVariant,
  searchVendorCandidatesForOrderItem: fulfillmentPlanService.searchVendorCandidatesForOrderItem,
  selectFulfillmentPlan: fulfillmentPlanService.selectFulfillmentPlan,
  isVendorSelectionSyncPending,
  findRuleConflicts: mappingRuleService.findRuleConflicts,
  listAuthorableShops: mappingRuleService.listAuthorableShops,
  listRuleHistory: mappingRuleService.listRuleHistory,
  listFulfillmentPlansByOrderItemIds: fulfillmentPlanService.listFulfillmentPlansByOrderItemIds,
  listFulfillmentPlansByListingId: fulfillmentPlanRepository.listByListingId,
  findVendorReferences: fulfillmentPlanRepository.findVendorReferences,
  relinkFulfillmentPlansForCatalogMerge: fulfillmentPlanRepository.relinkPlansForCatalogMerge,
};

module.exports = publicPort;
