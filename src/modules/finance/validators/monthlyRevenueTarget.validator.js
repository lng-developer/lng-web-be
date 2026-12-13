const Joi = require('joi');

const monthParamsSchema = Joi.object({
  month: Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/).required(),
});

const monthlyRevenueTargetSchema = Joi.object({
  targetAmount: Joi.number().strict().integer().positive().required(),
}).required();

module.exports = { monthParamsSchema, monthlyRevenueTargetSchema };
