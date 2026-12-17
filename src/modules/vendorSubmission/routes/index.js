const { registerSearchRoute } = require('../../../shared/utils/batchSearch');
const express = require('express');
const asyncHandler = require('../../../middlewares/asyncHandler');
const authPublic = require('../../auth/public');
const controller = require('../controllers/vendorSubmission.controller');
const { vendorSubmissionPermissions } = require('../constants/vendorSubmission.constants');

const router = express.Router();
const requireRead = authPublic.authorizeAnyPermission(vendorSubmissionPermissions.READ);
const requireWrite = authPublic.authorizeAnyPermission(vendorSubmissionPermissions.WRITE);

router.get('/health', (req, res) => {
  res.status(200).json({ module: 'vendorSubmission', status: 'ok' });
});

registerSearchRoute(router,
  '/',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.listSubmissions),
);

registerSearchRoute(router,
  '/export.csv',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.exportSubmissionsCsv),
);

registerSearchRoute(router,
  '/summary',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.summarizeSubmissions),
);

router.post(
  '/from-production-tasks/:productionTaskId',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.createFromProductionTask),
);

router.post(
  '/recheck/production-tasks/:productionTaskId',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckProductionTask),
);

router.post(
  '/recheck-ready-production-tasks',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckReadyProductionTasks),
);

router.get(
  '/:id/payload-preview',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getPayloadPreview),
);

router.post(
  '/:id/mark-submitted',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.markSubmitted),
);

router.post(
  '/:id/submit-to-vendor',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.submitToVendor),
);

router.post(
  '/:id/place',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.placeTwinklprintOrder),
);

router.post(
  '/:id/reconcile',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.reconcile),
);

router.post(
  '/:id/mark-failed',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.markFailed),
);

router.post(
  '/:id/retry',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.retry),
);

router.post(
  '/:id/cancel',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.cancel),
);

router.get(
  '/:id',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getSubmission),
);

module.exports = router;
