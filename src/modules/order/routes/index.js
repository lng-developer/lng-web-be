const express = require('express');
const { registerSearchRoute } = require('../../../shared/utils/batchSearch');
const asyncHandler = require('../../../middlewares/asyncHandler');
const authPublic = require('../../auth/public');
const orderController = require('../controllers/order.controller');

const router = express.Router();
const requireOrderRead = authPublic.authorizeAnyPermission('ORDERS:READ', 'ORDERS:WRITE');
const requireOrderWrite = authPublic.authorizeAnyPermission('ORDERS:WRITE');
const requireOrderCaseManagement = authPublic.authorizeAnyPermission('ORDERS:CASE_MANAGE');
const requireOrderFulfillment = authPublic.authorizeAnyPermission('ORDERS:FULFILL');

router.get('/health', (req, res) => {
  res.status(200).json({ module: 'order', status: 'ok' });
});

registerSearchRoute(router,
  '/',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrders),
);
registerSearchRoute(router,
  '/summary',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.getOrderSummary),
);
registerSearchRoute(router,
  '/workbench',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderWorkbench),
);
router.get(
  '/workbench/details',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderWorkbenchDetails),
);
registerSearchRoute(router,
  '/export.csv',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.exportOrdersCsv),
);
registerSearchRoute(router,
  '/cases',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderCases),
);
router.post(
  '/cases',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.createOrderCase),
);
router.get(
  '/cases/:caseId',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.getOrderCase),
);
router.patch(
  '/cases/:caseId',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.updateOrderCase),
);
router.post(
  '/cases/:caseId/resolve',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.resolveOrderCase),
);
router.post(
  '/cases/:caseId/cancel',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.cancelOrderCase),
);
router.post(
  '/cases/:caseId/comments',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.addOrderCaseComment),
);
router.get(
  '/items/:orderItemId/timeline',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderItemTimeline),
);
router.get(
  '/recheck-jobs/:jobId',
  authPublic.authenticate,
  authPublic.authorizeAnyPermission('ORDERS:READ', 'ORDERS:WRITE', 'MAPPING:WRITE'),
  asyncHandler(orderController.getRecheckJob),
);
router.post('/items/:orderItemId/vendor-rematch-recovery', authPublic.authenticate, requireOrderFulfillment, asyncHandler(orderController.recoverVendorRematch));
router.post(
  '/items/:orderItemId/replacement',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.createReplacementForItem),
);
router.post(
  '/:orderId/replacement',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.createReplacementForOrder),
);
router.post(
  '/items/:orderItemId/cancel',
  authPublic.authenticate,
  requireOrderCaseManagement,
  asyncHandler(orderController.cancelOrderItem),
);
router.patch(
  '/items/:orderItemId/quantity',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.updateOrderItemQuantity),
);
router.patch(
  '/items/:orderItemId/cs-note',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.updateOrderItemCsNote),
);
router.get(
  '/items/:orderItemId',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.getOrderItem),
);
router.get(
  '/:orderId/timeline',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderTimeline),
);
router.get(
  '/:orderId/expanded',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.getExpandedOrder),
);
router.get(
  '/:orderId/items',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.listOrderItems),
);
router.patch(
  '/:orderId/shipping-address',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.updateShippingAddress),
);
router.patch(
  '/:orderId/buyer',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.updateBuyer),
);
router.patch(
  '/:orderId/shipping-service',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.updateShippingService),
);
router.post(
  '/:orderId/validate-address',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.validateAddress),
);
router.post(
  '/:orderId/override-address',
  authPublic.authenticate,
  requireOrderWrite,
  asyncHandler(orderController.overrideAddress),
);
router.get(
  '/:orderId',
  authPublic.authenticate,
  requireOrderRead,
  asyncHandler(orderController.getOrder),
);

module.exports = router;
