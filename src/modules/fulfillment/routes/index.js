const express = require('express');
const asyncHandler = require('../../../middlewares/asyncHandler');
const auth = require('../../auth/public');
const { fulfillmentReadSource: submissions } = require('../../vendorSubmission/public');
const { fulfillmentReadSource: shipments, trackingSyncPermission } = require('../../shipment/public');
const controller = require('../controllers/fulfillmentOrder.controller');

const router = express.Router();
router.get(
  '/orders',
  auth.authenticate,
  auth.authorizeAnyPermission(submissions.permission, shipments.permission, trackingSyncPermission),
  asyncHandler(controller.listOrders),
);

module.exports = router;
