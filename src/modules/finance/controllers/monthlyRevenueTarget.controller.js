const httpStatus = require('../../../shared/constants/httpStatus');
const { toMonthlyRevenueTargetDto } = require('../dtos/monthlyRevenueTarget.dto');
const service = require('../services/monthlyRevenueTarget.service');
const { monthParamsSchema, monthlyRevenueTargetSchema } = require('../validators/monthlyRevenueTarget.validator');
const { assertValid } = require('./requestValidation');

async function get(req, res) {
  const { month } = assertValid(monthParamsSchema, req.params);
  const result = await service.getTarget(month, req.auth);
  res.status(httpStatus.OK).json({ success: true, data: toMonthlyRevenueTargetDto(month, result) });
}

async function save(req, res) {
  const { month } = assertValid(monthParamsSchema, req.params);
  const { targetAmount } = assertValid(monthlyRevenueTargetSchema, req.body);
  const result = await service.saveTarget(month, targetAmount, req.auth);
  res.status(httpStatus.OK).json({ success: true, data: toMonthlyRevenueTargetDto(month, result) });
}

module.exports = { get, save };
