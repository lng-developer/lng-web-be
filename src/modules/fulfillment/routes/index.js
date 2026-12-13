const express = require('express');
const asyncHandler = require('../../../middlewares/asyncHandler');
const auth = require('../../auth/public');
const { fulfillmentReadSource: submissions } = require('../../vendorSubmission/public');
const { fulfillmentReadSource: shipments, trackingSyncPermission } = require('../../shipment/public');
const controller = require('../controllers/fulfillmentOrder.controller');

const router = express.Router();
const requireTrackingWrite = auth.authorizeAnyPermission(trackingSyncPermission);
router.get(
  '/orders',
  auth.authenticate,
  auth.authorizeAnyPermission(submissions.permission, shipments.permission, trackingSyncPermission),
  asyncHandler(controller.listOrders),
);
router.get('/pending-tracking/shipment-ids', auth.authenticate, requireTrackingWrite, asyncHandler(controller.listPendingShipmentIds));
router.post('/tracking-recheck-jobs', auth.authenticate, requireTrackingWrite, asyncHandler(controller.requestTrackingRecheck));
router.get('/tracking-recheck-jobs/:id', auth.authenticate, requireTrackingWrite, asyncHandler(controller.getTrackingRecheck));

module.exports = router;
