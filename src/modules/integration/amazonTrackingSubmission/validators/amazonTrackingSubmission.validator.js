const Joi = require('joi');

const objectIdSchema = Joi.string().hex().length(24);

const confirmedHandoffs = Joi.array().items(Joi.object({
  shipmentId: objectIdSchema.required(),
  trackingNumber: Joi.string().alphanum().max(50).required(),
  shipDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
})).min(1).max(200).unique('shipmentId');

const paginationSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const createSubmissionSchema = Joi.object({
  shopId: objectIdSchema.required(),
  agentId: objectIdSchema.required(),
  confirmedHandoffs,
  shipmentIds: Joi.array().items(objectIdSchema).min(1).max(200).required(),
  allowBacklogTrackingFallback: Joi.boolean().optional(),
});

const previewSubmissionSchema = Joi.object({
  confirmedHandoffs,
  shopId: objectIdSchema.required(),
  shipmentIds: Joi.array().items(objectIdSchema).min(1).max(200).unique().optional(),
  allowBacklogTrackingFallback: Joi.boolean().optional(),
  page: Joi.number().integer().min(1).optional(),
  limit: Joi.number().integer().min(1).max(100).optional(),
  search: Joi.string().trim().max(100).allow('').optional(),
  filter: Joi.string().valid('PENDING', 'CONFIRMED', 'ALL').optional(),
  sort: Joi.string().valid('shipByDate', '-shipByDate').optional(),
  rowStatus: Joi.string().valid('statusReady', 'statusMissingData', 'statusSubmitted', 'statusFailed', 'statusConfirmed').optional(),
});

const listTrackingOrdersQuerySchema = paginationSchema.keys({
  shopId: objectIdSchema.required(),
  search: Joi.string().trim().max(255).allow('').default(''),
  filter: Joi.string().valid('PENDING', 'CONFIRMED', 'ALL').default('PENDING'),
  sort: Joi.string().valid('shipByDate', '-shipByDate'),
  status: Joi.string().valid('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED'),
  includeAmazonPreview: Joi.boolean().default(false),
});

const listSubmissionsQuerySchema = paginationSchema.keys({
  shopId: objectIdSchema.optional(),
});

const commandTrackingResultParamsSchema = Joi.object({ commandId: objectIdSchema.required() });

const leasePayloadBodySchema = Joi.object({
  clientId: Joi.string().trim().required(),
  label: Joi.string().trim().required(),
  leaseToken: Joi.string().trim().required(),
});

const manualStatusSchema = Joi.object({
  status: Joi.string().valid('SUCCEEDED', 'FAILED').allow(null).required(),
  expectedStatus: Joi.string().valid('SUCCEEDED', 'FAILED').allow(null).required(),
}).required();

const recordBatchBodySchema = leasePayloadBodySchema.keys({
  amazonBatchId: Joi.string().trim().required(),
});

const terminalBodySchema = leasePayloadBodySchema.keys({
  status: Joi.string().valid('SUCCEEDED', 'FAILED'),
  result: Joi.object({
    importedCount: Joi.number().integer().min(0).default(0),
    failedCount: Joi.number().integer().min(0).default(0),
    diagnostics: Joi.array().items(Joi.string()).default([]),
    processingReport: Joi.string().allow('', null).optional(),
    receiveOnly: Joi.boolean().strict(),
    amazonBatchId: Joi.string().trim(),
    feedHistory: Joi.string().max(16 * 1024),
  }).unknown(true).default(),
}).or('status', 'result.processingReport', 'result.feedHistory', {
  isPresent: value => typeof value === 'string' && /\S/.test(value),
});

module.exports = {
  createSubmissionSchema,
  previewSubmissionSchema,
  listTrackingOrdersQuerySchema,
  listSubmissionsQuerySchema,
  commandTrackingResultParamsSchema,
  leasePayloadBodySchema,
  manualStatusSchema,
  recordBatchBodySchema,
  terminalBodySchema,
};
