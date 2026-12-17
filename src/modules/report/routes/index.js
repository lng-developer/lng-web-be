const express = require('express');
const { registerSearchRoute } = require('../../../shared/utils/batchSearch');
const asyncHandler = require('../../../middlewares/asyncHandler');
const authPublic = require('../../auth/public');
const { reportPermissions } = require('../constants/report.constants');
const controller = require('../controllers/report.controller');

const router = express.Router();
const requireRead = authPublic.authorizeAnyPermission(reportPermissions.READ);

router.get('/health', (req, res) => {
  res.status(200).json({ module: 'report', status: 'ok' });
});

router.get('/filter-options', authPublic.authenticate, requireRead, asyncHandler(controller.getFilterOptions));

router.get('/export.csv', authPublic.authenticate, requireRead, asyncHandler(controller.exportReportCsv));

router.get('/finance/coverage', authPublic.authenticate, requireRead, asyncHandler(controller.getFinanceCoverage));

router.get('/finance/daily', authPublic.authenticate, requireRead, asyncHandler(controller.getFinanceDaily));

router.get('/product-sales', authPublic.authenticate, requireRead, asyncHandler(controller.getProductSales));

router.get('/buyers/insights', authPublic.authenticate, requireRead, asyncHandler(controller.getBuyerInsights));

router.get(
  '/ads/channel-performance',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getAdsChannelPerformance),
);

router.get('/ads/by-seller', authPublic.authenticate, requireRead, asyncHandler(controller.getAdsSellerAttribution));

router.get('/ads/daily', authPublic.authenticate, requireRead, asyncHandler(controller.getAdsDaily));

router.get('/ads/seller-daily', authPublic.authenticate, requireRead, asyncHandler(controller.getAdsSellerDaily));

router.get(
  '/finance/daily-profit',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getFinanceDailyProfit),
);

registerSearchRoute(router,
  '/finance/orders-profitability',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getFinanceOrderProfitability),
);

router.get('/finance/by-seller', authPublic.authenticate, requireRead, asyncHandler(controller.getFinanceBySeller));

router.get(
  '/finance/seller-daily',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getFinanceSellerDaily),
);

router.get('/finance/by-team', authPublic.authenticate, requireRead, asyncHandler(controller.getFinanceByTeam));

router.get('/vendor/performance', authPublic.authenticate, requireRead, asyncHandler(controller.getVendorPerformance));

router.get(
  '/operations/overview',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getOperationsOverview),
);

module.exports = router;
