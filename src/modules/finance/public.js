const service = require('./services/financeSnapshot.service');
const financeImportService = require('./services/financeImport.service');
const { enqueueSnapshotRecalculation } = require('./services/financeSnapshotQueue.service');
const { reconcileSnapshots } = require('./services/financeSnapshotReconciliation.service');
const { pageSellerBackfillAds, applySellerBackfillAds } = require('./services/adsSellerBackfill.service');
const { canReadAdsSpendInScope } = require('./services/financeAccess.service');

const publicPort = {
  async getMonthlyRevenueTarget(month, auth) {
    const result = await require('./services/monthlyRevenueTarget.service').getTarget(month, auth);
    return require('./dtos/monthlyRevenueTarget.dto').toMonthlyRevenueTargetDto(month, result);
  },
  assertVendorRefundAccess: service.assertVendorRefundAccess,
  getSnapshotByOrderItem: service.getSnapshotByOrderItem,
  listFilterOptions: service.listFilterOptionsByQuery,
  listSnapshotsByOrderItemIds: service.listSnapshotsByOrderItemIds,
  listActualFulfillmentTotals: service.listActualFulfillmentTotals,
  recalculateOrder: service.recalculateOrder,
  recalculateOrders: service.recalculateOrders,
  recalculateOrderItem: service.recalculateOrderItem,
  releaseVendorCostForRematch: service.releaseVendorCostForRematch,
  updateActualVendorCost: service.updateActualVendorCost,
  requestRecalculation: enqueueSnapshotRecalculation,
  requestSnapshotRecalculation: enqueueSnapshotRecalculation,
  reconcileSnapshots,
  summarizeBySeller: service.summarizeBySeller,
  dashboardRevisions: service.dashboardRevisions,
  dashboardDays: service.dashboardDays,
  summarizeSellerRanking: service.summarizeSellerRanking,
  summarizeSellerDaily: service.summarizeSellerDaily,
  summarizeByTeam: service.summarizeByTeam,
  summarizeAdsByChannel: service.summarizeAdsByChannel,
  summarizeAdsDaily: service.summarizeAdsDaily,
  summarizeAdsBySeller: service.summarizeAdsBySeller,
  summarizeAdsSellerDaily: service.summarizeAdsSellerDaily,
  pageSellerBackfillAds,
  applySellerBackfillAds,
  canReadAdsSpendInScope,
  listConfirmedZeroAdsDays: service.listConfirmedZeroAdsDays,
  resolveOperatingCosts: service.resolveOperatingCosts,
  summarizeDaily: service.summarizeDaily,
  summarizeQuality: service.summarizeQuality,
  summarizeDailyProfit: service.summarizeDailyProfit,
  orderProfitabilityBatches: service.orderProfitabilityBatches,
  summarizeOrderProfitability: service.listOrderProfitability,
  importAdsFromFile: financeImportService.importAdsFromFile,
  importMappedAdsFromFile: financeImportService.importMappedAdsFromFile,
  relinkFinanceRowsForOrderItem: financeImportService.relinkFinanceRowsForOrderItem,
  reconcileSkippedOrderItemFinance: financeImportService.reconcileSkippedOrderItemFinance,
  hasCompletedAdsImportSource: financeImportService.hasCompletedAdsImportSource,
};

module.exports = publicPort;
