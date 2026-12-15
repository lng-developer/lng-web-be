const express = require('express');
const asyncHandler = require('../../../middlewares/asyncHandler');
const auth = require('../../auth/public');
const controller = require('../controllers/dashboard.controller');

const router = express.Router();
router.get('/overview', auth.authenticate,
  auth.authorizeAnyPermission('ORDERS:READ', 'ORDERS:WRITE', 'CATALOG:READ', 'CATALOG:WRITE', 'REPORTS:READ'),
  asyncHandler(controller.getOverview));

module.exports = router;
