const { registerSearchRoute } = require('../../../shared/utils/batchSearch');
const express = require('express');
const multer = require('multer');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const asyncHandler = require('../../../middlewares/asyncHandler');
const authPublic = require('../../auth/public');
const controller = require('../controllers/shipment.controller');
const { shipmentPermissions } = require('../constants/shipment.constants');

const router = express.Router();
const requireRead = authPublic.authorizeAnyPermission(shipmentPermissions.READ);
const requireWrite = authPublic.authorizeAnyPermission(shipmentPermissions.WRITE);
const uploadTracking = multer({
  storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 + 1, files: 1, fields: 0, parts: 2 },
}).single('file');
const requireWebhookLogRead = authPublic.authorizeAnyPermission(
  shipmentPermissions.READ,
  shipmentPermissions.WRITE,
);

router.get('/manual-tracking/options', authPublic.authenticate, requireWrite, controller.manualTrackingOptions);
router.post('/manual-tracking/preview', authPublic.authenticate, requireWrite, asyncHandler(controller.previewManualTracking));
router.post('/manual-tracking/xlsx', authPublic.authenticate, requireWrite, (req, res, next) => {
  uploadTracking(req, res, error => next(error || !/\.xlsx$/i.test(req.file?.originalname || '')
    ? new AppError('Invalid or oversized tracking workbook', 400, true, errorCodes.VALIDATION_ERROR)
    : undefined));
}, asyncHandler(controller.parseManualTrackingFile));
router.patch('/:id/manual-tracking', authPublic.authenticate, requireWrite, asyncHandler(controller.updateManualTracking));

router.get('/health', (req, res) => {
  res.status(200).json({ module: 'shipment', status: 'ok' });
});

registerSearchRoute(router,
  '/',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.listShipments),
);

registerSearchRoute(router,
  '/export.csv',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.exportShipmentsCsv),
);

registerSearchRoute(router,
  '/summary',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.summarizeShipments),
);

router.get(
  '/tracking-sync/config',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.getTrackingSyncConfig),
);

router.patch(
  '/tracking-sync/config',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.updateTrackingSyncConfig),
);

router.post(
  '/tracking-sync/run',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.runTrackingSyncNow),
);

router.post(
  '/from-vendor-submissions/:vendorSubmissionId',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.createFromVendorSubmission),
);

router.get(
  '/vendor-webhooks/logs',
  authPublic.authenticate,
  requireWebhookLogRead,
  asyncHandler(controller.listVendorWebhookLogs),
);

router.get(
  '/vendor-webhooks/:provider',
  asyncHandler(controller.verifyVendorWebhook),
);

router.post(
  '/vendor-webhooks/:provider',
  asyncHandler(controller.receiveVendorWebhook),
);

router.post(
  '/vendor-tracking/recheck',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckVendorTracking),
);

router.post(
  '/vendor-tracking/recheck-submitted',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckSubmittedVendorTracking),
);

router.post(
  '/:id/recheck',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckShipment),
);

router.post(
  '/recheck-selected',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.recheckSelectedShipments),
);

router.get(
  '/order-items/:orderItemId',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getShipmentByOrderItem),
);

router.patch(
  '/:id/tracking',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.updateTracking),
);

router.patch(
  '/:id/marketplace-confirmation',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.updateMarketplaceConfirmationStatus),
);

router.patch(
  '/:id/status',
  authPublic.authenticate,
  requireWrite,
  asyncHandler(controller.updateStatus),
);

router.get(
  '/:id',
  authPublic.authenticate,
  requireRead,
  asyncHandler(controller.getShipment),
);

module.exports = router;
