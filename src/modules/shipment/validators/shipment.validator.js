const Joi = require('joi');
const {
  shipmentStatuses,
  marketplaceConfirmationStatuses,
  SUPPORTED_TRACKING_PROVIDERS,
} = require('../constants/shipment.constants');

const objectId = Joi.string().hex().length(24);
const dateOnly = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const dateParam = Joi.alternatives().try(dateOnly, Joi.date().iso());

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

const listShipmentsQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  id: objectId,
  status: Joi.string().trim().uppercase().valid(...Object.values(shipmentStatuses)),
  provider: Joi.string().trim().uppercase().max(80),
  marketplaceConfirmationStatus: Joi.string().trim().uppercase().valid(...Object.values(marketplaceConfirmationStatuses)),
  vendorSubmissionId: objectId,
  orderId: objectId,
  orderItemId: objectId,
  shopId: objectId,
  externalOrderId: Joi.string().trim().max(160),
  vendorExternalOrderId: Joi.string().trim().max(160),
  trackingNumber: Joi.string().trim().max(160),
  carrier: Joi.string().trim().max(80),
  dateFrom: dateParam,
  dateTo: dateParam,
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const exportShipmentsQuerySchema = listShipmentsQuerySchema.keys({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(5000).default(5000),
});

const summaryQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  id: objectId,
  status: Joi.string().trim().uppercase().valid(...Object.values(shipmentStatuses)),
  provider: Joi.string().trim().uppercase().max(80),
  shopId: objectId,
  externalOrderId: Joi.string().trim().max(160),
  vendorExternalOrderId: Joi.string().trim().max(160),
  trackingNumber: Joi.string().trim().max(160),
  carrier: Joi.string().trim().max(80),
  dateFrom: dateParam,
  dateTo: dateParam,
});

const manualFields = {
  carrier: Joi.string().trim().max(80),
  vendorShipMethod: Joi.string().trim().max(120),
  trackingNumber: Joi.string().trim().max(160),
  shipDate: Joi.string().trim().max(32).allow(''),
  note: Joi.string().trim().max(1000).allow('', null),
};
const manualTrackingSchema = Joi.object({
  ...manualFields,
  expectedUpdatedAt: Joi.date().iso().required(),
  reopenConfirmed: Joi.boolean().strict(),
  importReplacement: Joi.boolean().strict(),
  additionalShipments: Joi.array().min(1).max(499).unique('id').items(Joi.object({
    id: objectId.lowercase().required(), expectedUpdatedAt: Joi.date().iso().required(),
  })),
  replace: Joi.boolean().strict().default(false).when('reopenConfirmed', { is: true, then: Joi.valid(true).required() }),
  shipDate: manualFields.shipDate.when('reopenConfirmed', { is: true, then: dateOnly.invalid('').required() }),
  note: manualFields.note.when('reopenConfirmed', { is: true, then: Joi.invalid('', null).required() }),
}).fork(['carrier', 'vendorShipMethod', 'trackingNumber'], field => field.required()).required();

const previewManualTrackingSchema = Joi.object({
  replaceExisting: Joi.boolean().strict(),
  shopId: objectId.lowercase(),
  rows: Joi.array().min(1).max(100).items(Joi.object({
    ...manualFields,
    shipmentId: objectId.lowercase(),
    externalOrderId: Joi.string().trim().max(160).allow(''),
    vendorExternalOrderId: Joi.string().trim().max(160).allow(''),
  }).fork(['carrier', 'vendorShipMethod', 'trackingNumber'], field => field.allow(''))).required(),
}).required();

const updateTrackingSchema = Joi.object({
  carrier: Joi.string().trim().min(1).max(80).required(),
  trackingNumber: Joi.string().trim().min(1).max(160).required(),
  trackingUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  shippedAt: Joi.date().iso(),
  note: Joi.string().trim().max(1000).allow(null, ''),
});

const marketplaceConfirmationSchema = Joi.object({
  status: Joi.string().valid('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED').required(),
  expectedStatus: Joi.string().valid('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED').required(),
}).required();

const updateStatusSchema = Joi.object({
  status: Joi.string().trim().uppercase().valid(
    shipmentStatuses.DELIVERED,
    shipmentStatuses.EXCEPTION,
    shipmentStatuses.RETURNED,
    shipmentStatuses.CANCELLED,
  ).required(),
  note: Joi.string().trim().max(1000).allow(null, ''),
});

const listWebhookLogsQuerySchema = Joi.object({
  provider: Joi.string().trim().uppercase().max(80),
  outcome: Joi.string().trim().uppercase().valid('SUCCESS', 'ERROR', 'SKIPPED'),
  vendorSubmissionId: objectId,
  orderItemId: objectId,
  dateFrom: dateOnly,
  dateTo: dateOnly,
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const vendorTrackingRecheckSchema = Joi.object({
  provider: Joi.string().trim().uppercase().valid(...SUPPORTED_TRACKING_PROVIDERS),
  externalOrderId: Joi.string().trim().min(1).max(120),
  dateFrom: dateOnly,
  dateTo: dateOnly,
  vendorSubmissionId: objectId.required(),
});

const vendorTrackingBatchRecheckSchema = Joi.object({
  provider: Joi.string().trim().uppercase().valid(...SUPPORTED_TRACKING_PROVIDERS),
  shopId: objectId,
  limit: Joi.number().integer().min(1),
  perVendor: Joi.boolean(),
});

const recheckSelectedShipmentsSchema = Joi.object({
  pendingProvider: Joi.string().trim().uppercase().valid(...SUPPORTED_TRACKING_PROVIDERS),
  shipmentIds: Joi.array().items(objectId.lowercase()).min(1).max(100).unique().required(),
}).required();

const recheckShipmentSchema = Joi.object({
  refundReview: Joi.object({
    adjustment: Joi.object({
      revision: Joi.string().isoDate().required(),
      refundAmount: Joi.number().strict().integer().min(0).max(Number.MAX_SAFE_INTEGER).required(),
      confirmed: Joi.boolean().strict().required(),
      reason: Joi.string().trim().max(1000).required(),
    }),
  }),
});

const trackingSyncConfigSchema = Joi.object({
  enabled: Joi.boolean().required(),
  intervalMinutes: Joi.number().integer().valid(5, 15, 30, 60).required(),
  batchSize: Joi.number().integer().valid(10, 25, 50, 100).required(),
});

module.exports = {
  manualTrackingSchema,
  previewManualTrackingSchema,
  exportShipmentsQuerySchema,
  listWebhookLogsQuerySchema,
  listShipmentsQuerySchema,
  recheckSelectedShipmentsSchema,
  recheckShipmentSchema,
  summaryQuerySchema,
  trackingSyncConfigSchema,
  marketplaceConfirmationSchema,
  updateStatusSchema,
  updateTrackingSchema,
  vendorTrackingBatchRecheckSchema,
  vendorTrackingRecheckSchema,
  validate,
};
