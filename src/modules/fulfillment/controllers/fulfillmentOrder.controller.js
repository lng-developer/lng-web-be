const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const {
  listOrderQuerySchema, pendingShipmentQuerySchema, trackingRecheckJobSchema, trackingRecheckJobIdSchema,
} = require('../validators/fulfillmentOrder.validator');
const service = require('../services/fulfillmentOrder.service');
const jobs = require('../services/trackingRecheckJob.service');

function assertValid(schema, input) {
  const { value, error } = schema.validate(input, { abortEarly: false });
  if (error) {
    const details = error.details.map(({ message, path, type }) => ({ message, path, type }));
    throw new AppError('Validation failed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
  }
  return value;
}

async function listOrders(req, res) {
  const value = assertValid(listOrderQuerySchema, req.query);
  if (req.batchSearch) value.batchSearch = req.batchSearch;
  const timing = {};
  const data = await service.listOrders(value, req.auth, timing);
  if (timing.path) res.append('Server-Timing', `fulfillment-${timing.path}`);
  res.status(httpStatus.OK).json({ success: true, data });
}

async function listPendingShipmentIds(req, res) {
  const query = assertValid(pendingShipmentQuerySchema, req.query);
  if (req.batchSearch) query.batchSearch = req.batchSearch;
  res.status(httpStatus.OK).json({ success: true, data: await service.listPendingShipmentIds(query, req.auth) });
}

async function requestTrackingRecheck(req, res) {
  const query = assertValid(trackingRecheckJobSchema, req.body || {});
  res.status(httpStatus.ACCEPTED).json({ success: true, data: await jobs.requestJob(query, req.auth) });
}

async function getTrackingRecheck(req, res) {
  const { id } = assertValid(trackingRecheckJobIdSchema, req.params);
  res.status(httpStatus.OK).json({ success: true, data: await jobs.getJob(id, req.auth) });
}

module.exports = { listOrders, listPendingShipmentIds, requestTrackingRecheck, getTrackingRecheck };
