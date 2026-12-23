const httpStatus = require('../../../shared/constants/httpStatus');
const service = require('../services/shipment.service');
const { readTrackingXlsx } = require('../services/manualTrackingXlsx.service');
const { AMAZON_SHIPPING_SERVICES } = require('../constants/shipment.constants');
const trackingSyncConfigService = require('../services/trackingSyncConfig.service');
const trackingScheduler = require('../services/vendorTrackingRecheckScheduler.service');
const webhookService = require('../services/shipmentWebhook.service');
const {
  exportShipmentsQuerySchema,
  listWebhookLogsQuerySchema,
  listShipmentsQuerySchema,
  recheckSelectedShipmentsSchema,
  recheckShipmentSchema,
  summaryQuerySchema,
  marketplaceConfirmationSchema,
  manualTrackingSchema,
  previewManualTrackingSchema,
  updateStatusSchema,
  updateTrackingSchema,
  trackingSyncConfigSchema,
  vendorTrackingBatchRecheckSchema,
  vendorTrackingRecheckSchema,
} = require('../validators/shipment.validator');
const { assertValid } = require('./requestValidation');

function auditAuth(req) {
  return {
    ...req.auth,
    source: 'HTTP',
    auditContext: {
      requestId: req.id ? String(req.id).slice(0, 200) : null,
      ipAddress: req.ip ? String(req.ip).slice(0, 100) : null,
      userAgent: req.get?.('user-agent') ? String(req.get('user-agent')).slice(0, 500) : null,
    },
  };
}

async function listShipments(req, res) {
  const query = assertValid(listShipmentsQuerySchema, req.query);
  if (req.batchSearch) query.batchSearch = req.batchSearch;
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.listShipments(query, req.auth),
  });
}

async function exportShipmentsCsv(req, res) {
  const query = assertValid(exportShipmentsQuerySchema, req.query);
  if (req.batchSearch) query.batchSearch = req.batchSearch;
  const csv = await service.exportShipmentsCsv(query, req.auth);
  res
    .status(httpStatus.OK)
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="shipments.csv"')
    .send(csv);
}

async function getShipment(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getShipment(req.params.id, req.auth),
  });
}

async function getShipmentByOrderItem(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getShipmentByOrderItem(req.params.orderItemId, req.auth),
  });
}

async function createFromVendorSubmission(req, res) {
  res.status(httpStatus.CREATED).json({
    success: true,
    data: await service.createFromVendorSubmission(req.params.vendorSubmissionId, auditAuth(req)),
  });
}

function manualTrackingOptions(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: { services: AMAZON_SHIPPING_SERVICES } });
}

async function previewManualTracking(req, res) {
  const payload = assertValid(previewManualTrackingSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.previewManualTracking(payload, req.auth) });
}

async function updateManualTracking(req, res) {
  const payload = assertValid(manualTrackingSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.updateManualTracking(req.params.id, payload, auditAuth(req)) });
}

async function parseManualTrackingFile(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: { rows: await readTrackingXlsx(req.file?.buffer) } });
}

async function updateTracking(req, res) {
  const payload = assertValid(updateTrackingSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.updateTracking(req.params.id, { ...payload, reportedShippedAt: payload.shippedAt }, auditAuth(req)),
  });
}

async function updateMarketplaceConfirmationStatus(req, res) {
  const payload = assertValid(marketplaceConfirmationSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.updateMarketplaceConfirmationStatus(req.params.id, payload, auditAuth(req)) });
}

async function updateStatus(req, res) {
  const payload = assertValid(updateStatusSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.updateStatus(req.params.id, payload, auditAuth(req)),
  });
}

async function recheckVendorTracking(req, res) {
  const payload = assertValid(vendorTrackingRecheckSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.recheckVendorTracking(payload, auditAuth(req)),
  });
}

async function recheckShipment(req, res) {
  const payload = assertValid(recheckShipmentSchema, req.body || {});
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.recheckShipment(req.params.id, auditAuth(req), payload),
  });
}

async function recheckSelectedShipments(req, res) {
  const { shipmentIds, pendingProvider } = assertValid(recheckSelectedShipmentsSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.recheckSelectedShipments(shipmentIds, auditAuth(req), pendingProvider),
  });
}

async function recheckSubmittedVendorTracking(req, res) {
  const payload = assertValid(vendorTrackingBatchRecheckSchema, req.body);
  if (payload.limit) payload.limit = Math.min(payload.limit, 100);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.recheckSubmittedVendorTracking({
      ...payload,
      perVendor: payload.provider ? false : (payload.perVendor ?? true),
    }, auditAuth(req)),
  });
}

async function getTrackingSyncConfig(req, res) {
  res.status(httpStatus.OK).json({ success: true, data: await trackingSyncConfigService.getWithMonitoring(req.auth) });
}

async function updateTrackingSyncConfig(req, res) {
  const payload = assertValid(trackingSyncConfigSchema, req.body);
  const config = await trackingSyncConfigService.update(payload, auditAuth(req));
  trackingScheduler.applyTrackingSyncConfig(config);
  res.status(httpStatus.OK).json({ success: true, data: config });
}

async function runTrackingSyncNow(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await trackingScheduler.runOnce({ ...auditAuth(req), system: false }),
  });
}

async function summarizeShipments(req, res) {
  const query = assertValid(summaryQuerySchema, req.query);
  if (req.batchSearch) query.batchSearch = req.batchSearch;
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.summarizeShipments(query, req.auth),
  });
}

async function verifyVendorWebhook(req, res) {
  res.status(httpStatus.OK).json({
    success: true,
    data: await webhookService.verifyVendorWebhook(req.params.provider, req),
  });
}

async function receiveVendorWebhook(req, res) {
  const result = await webhookService.receiveVendorWebhook(req.params.provider, req);
  res.status(result.statusCode).json({
    success: true,
    data: result.data,
  });
}

async function listVendorWebhookLogs(req, res) {
  const query = assertValid(listWebhookLogsQuerySchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await webhookService.listWebhookLogs(query, req.auth),
  });
}

module.exports = {
  manualTrackingOptions,
  previewManualTracking,
  updateManualTracking,
  parseManualTrackingFile,
  createFromVendorSubmission,
  exportShipmentsCsv,
  getShipment,
  getShipmentByOrderItem,
  listVendorWebhookLogs,
  listShipments,
  getTrackingSyncConfig,
  recheckSelectedShipments,
  recheckSubmittedVendorTracking,
  recheckVendorTracking,
  recheckShipment,
  runTrackingSyncNow,
  receiveVendorWebhook,
  summarizeShipments,
  updateMarketplaceConfirmationStatus,
  updateStatus,
  updateTrackingSyncConfig,
  updateTracking,
  verifyVendorWebhook,
};
