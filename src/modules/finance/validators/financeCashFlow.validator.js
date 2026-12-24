const Joi = require('joi');
const { ALLOWED_REPORT_TIMEZONES } = require('../../../shared/utils/reportTimeZone');

const objectId = Joi.string().hex().length(24);

function validate(schema, payload) {
  const result = schema.validate(payload, {
    abortEarly: false,
    stripUnknown: true,
    convert: true,
  });
  if (!result.error) return { value: result.value };
  return {
    value: result.value,
    details: result.error.details.map((detail) => ({
      message: detail.message,
      path: detail.path,
      type: detail.type,
    })),
  };
}

const listCashFlowQuerySchema = Joi.object({
  workspace: Joi.string().valid('CASH_FLOW', 'SETTLEMENTS'),
  timeZone: Joi.string().valid(...ALLOWED_REPORT_TIMEZONES),
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  currency: Joi.string().trim().uppercase().length(3),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
  status: Joi.string().valid('LINKED', 'UNLINKED', 'NEEDS_REVIEW'),
  sourceKind: Joi.string().trim().uppercase().valid('TRANSACTION', 'SETTLEMENT_ACTIVITY', 'FEE'),
  transactionStatus: Joi.string().trim().uppercase().valid('DEFERRED', 'RELEASED'),
  externalOrderId: Joi.string().trim().max(120),
  releaseDate: Joi.string().trim().pattern(/^(?:\d{4}-\d{2}-\d{2}|UNSCHEDULED)$/),
  groupBy: Joi.string().trim().uppercase().valid('ORDER', 'LINE'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const forecastQuerySchema = Joi.object({
  shopId: objectId.lowercase(),
  marketplaceCode: Joi.string().trim().uppercase().alphanum().max(20),
  currency: Joi.string().trim().uppercase().pattern(/^[A-Z]{3}$/),
  timeZone: listCashFlowQuerySchema.extract('timeZone'),
  externalOrderId: listCashFlowQuerySchema.extract('externalOrderId'),
  groupBy: listCashFlowQuerySchema.extract('groupBy'),
  page: listCashFlowQuerySchema.extract('page'),
  limit: listCashFlowQuerySchema.extract('limit'),
  releaseDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((date, helpers) => {
    const ms = Date.parse(date);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date) ? date : helpers.error('string.isoDate');
  }),
  bucket: Joi.string().valid('DEFERRED', 'DAYS_7', 'DAYS_14', 'DAYS_30', 'WEEK_1', 'WEEK_2',
    'DAYS_15_TO_30', 'LATER', 'OVERDUE', 'UNSCHEDULED', 'REVIEW', 'CONFLICT'),
  reason: Joi.string().valid('OUTSIDE_WINDOW', 'AFTER_WINDOW', 'MISSING_IN_WINDOW',
    'POSSIBLE_RELEASE', 'AMBIGUOUS_RELEASE', 'CONFLICT'),
});

const historySchema = forecastQuerySchema.fork(
  ['timeZone', 'groupBy', 'page', 'limit', 'currency', 'releaseDate', 'bucket', 'reason'], field => field.forbidden(),
);
const previewSchema = Joi.object({
  shopId: objectId.lowercase().required(),
  marketplaceCode: forecastQuerySchema.extract('marketplaceCode').required(),
  batchId: objectId.lowercase().required(),
  conflictId: Joi.string().hex().length(64).lowercase().required(),
});
const resolveSchema = previewSchema.keys({
  decision: Joi.string().valid('PENDING', 'DUPLICATE', 'SEPARATE').required(),
  revision: Joi.number().integer().min(0).required(),
  itemIds: Joi.array().items(objectId.lowercase()).unique().max(100).required()
    .when('decision', { is: 'PENDING', then: Joi.array().length(0), otherwise: Joi.array().min(1) }),
  note: Joi.string().trim().min(1).max(500).required(),
});

module.exports = { listCashFlowQuerySchema, forecastQuerySchema, historySchema, previewSchema, resolveSchema, validate };
