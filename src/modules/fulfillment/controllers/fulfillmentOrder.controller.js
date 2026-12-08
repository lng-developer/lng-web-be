const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { listOrderQuerySchema } = require('../validators/fulfillmentOrder.validator');
const service = require('../services/fulfillmentOrder.service');

async function listOrders(req, res) {
  const { value, error } = listOrderQuerySchema.validate(req.query, { abortEarly: false });
  if (error) {
    const details = error.details.map(({ message, path, type }) => ({ message, path, type }));
    throw new AppError('Validation failed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
  }
  res.status(httpStatus.OK).json({ success: true, data: await service.listOrders(value, req.auth) });
}

module.exports = { listOrders };
