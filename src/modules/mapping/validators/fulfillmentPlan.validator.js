const Joi = require('joi');

const objectId = Joi.string().hex().length(24);
const optionalObjectId = objectId.allow(null);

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

const selectFulfillmentPlanSchema = Joi.object({
  vendorProductId: objectId.lowercase().required(),
  vendorCostCenterId: objectId.lowercase().required(),
});

const searchVendorCandidatesSchema = Joi.object({
  q: Joi.string().trim().max(120).allow('', null),
  vendorId: optionalObjectId,
  vendorProductId: optionalObjectId,
  productTypeGroupId: optionalObjectId,
  size: Joi.string().trim().max(80).allow('', null),
  color: Joi.string().trim().max(80).allow('', null),
  sku: Joi.string().trim().max(120).allow('', null),
  lngCode: Joi.string().trim().max(120).allow('', null),
  manualBrowse: Joi.boolean().default(false),
  includeDifferentProductType: Joi.boolean().default(false),
  includeTotal: Joi.boolean().default(true),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const manualVendorSearchSchema = Joi.object({
  q: Joi.string().trim().max(120).allow(''),
  limit: Joi.number().integer().min(1).max(50).default(20),
});

const manualProductSearchSchema = manualVendorSearchSchema.keys({
  page: Joi.number().integer().min(1).default(1),
});

const manualVendorProductsSchema = Joi.object({
  productTypeGroupId: optionalObjectId,
});

const manualVendorProductOptionsSchema = Joi.object({
  scope: Joi.string().valid('dimensions', 'selection'),
  size: Joi.string().trim().max(80),
  color: Joi.string().trim().max(80),
  countryCode: Joi.string().trim().length(2).pattern(/^[a-z]{2}$/i),
  shippingService: Joi.string().trim().max(160),
  orderedAt: Joi.string().isoDate(),
});

const unmatchedOrderItemsQuerySchema = Joi.object({
  q: Joi.string().trim().max(120),
  blocker: Joi.string().trim().max(80),
  stage: Joi.string().valid(
    'SKU_CLEANUP',
    'PRODUCT_MAPPING',
    'INPUT_SEMANTICS',
    'VALUE_ALIASES',
    'VENDOR_ROUTING',
  ),
  age: Joi.string().valid('TODAY', 'OVER_24_HOURS', 'OVER_3_DAYS'),
  shopId: objectId,
  salesChannelCode: Joi.string().trim().max(40),
  marketplaceCode: Joi.string().trim().max(40),
  dateFrom: Joi.date(),
  dateTo: Joi.date(),
  includePreview: Joi.boolean().default(false),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const recheckUnmatchedSchema = Joi.object({
  shopId: objectId,
  salesChannelCode: Joi.string().trim().max(40),
  marketplaceCode: Joi.string().trim().max(40),
  status: Joi.string().trim().max(40),
  dateFrom: Joi.date(),
  dateTo: Joi.date(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(10),
});

const summaryQuerySchema = Joi.object({
  shopId: objectId,
  salesChannelCode: Joi.string().trim().max(40),
  marketplaceCode: Joi.string().trim().max(40),
  dateFrom: Joi.date(),
  dateTo: Joi.date(),
  limit: Joi.number().integer().min(1).max(100).default(50),
});

module.exports = {
  manualProductSearchSchema,
  objectId,
  optionalObjectId,
  recheckUnmatchedSchema,
  manualVendorProductOptionsSchema,
  manualVendorProductsSchema,
  manualVendorSearchSchema,
  searchVendorCandidatesSchema,
  selectFulfillmentPlanSchema,
  summaryQuerySchema,
  unmatchedOrderItemsQuerySchema,
  validate,
};
