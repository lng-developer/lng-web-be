const Joi = require('joi');
const { ALLOWED_REPORT_TIMEZONES } = require('../../../shared/utils/reportTimeZone');
const {
  financeCostStatuses,
  financeSnapshotStatuses,
} = require('../constants/finance.constants');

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

const listSnapshotsQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  currency: Joi.string().trim().uppercase().length(3),
  groupBy: Joi.string().valid('ORDER', 'ITEM'),
  orderId: objectId,
  externalOrderId: Joi.string().trim().max(255),
  orderItemId: objectId,
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  snapshotStatus: Joi.string().trim().uppercase().valid(...Object.values(financeSnapshotStatuses)),
  costStatus: Joi.string().trim().uppercase().valid(...Object.values(financeCostStatuses)),
  financialStatus: Joi.string().trim().uppercase().valid('ACTIVE', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'),
  sellerEmployeeCode: Joi.string().trim().uppercase().max(80),
  teamId: objectId,
  departmentId: objectId,
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
  dateBasis: Joi.string().trim().uppercase().valid('ORDERED_AT', 'CALCULATED_AT'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const exportSnapshotsQuerySchema = listSnapshotsQuerySchema.keys({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(5000).default(5000),
});

const orderIdParamsSchema = Joi.object({
  orderId: objectId.required(),
});

const bulkRecalculateOrdersSchema = Joi.object({
  orderIds: Joi.array().items(objectId).min(1).max(200).required(),
});

const financeImportContextSchema = Joi.object({
  shopId: objectId.required(),
  salesChannelCode: Joi.string().trim().uppercase().required(),
  marketplaceCode: Joi.string().trim().uppercase().required(),
  sourceRef: Joi.string().trim().max(255).default('finance-import'),
  dryRun: Joi.boolean().default(true),
  reconcileMissingToZero: Joi.boolean().optional(),
  reportDate: Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const importBatchParamsSchema = Joi.object({
  batchId: objectId.required(),
});

const completedSettlementImportQuerySchema = Joi.object({ shopId: objectId });

const completedSettlementImportParamsSchema = Joi.object({
  referenceId: Joi.string().trim().pattern(/^\d+$/).max(80).required(),
});

const listImportBatchesQuerySchema = Joi.object({
  timeZone: Joi.string().valid(...ALLOWED_REPORT_TIMEZONES),
  sourceType: Joi.string().trim().uppercase().valid('ADS', 'SETTLEMENTS', 'TRANSACTIONS'),
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  status: Joi.string().trim().uppercase().valid('QUEUED', 'PROCESSING', 'COMPLETED', 'PARTIAL_FAILED', 'FAILED'),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const importedDataParamsSchema = Joi.object({
  sourceType: Joi.string().trim().lowercase().valid('ads', 'settlements', 'transactions').required(),
});

const adsShopMappingSchema = Joi.object({
  advertiserAccountId: Joi.string().trim().max(255).required(),
  matchType: Joi.string().valid('CAMPAIGN', 'PORTFOLIO').required(),
  externalId: Joi.string().trim().max(255).required(),
  shopId: objectId.required(),
  salesChannelCode: Joi.string().trim().uppercase().default('AMAZON'),
  marketplaceCode: Joi.string().trim().uppercase().default('US'),
  active: Joi.boolean().default(true),
});

const listAdsShopMappingsQuerySchema = Joi.object({
  advertiserAccountId: Joi.string().trim().max(255),
  shopId: objectId,
  matchType: Joi.string().valid('CAMPAIGN', 'PORTFOLIO'),
  active: Joi.boolean(),
});


const listAdsUnassignedRowsQuerySchema = Joi.object({
  status: Joi.string().valid('PENDING', 'RESOLVED').default('PENDING'),
  advertiserAccountId: Joi.string().trim().max(255),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const listImportedDataQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  timeZone: Joi.string().valid(...ALLOWED_REPORT_TIMEZONES),
  importBatchId: objectId,
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  linkState: Joi.string().valid('ALL', 'UNLINKED'),
  transactionType: Joi.string().trim().max(120),
  transactionStatus: Joi.string().trim().max(120),
  externalOrderId: Joi.string().trim().max(120),
  linkStatus: Joi.string().trim().uppercase().valid('LINKED', 'UNLINKED'),
  groupBy: Joi.string().trim().uppercase().valid('ORDER', 'LINE'),
  settlementId: Joi.string().trim().max(255),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const cents = Joi.number().integer().strict().required();
const openStatementSchema = Joi.object({
  startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  observedAt: Joi.date().iso().required(),
  currency: Joi.string().valid('USD').required(),
  beginningBalance: cents, sales: cents, refunds: cents, expenses: cents, others: cents, payout: cents,
}).custom((value, helpers) => {
  const start = new Date(value.startDate);
  const total = value.beginningBalance + value.sales + value.refunds + value.expenses + value.others;
  if (!Number.isFinite(+start) || start.toISOString().slice(0, 10) !== value.startDate
    || start > value.observedAt || +value.observedAt > Date.now() + 300000
    || !Number.isSafeInteger(total) || total !== value.payout) return helpers.error('any.invalid');
  return value;
});

const listSettlementsQuerySchema = Joi.object({
  includeOpen: Joi.boolean(),
  timeZone: Joi.string().valid(...ALLOWED_REPORT_TIMEZONES),
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  settlementId: Joi.string().trim().max(255),
  reconciliationStatus: Joi.string().valid('OPEN', 'RECONCILED', 'NEEDS_REVIEW'),
  hasVariance: Joi.boolean(),
  hasUnlinkedRows: Joi.boolean(),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
  dateBasis: Joi.string().trim().uppercase().valid('PERIOD_END', 'DEPOSIT'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});

const settlementParamsSchema = Joi.object({
  settlementId: objectId.required(),
});

const settlementOrderReconciliationQuerySchema = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  status: Joi.string().valid('MATCHED', 'NEEDS_REVIEW', 'WAITING_TRANSACTION'),
});

const reconcileSettlementSchema = Joi.object({
  status: Joi.string().valid('RECONCILED', 'NEEDS_REVIEW').required(),
  note: Joi.string().trim().min(3).max(1000).when('status', { is: 'NEEDS_REVIEW', then: Joi.required(), otherwise: Joi.optional() }),
});
const refundParamsSchema = Joi.object({ refundId: objectId.required() });
const refundOrderItemParamsSchema = Joi.object({ orderItemId: objectId.required() });
const allocateRefundSchema = Joi.object({ allocations: Joi.array().min(1).max(50).items(Joi.object({ orderItemId: objectId.required(), amount: Joi.number().integer().min(1).required() })).required() });
const listRefundsQuerySchema = Joi.object({ shopId: objectId });

module.exports = {
  financeImportContextSchema,
  adsShopMappingSchema,
  completedSettlementImportParamsSchema,
  completedSettlementImportQuerySchema,
  importBatchParamsSchema,
  importedDataParamsSchema,
  listImportBatchesQuerySchema,
  listAdsShopMappingsQuerySchema,
  listAdsUnassignedRowsQuerySchema,
  listImportedDataQuerySchema,
  listSettlementsQuerySchema,
  openStatementSchema,
  settlementParamsSchema,
  settlementOrderReconciliationQuerySchema,
  reconcileSettlementSchema,
  refundParamsSchema,
  refundOrderItemParamsSchema,
  allocateRefundSchema,
  listRefundsQuerySchema,
  exportSnapshotsQuerySchema,
  listSnapshotsQuerySchema,
  orderIdParamsSchema,
  bulkRecalculateOrdersSchema,
  validate,
};
