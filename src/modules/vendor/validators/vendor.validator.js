const Joi = require('joi');
const {
  recordStatuses,
  vendorFulfillmentTypes,
  vendorIntegrationAuthTypes,
  vendorIntegrationStatuses,
  vendorIntegrationModes,
  nativeVendorProviderKeys,
  vendorProviderKeys,
} = require('../constants/vendor.constants');
const { printMethodValues } = require('../../../shared/constants/printMethods');

const objectId = Joi.string().hex().length(24);
const metadata = Joi.object().unknown(true);
const nonNegativeNumber = Joi.number().min(0);
const printMethod = Joi.string().trim().uppercase().valid(...printMethodValues).allow(null);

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

const listVendorsQuerySchema = Joi.object({
  id: objectId,
  code: Joi.string().trim().uppercase().max(80),
  providerKey: Joi.string().trim().uppercase().valid(...Object.values(vendorProviderKeys)),
  fulfillmentType: Joi.string().trim().uppercase().valid(...Object.values(vendorFulfillmentTypes)),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  q: Joi.string().trim().max(160),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const createVendorSchema = Joi.object({
  code: Joi.string().trim().uppercase().min(1).max(80).required(),
  name: Joi.string().trim().min(1).max(160).required(),
  providerKey: Joi.string().trim().uppercase().valid(...Object.values(vendorProviderKeys)).allow(null),
  fulfillmentType: Joi.string().trim().uppercase().valid(...Object.values(vendorFulfillmentTypes)).required(),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
});

const updateVendorSchema = Joi.object({
  name: Joi.string().trim().min(1).max(160),
  providerKey: Joi.string().trim().uppercase().valid(...Object.values(vendorProviderKeys)).allow(null),
  fulfillmentType: Joi.string().trim().uppercase().valid(...Object.values(vendorFulfillmentTypes)),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
}).min(1);

const updateVendorIntegrationConfigSchema = Joi.object({
  mode: Joi.string().trim().uppercase().valid(...Object.values(vendorIntegrationModes)),
  adapterKey: Joi.when('mode', {
    is: vendorIntegrationModes.NATIVE,
    then: Joi.string().trim().uppercase().valid(...nativeVendorProviderKeys).required(),
    otherwise: Joi.string().trim().uppercase().valid(...nativeVendorProviderKeys).allow(null, ''),
  }),
  providerKey: Joi.string().trim().uppercase().valid(...Object.values(vendorProviderKeys)).allow(null),
  baseUrl: Joi.when('mode', {
    is: vendorIntegrationModes.MANUAL,
    then: Joi.string().trim().uri({ scheme: ['http', 'https'] }).max(1000).allow(null, ''),
    otherwise: Joi.string().trim().uri({ scheme: ['http', 'https'] }).max(1000).required(),
  }),
  orderEndpointUrl: Joi.string().trim().uri({ scheme: ['https'] }).max(1000).allow(null, ''),
  trackingEndpointUrl: Joi.string().trim().uri({ scheme: ['https'] }).max(1000).allow(null, ''),
  pushOrderEndpointUrl: Joi.string().trim().uri({ scheme: ['https'] }).max(1000).allow(null, ''),
  authType: Joi.when('mode', {
    is: vendorIntegrationModes.MANUAL,
    then: Joi.string().trim().uppercase().valid(...Object.values(vendorIntegrationAuthTypes)).allow(null, ''),
    otherwise: Joi.string().trim().uppercase().valid(...Object.values(vendorIntegrationAuthTypes)).required(),
  }),
  accessToken: Joi.string().trim().max(8000).allow(null, ''),
  refreshToken: Joi.string().trim().max(8000).allow(null, ''),
  username: Joi.string().trim().max(320).allow(null, ''),
  password: Joi.string().trim().max(8000).allow(null, ''),
  apiKey: Joi.string().trim().max(8000).allow(null, ''),
  apiSecret: Joi.string().trim().max(8000).allow(null, ''),
  expiresAt: Joi.date().iso().allow(null, ''),
  status: Joi.string().trim().uppercase().valid(...Object.values(vendorIntegrationStatuses)),
  metadata,
});

const refreshVendorIntegrationCredentialSchema = Joi.object({
  providerKey: Joi.string().trim().uppercase().valid(...Object.values(vendorProviderKeys)).required(),
});

const importBeefulCatalogSchema = Joi.object({
  styles: Joi.array().items(Joi.string().trim().uppercase().pattern(/^[A-Z0-9_.-]{1,60}$/)).unique().min(1).max(100).required(),
});

const vendorCatalogQuerySchema = Joi.object({
  q: Joi.string().trim().max(160).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(250),
});

const merchizeCatalogQuerySchema = Joi.object({
  q: Joi.string().trim().max(160).allow(''),
  search: Joi.string().trim().max(160).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const importMerchizeCatalogProductsSchema = Joi.object({
  tierName: Joi.string().trim().max(50).default('tier1'),
  products: Joi.array().items(Joi.object({
    _id: Joi.string().trim().allow(null, ''),
    sku: Joi.string().trim().required(),
    title: Joi.string().trim().required(),
    printing_methods: Joi.array().items(Joi.string().trim()).allow(null),
    fulfillment_location: Joi.object().unknown(true).allow(null),
    mockup_and_templates_link: Joi.string().trim().allow(null, ''),
    variants: Joi.array().items(Joi.object().unknown(true)).default([]),
  })).min(1).max(100).required(),
});

const mangoteeCatalogQuerySchema = Joi.object({
  q: Joi.string().trim().max(160).allow(''),
  search: Joi.string().trim().max(160).allow(''),
  name: Joi.string().trim().max(160).allow(''),
  catalog_id: Joi.string().trim().max(100).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const syncVendorProductSchema = Joi.object({
  usePaidSecondSide: Joi.boolean().strict(),
  usePaidSleeveArea: Joi.boolean().strict(),
});

const importTwinklprintCatalogProductsSchema = Joi.object({
  products: Joi.array().items(Joi.object({
    id: Joi.string().trim().max(100).invalid('.', '..').required(),
    name: Joi.string().trim().max(255).required(),
  })).unique('id').min(1).max(100).required(),
});

const importMangoteeCatalogProductsSchema = Joi.object({
  products: Joi.array().items(Joi.object({
    id: Joi.string().trim().required(),
    sku: Joi.string().trim().allow(null, ''),
    name: Joi.string().trim().allow(null, ''),
    title: Joi.string().trim().allow(null, ''),
    catalog_name: Joi.string().trim().allow(null, ''),
    base_price: Joi.alternatives().try(Joi.string(), Joi.number()).allow(null, ''),
    currency: Joi.string().trim().allow(null, ''),
    is_active: Joi.boolean().allow(null),
    images: Joi.array().items(Joi.string()).allow(null),
    variants: Joi.array().items(Joi.object().unknown(true)).default([]),
    variations: Joi.array().items(Joi.object().unknown(true)).default([]),
  }).unknown(true)).min(1).max(100).required(),
});

const printwayCatalogQuerySchema = Joi.object({
  q: Joi.string().trim().max(160).allow(''),
  search: Joi.string().trim().max(160).allow(''),
  code: Joi.string().trim().max(100).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const importPrintwayCatalogProductsSchema = Joi.object({
  tierName: Joi.string().trim().max(50).default('tier'),
  preferredLocation: Joi.string().trim().max(50).default('US'),
  fetchShipping: Joi.boolean().default(true),
  products: Joi.array().items(Joi.object({
    _id: Joi.string().trim().allow(null, ''),
    code: Joi.string().trim().required(),
    product_name: Joi.string().trim().required(),
    mockup_url: Joi.string().trim().allow(null, ''),
    template_mockup_url: Joi.string().trim().allow(null, ''),
    categories: Joi.array().items(Joi.object().unknown(true)).allow(null),
    collections: Joi.array().items(Joi.object().unknown(true)).allow(null),
    variants: Joi.array().items(Joi.object().unknown(true)).default([]),
  }).unknown(true)).min(1).max(100).required(),
});

const lenfulTrackingQuerySchema = Joi.object({
  externalOrderId: Joi.string().trim().min(1).max(200).required(),
});

const vendorOrderQuerySchema = Joi.object({
  orderNumber: Joi.string().trim().min(1).max(200).required(),
});

const listVendorProductsQuerySchema = Joi.object({
  vendorId: objectId,
  productTypeGroupId: objectId,
  missingProductTypeGroup: Joi.boolean(),
  code: Joi.string().trim().uppercase().max(80),
  externalProductId: Joi.string().trim().max(120),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  q: Joi.string().trim().max(160),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const listVendorProductOptionsQuerySchema = Joi.object({
  q: Joi.string().trim().max(160),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const listVendorMigrationReviewsQuerySchema = Joi.object({
  vendorId: objectId,
  q: Joi.string().trim().max(160),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(500),
});

const assignVendorMigrationProductTypeGroupSchema = Joi.object({
  productIds: Joi.array().items(objectId).min(1).max(500).unique().required(),
  productTypeGroupId: objectId.required(),
});

const importVendorProductCsvSchema = Joi.object({
  vendorId: objectId,
  rows: Joi.array().items(Joi.object().min(1).max(64).unknown(true)).min(1).max(20000).required(),
  dryRun: Joi.boolean().strict().default(true),
});

const createVendorProductSchema = Joi.object({
  vendorId: objectId.required(),
  productTypeGroupId: objectId.allow(null),
  code: Joi.string().trim().uppercase().min(1).max(80).required(),
  name: Joi.string().trim().min(1).max(200).required(),
  externalProductId: Joi.string().trim().max(120).allow(null, ''),
  mangoteeProductionLineId: Joi.string().trim().max(120).allow(null, ''),
  imageUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  productUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  designTemplateUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  minProductionDays: Joi.number().integer().min(0).allow(null),
  maxProductionDays: Joi.number().integer().min(0).allow(null),
  baseCostAmount: Joi.number().integer().min(0),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  currency: Joi.string().trim().uppercase().length(3),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
});

const updateVendorProductSchema = Joi.object({
  productTypeGroupId: objectId,
  name: Joi.string().trim().min(1).max(200),
  externalProductId: Joi.string().trim().max(120).allow(null, ''),
  mangoteeProductionLineId: Joi.string().trim().max(120).allow(null, ''),
  imageUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  productUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  designTemplateUrl: Joi.string().trim().uri().max(1000).allow(null, ''),
  minProductionDays: Joi.number().integer().min(0).allow(null),
  maxProductionDays: Joi.number().integer().min(0).allow(null),
  baseCostAmount: Joi.number().integer().min(0),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  currency: Joi.string().trim().uppercase().length(3),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
}).min(1);

const cloneVendorCostCenterSchema = Joi.object({
  code: Joi.string().trim().uppercase().min(1).max(80),
  name: Joi.string().trim().min(1).max(200),
});

const cloneVendorProductSchema = cloneVendorCostCenterSchema.keys({ vendorId: objectId.required() });

const shippingCostSchema = Joi.object({
  economyAmount: Joi.number().integer().min(0),
  additionalAmount: Joi.number().integer().min(0),
});

const additionalCostsSchema = Joi.object({
  embroideryAmount: Joi.number().integer().min(0),
  twoSidedPrintAmount: Joi.number().integer().min(0),
  twoPositionPrintAmount: Joi.number().integer().min(0),
});

const costRateUpdateSchema = Joi.object({
  effectiveFrom: Joi.date().iso().required(),
  baseCostAmount: Joi.number().integer().min(0),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  currency: Joi.string().trim().uppercase().length(3),
  domesticShipping: shippingCostSchema.min(1),
  internationalShipping: shippingCostSchema.min(1),
  priorityShipping: shippingCostSchema.min(1),
  importTaxAmount: Joi.number().integer().min(0),
  additionalCosts: additionalCostsSchema.min(1),
}).or(
  'baseCostAmount',
  'unitSurchargeAmount',
  'currency',
  'domesticShipping',
  'internationalShipping',
  'priorityShipping',
  'importTaxAmount',
  'additionalCosts',
);

const listVendorCostCentersQuerySchema = Joi.object({
  freshStock: Joi.boolean(),
  code: Joi.string().trim().uppercase().max(80),
  sku: Joi.string().trim().uppercase().max(120),
  standardSize: Joi.string().trim().max(80),
  standardColor: Joi.string().trim().max(80),
  status: Joi.string().valid(...Object.values(recordStatuses)),
  q: Joi.string().trim().max(160),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const createVendorCostCenterSchema = Joi.object({
  code: Joi.string().trim().uppercase().min(1).max(80).required(),
  name: Joi.string().trim().min(1).max(200).required(),
  sku: Joi.string().trim().uppercase().max(120).allow(null, ''),
  lngCode: Joi.string().trim().uppercase().max(120).allow(null, ''),
  vendorSize: Joi.string().trim().max(80).allow(null, ''),
  vendorColor: Joi.string().trim().max(80).allow(null, ''),
  standardSize: Joi.string().trim().max(80).allow(null, ''),
  standardColor: Joi.string().trim().max(80).allow(null, ''),
  printMethod,
  attributes: Joi.object().unknown(true),
  weight: nonNegativeNumber.allow(null),
  weightUnit: Joi.string().trim().uppercase().max(20).allow(null, ''),
  width: nonNegativeNumber.allow(null),
  length: nonNegativeNumber.allow(null),
  height: nonNegativeNumber.allow(null),
  dimensionUnit: Joi.string().trim().uppercase().max(20).allow(null, ''),
  baseCostAmount: Joi.number().integer().min(0),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  currency: Joi.string().trim().uppercase().length(3),
  domesticShipping: shippingCostSchema,
  internationalShipping: shippingCostSchema,
  priorityShipping: shippingCostSchema,
  importTaxAmount: Joi.number().integer().min(0),
  additionalCosts: additionalCostsSchema,
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
});

const updateVendorCostCenterSchema = Joi.object({
  name: Joi.string().trim().min(1).max(200),
  sku: Joi.string().trim().uppercase().max(120).allow(null, ''),
  lngCode: Joi.string().trim().uppercase().max(120).allow(null, ''),
  vendorSize: Joi.string().trim().max(80).allow(null, ''),
  vendorColor: Joi.string().trim().max(80).allow(null, ''),
  standardSize: Joi.string().trim().max(80).allow(null, ''),
  standardColor: Joi.string().trim().max(80).allow(null, ''),
  printMethod,
  attributes: Joi.object().unknown(true),
  weight: nonNegativeNumber.allow(null),
  weightUnit: Joi.string().trim().uppercase().max(20).allow(null, ''),
  width: nonNegativeNumber.allow(null),
  length: nonNegativeNumber.allow(null),
  height: nonNegativeNumber.allow(null),
  dimensionUnit: Joi.string().trim().uppercase().max(20).allow(null, ''),
  baseCostAmount: Joi.number().integer().min(0),
  unitSurchargeAmount: Joi.number().integer().min(0).allow(null),
  currency: Joi.string().trim().uppercase().length(3),
  domesticShipping: shippingCostSchema,
  internationalShipping: shippingCostSchema,
  priorityShipping: shippingCostSchema,
  importTaxAmount: Joi.number().integer().min(0),
  additionalCosts: additionalCostsSchema,
  costRate: costRateUpdateSchema,
  status: Joi.string().valid(...Object.values(recordStatuses)),
  metadata,
}).min(1);

module.exports = {
  validate,
  listVendorsQuerySchema,
  createVendorSchema,
  updateVendorSchema,
  updateVendorIntegrationConfigSchema,
  refreshVendorIntegrationCredentialSchema,
  importBeefulCatalogSchema,
  vendorCatalogQuerySchema,
  merchizeCatalogQuerySchema,
  importMerchizeCatalogProductsSchema,
  mangoteeCatalogQuerySchema,
  syncVendorProductSchema,
  importTwinklprintCatalogProductsSchema,
  importMangoteeCatalogProductsSchema,
  printwayCatalogQuerySchema,
  importPrintwayCatalogProductsSchema,
  lenfulTrackingQuerySchema,
  vendorOrderQuerySchema,
  listVendorProductsQuerySchema,
  listVendorMigrationReviewsQuerySchema,
  assignVendorMigrationProductTypeGroupSchema,
  importVendorProductCsvSchema,
  createVendorProductSchema,
  updateVendorProductSchema,
  cloneVendorProductSchema,
  cloneVendorCostCenterSchema,
  listVendorProductOptionsQuerySchema,
  listVendorCostCentersQuerySchema,
  createVendorCostCenterSchema,
  updateVendorCostCenterSchema,
};
