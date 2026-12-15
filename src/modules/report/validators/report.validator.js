const Joi = require('joi');
const { ALLOWED_REPORT_TIMEZONES } = require('../../../shared/utils/reportTimeZone');

const objectId = Joi.string().hex().length(24);
const reportTimeZone = Joi.string().trim().valid(...ALLOWED_REPORT_TIMEZONES);

function validate(schema, payload) {
  const result = schema.validate(payload, { abortEarly: false, stripUnknown: true, convert: true });

  if (!result.error) return { value: result.value };

  return {
    value: result.value,
    details: result.error.details.map((detail) => ({ message: detail.message, path: detail.path, type: detail.type })),
  };
}

const baseReportQuerySchema = Joi.object({
  currency: Joi.string().trim().uppercase().length(3),
  externalOrderId: Joi.string().trim().max(255),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  sellerEmployeeCode: Joi.string().trim().uppercase(),
  adStatus: Joi.string().trim().uppercase().valid('ENABLED', 'PAUSED', 'ARCHIVED'),
  sellerAttributionSource: Joi.string().trim().uppercase().valid('CAMPAIGN_NAME', 'PORTFOLIO_NAME', 'UNASSIGNED'),
  teamId: objectId,
  departmentId: objectId,
  timeZone: reportTimeZone,
});

const financeReportQuerySchema = baseReportQuerySchema.keys({
  dateBasis: Joi.string().trim().uppercase().valid('ORDERED_AT', 'CALCULATED_AT').default('ORDERED_AT'),
  financialStatus: Joi.string().trim().uppercase().valid('ACTIVE', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'),
});

const financeBySellerQuerySchema = financeReportQuerySchema.keys({
  includeSellerAvatars: Joi.boolean(),
  rankingCompareFrom: Joi.date().iso().less(Joi.ref('dateFrom')),
}).with('rankingCompareFrom', ['dateFrom', 'dateTo']);

const financeOrderProfitabilityQuerySchema = financeReportQuerySchema.keys({
  costCoverage: Joi.string().trim().uppercase().valid('MISSING', 'COMPLETE'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const vendorPerformanceQuerySchema = baseReportQuerySchema.keys({
  vendorId: objectId,
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(500),
});

module.exports = {
  productSalesQuerySchema: Joi.object({
    month: Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/),
    dateFrom: Joi.date().iso(),
    dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
    timeZone: reportTimeZone,
    includeVendorBreakdown: Joi.boolean(),
  }).xor('month', 'dateFrom').and('dateFrom', 'dateTo'),
  dashboardQuerySchema: Joi.object({
    dateFrom: Joi.date().iso(),
    dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
    timeZone: reportTimeZone.default('Asia/Ho_Chi_Minh'),
    salesChannelCode: Joi.string().trim().uppercase().max(100),
    previousDateFrom: Joi.date().iso().less(Joi.ref('dateFrom')),
    previousDateTo: Joi.date().iso().min(Joi.ref('previousDateFrom')).less(Joi.ref('dateFrom')),
    financeDateFrom: Joi.date().iso().max(Joi.ref('dateFrom')),
    month: Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/),
  }).and('dateFrom', 'dateTo').and('previousDateFrom', 'previousDateTo').custom((query, helpers) => {
    // Seller comparison uses one continuous range split at dateFrom.
    if (query.previousDateTo && +query.previousDateTo !== +query.dateFrom - 1) return helpers.error('any.invalid');
    if (query.previousDateFrom && query.financeDateFrom > query.previousDateFrom) return helpers.error('any.invalid');
    return query;
  }),
  baseReportQuerySchema,
  financeReportQuerySchema,
  financeBySellerQuerySchema,
  financeOrderProfitabilityQuerySchema,
  validate,
  vendorPerformanceQuerySchema,
};
