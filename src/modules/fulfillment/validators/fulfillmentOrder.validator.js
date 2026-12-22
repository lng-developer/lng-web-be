const { batchSearchSchema } = require('../../../shared/utils/batchSearch');
const Joi = require('joi');
const { ALLOWED_REPORT_TIMEZONES } = require('../../../shared/utils/reportTimeZone');
const { supportedTrackingProviders } = require('../../shipment/public');

const dateOnly = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return helpers.message({ custom: '{{#label}} must be a valid YYYY-MM-DD date' });
  }
  return value;
});

const listOrderQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  page: Joi.number().integer().min(1).max(Math.floor(Number.MAX_SAFE_INTEGER / 100)).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  externalOrderId: Joi.string().trim().max(160).empty(''),
  externalOrderIds: Joi.string().max(4000).custom((value, helpers) => {
    const ids = value.split(',').map(id => id.trim());
    if (ids.length > 100 || ids.some(id => !id || id.length > 160 || /[\r\n\t]/.test(id))) {
      return helpers.message({ custom: '{{#label}} must contain 1 to 100 comma-separated order IDs of up to 160 characters each' });
    }
    return [...new Set(ids)];
  }),
  progress: Joi.string().valid('SUBMISSION_FAILED', 'TRACKING_PENDING', 'READY', 'DELIVERED'),
  shopId: Joi.string().hex().length(24).lowercase(),
  provider: Joi.string().trim().uppercase().max(100).empty(''),
  view: Joi.string().valid('table'),
  fresh: Joi.boolean(),
  trackingNumber: Joi.string().trim().max(160).empty(''),
  dateFrom: dateOnly,
  dateTo: dateOnly,
  timeZone: Joi.string().valid(...ALLOWED_REPORT_TIMEZONES),
  sort: Joi.string().valid('updatedAt', '-updatedAt', 'lastSubmittedAt', '-lastSubmittedAt', 'lastShippedAt', '-lastShippedAt',
    'lastTrackingCheckedAt', '-lastTrackingCheckedAt')
    .default('-updatedAt'),
}).oxor('externalOrderId', 'externalOrderIds').custom((value, helpers) => {
  if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
    return helpers.message({ custom: 'dateFrom must be on or before dateTo' });
  }
  return value;
});

const pendingShipmentQuerySchema = listOrderQuerySchema
  .fork(['progress', 'sort', 'view', 'fresh'], (field) => field.strip())
  .keys({ provider: Joi.string().trim().uppercase().valid(...supportedTrackingProviders).required() });
const trackingRecheckJobSchema = pendingShipmentQuerySchema.keys({ batchSearch: batchSearchSchema }).fork(['page', 'limit'], (field) => field.strip());
const trackingRecheckJobIdSchema = Joi.object({ id: Joi.string().guid({ version: 'uuidv4' }).required() });

module.exports = { listOrderQuerySchema, pendingShipmentQuerySchema, trackingRecheckJobSchema, trackingRecheckJobIdSchema };
