const Joi = require('joi');
const { supportedTrackingProviders } = require('../../shipment/public');

const dateOnly = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return helpers.message({ custom: '{{#label}} must be a valid YYYY-MM-DD date' });
  }
  return value;
});

const listOrderQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).max(Math.floor(Number.MAX_SAFE_INTEGER / 100)).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  externalOrderId: Joi.string().trim().max(160).empty(''),
  progress: Joi.string().valid('SUBMISSION_FAILED', 'TRACKING_PENDING', 'READY', 'DELIVERED'),
  shopId: Joi.string().hex().length(24).lowercase(),
  provider: Joi.string().trim().uppercase().max(100).empty(''),
  view: Joi.string().valid('table'),
  fresh: Joi.boolean(),
  trackingNumber: Joi.string().trim().max(160).empty(''),
  dateFrom: dateOnly,
  dateTo: dateOnly,
  sort: Joi.string().valid('updatedAt', '-updatedAt', 'lastSubmittedAt', '-lastSubmittedAt', 'lastShippedAt', '-lastShippedAt')
    .default('-updatedAt'),
}).custom((value, helpers) => {
  if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
    return helpers.message({ custom: 'dateFrom must be on or before dateTo' });
  }
  return value;
});

const pendingShipmentQuerySchema = listOrderQuerySchema
  .fork(['progress', 'sort', 'view', 'fresh'], (field) => field.strip())
  .keys({ provider: Joi.string().trim().uppercase().valid(...supportedTrackingProviders).required() });
const trackingRecheckJobSchema = pendingShipmentQuerySchema.fork(['page', 'limit'], (field) => field.strip());
const trackingRecheckJobIdSchema = Joi.object({ id: Joi.string().guid({ version: 'uuidv4' }).required() });

module.exports = { listOrderQuerySchema, pendingShipmentQuerySchema, trackingRecheckJobSchema, trackingRecheckJobIdSchema };
