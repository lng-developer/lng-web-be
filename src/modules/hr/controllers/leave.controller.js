const fs = require('fs');
const { pipeline } = require('stream/promises');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const isClientAbortedStreamError = require('../../../shared/utils/isClientAbortedStreamError');
const service = require('../services/leave.service');
const {
  accrueBalancesSchema,
  adjustBalanceSchema,
  approveSchema,
  attachmentParamsSchema,
  attachmentSchema,
  attachmentUploadFieldsSchema,
  balanceParamsSchema,
  balanceYearQuerySchema,
  cancelSchema,
  createRequestSchema,
  carryOverBalancesSchema,
  decisionSchema,
  listBalancesQuerySchema,
  listMyRequestsSchema,
  listRequestsSchema,
  requestIdParamsSchema,
  requestChangesSchema,
  refundSchema,
  resetBalancesSchema,
  upsertBalanceSchema,
  validate,
} = require('../validators/leave.validator');

function assertValid(schema, payload) {
  const { value, details } = validate(schema, payload);
  if (details) {
    throw new AppError('Validation failed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
  }
  return value;
}

async function getMyBalances(req, res) {
  const { year } = assertValid(balanceYearQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.getMyBalances(year, req.auth) });
}

async function listBalances(req, res) {
  const query = assertValid(listBalancesQuerySchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listBalances(query, req.auth) });
}

async function getBalance(req, res) {
  const { profileId, year, leaveType } = assertValid(balanceParamsSchema, req.params);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.getBalance(profileId, year, leaveType, req.auth),
  });
}

async function upsertBalance(req, res) {
  const { profileId, year, leaveType } = assertValid(balanceParamsSchema, req.params);
  const payload = assertValid(upsertBalanceSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.upsertBalance(profileId, year, leaveType, payload, req.auth),
  });
}

async function createRequest(req, res) {
  const payload = assertValid(createRequestSchema, req.body);
  res.status(httpStatus.CREATED).json({ success: true, data: await service.createRequest(payload, req.auth) });
}

async function updateRequest(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(createRequestSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.updateRequest(requestId, payload, req.auth) });
}

async function previewRequest(req, res) {
  const payload = assertValid(createRequestSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.previewRequest(payload, req.auth) });
}

async function adjustBalance(req, res) {
  const { profileId, year, leaveType } = assertValid(balanceParamsSchema, req.params);
  const payload = assertValid(adjustBalanceSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.adjustBalance(profileId, year, leaveType, payload, req.auth),
  });
}

async function accrueBalances(req, res) {
  const payload = assertValid(accrueBalancesSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.accrueBalances(payload, req.auth) });
}

async function resetBalances(req, res) {
  const payload = assertValid(resetBalancesSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.resetBalances(payload, req.auth) });
}

async function carryOverBalances(req, res) {
  const payload = assertValid(carryOverBalancesSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.carryOverBalances(payload, req.auth) });
}

async function attachReferences(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(attachmentSchema, req.body);
  res.status(httpStatus.OK).json({ success: true, data: await service.attachReferences(requestId, payload, req.auth) });
}

async function uploadAttachment(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const { filename } = assertValid(attachmentUploadFieldsSchema, req.body || {});
  const file = req.file && { ...req.file, originalname: filename || req.file.originalname };
  const data = await service.uploadAttachment(requestId, file, req.auth);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function downloadAttachment(req, res) {
  const { requestId, mediaId } = assertValid(attachmentParamsSchema, req.params);
  await service.withAttachment(requestId, mediaId, req.auth, async ({ mediaAsset, localPath }) => {
    res.attachment(mediaAsset.originalFilename || 'attachment');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    if (Number.isInteger(mediaAsset.size)) res.setHeader('Content-Length', mediaAsset.size);
    try {
      await pipeline(fs.createReadStream(localPath), res);
    } catch (error) {
      if (!isClientAbortedStreamError(error, res)) throw error;
    }
  });
}

async function listRequests(req, res) {
  const query = assertValid(listRequestsSchema, req.query);
  res.status(httpStatus.OK).json({ success: true, data: await service.listRequests(query, req.auth) });
}

async function listMyRequests(req, res) {
  const query = assertValid(listMyRequestsSchema, req.query);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.listRequests({ ...query, own: true }, req.auth),
  });
}

async function approveRequest(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(approveSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.approveRequest(requestId, req.auth, payload),
  });
}

async function rejectRequest(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(decisionSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.rejectRequest(requestId, payload, req.auth),
  });
}

async function requestChanges(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(requestChangesSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.requestChanges(requestId, payload, req.auth),
  });
}

async function cancelRequest(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(cancelSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.cancelRequest(requestId, payload, req.auth),
  });
}

async function refundRequest(req, res) {
  const { requestId } = assertValid(requestIdParamsSchema, req.params);
  const payload = assertValid(refundSchema, req.body);
  res.status(httpStatus.OK).json({
    success: true,
    data: await service.refundRequest(requestId, payload, req.auth),
  });
}

module.exports = {
  accrueBalances,
  adjustBalance,
  approveRequest,
  attachReferences,
  cancelRequest,
  carryOverBalances,
  createRequest,
  downloadAttachment,
  getBalance,
  getMyBalances,
  listBalances,
  listMyRequests,
  listRequests,
  previewRequest,
  rejectRequest,
  refundRequest,
  requestChanges,
  resetBalances,
  upsertBalance,
  updateRequest,
  uploadAttachment,
};
