const mongoose = require('mongoose');
const {
  financeCostStatuses,
  financeCostBases,
  financeFeeConfidences,
  financeProfitStatuses,
  financeSnapshotStatuses,
  marketplaceFeeSources,
} = require('../constants/finance.constants');

const integerValidator = {
  validator: (value) => value === null || value === undefined || Number.isInteger(value),
  message: '{PATH} must be an integer',
};

const moneyField = {
  type: Number,
  default: 0,
  validate: integerValidator,
};

const nullableMoneyField = {
  type: Number,
  default: null,
  validate: integerValidator,
};

const costLineSchema = new mongoose.Schema({
  currency: { type: String, default: null },
  code: { type: String, required: true, trim: true, uppercase: true },
  label: { type: String, trim: true, default: null },
  amount: { type: Number, required: true, validate: integerValidator },
}, { _id: false });

const calculationHistorySchema = new mongoose.Schema({
  calculationVersion: { type: Number, default: 1 },
  calculatedAt: { type: Date, required: true },
  snapshotStatus: { type: String, enum: Object.values(financeSnapshotStatuses), required: true },
  costStatus: { type: String, enum: Object.values(financeCostStatuses), required: true },
  missingCostReason: { type: String, trim: true, uppercase: true, default: null },
}, { _id: false });

const financeSnapshotSchema = new mongoose.Schema({
  estimatedCostCurrency: { type: String, default: null },
  orderId: { type: mongoose.Schema.Types.ObjectId, required: true },
  orderItemId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  orderedAt: { type: Date, default: null, index: true },
  shopId: { type: mongoose.Schema.Types.ObjectId, required: true },
  salesChannelCode: { type: String, required: true, trim: true, uppercase: true, index: true },
  marketplaceCode: { type: String, required: true, trim: true, uppercase: true, index: true },
  fulfillmentPlanId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  vendorProductId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  vendorCostCenterId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  costRateVersion: { type: Number, default: null },
  costRateEffectiveFrom: { type: Date, default: null },
  shipmentId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  sellerEmployeeCode: { type: String, trim: true, uppercase: true, default: null },
  sellerAccountId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  sellerName: { type: String, trim: true, default: null },
  teamId: { type: mongoose.Schema.Types.ObjectId, default: null },
  teamName: { type: String, trim: true, default: null },
  teamCode: { type: String, trim: true, uppercase: true, default: null },
  departmentId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  departmentName: { type: String, trim: true, default: null },
  departmentCode: { type: String, trim: true, uppercase: true, default: null },
  itemPriceAmount: moneyField,
  taxAmount: moneyField,
  shippingAmount: moneyField,
  giftWrapAmount: moneyField,
  discountAmount: moneyField,
  feeAmount: moneyField,
  feeSource: { type: String, enum: Object.values(marketplaceFeeSources), default: null },
  feeConfidence: { type: String, enum: Object.values(financeFeeConfidences), default: financeFeeConfidences.ESTIMATED },
  refundAmount: moneyField,
  customerPaidAmount: moneyField,
  netRevenueAmount: moneyField,
  orderItemStatus: { type: String, trim: true, uppercase: true, default: null, index: true },
  financialStatus: {
    type: String,
    enum: ['ACTIVE', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
    default: 'ACTIVE',
    index: true,
  },
  currency: { type: String, trim: true, uppercase: true, minlength: 3, maxlength: 3, default: 'USD' },
  baseCostAmount: nullableMoneyField,
  totalCostAmount: nullableMoneyField,
  calculationVersion: { type: Number, default: 1 },
  estimatedFulfillmentCostAmount: nullableMoneyField,
  effectiveFulfillmentCostAmount: nullableMoneyField,
  costVarianceAmount: nullableMoneyField,
  recognizedNetRevenueAmount: nullableMoneyField,
  profitBeforeAdsAmount: nullableMoneyField,
  costSource: { type: String, enum: ['ACTUAL', 'ESTIMATED', 'MISSING'], default: null },
  costComponents: { type: [costLineSchema], default: [] },
  actualVendorBaseCostAmount: nullableMoneyField,
  actualVendorShippingAmount: nullableMoneyField,
  actualVendorTaxAmount: nullableMoneyField,
  retainedVendorCostAmount: { ...moneyField, min: 0 },
  actualVendorTotalAmount: nullableMoneyField,
  actualVendorCurrency: { type: String, trim: true, uppercase: true, default: null },
  actualVendorSource: { type: String, trim: true, uppercase: true, default: null },
  actualVendorCapturedAt: { type: Date, default: null },
  actualVendorAllocation: { type: mongoose.Schema.Types.Mixed, default: null },
  costLines: { type: [costLineSchema], default: [] },
  costStatus: {
    type: String,
    enum: Object.values(financeCostStatuses),
    required: true,
    default: financeCostStatuses.MISSING,
    index: true,
  },
  costBasis: { type: String, enum: Object.values(financeCostBases), default: financeCostBases.MISSING },
  missingCostReason: { type: String, trim: true, uppercase: true, default: null },
  calculationHistory: { type: [calculationHistorySchema], default: [] },
  _packedBson: { type: mongoose.Schema.Types.Mixed },
  grossProfitAmount: nullableMoneyField,
  grossMarginBps: nullableMoneyField,
  snapshotStatus: {
    type: String,
    enum: Object.values(financeSnapshotStatuses),
    required: true,
    default: financeSnapshotStatuses.MISSING_COST,
    index: true,
  },
  profitStatus: {
    type: String,
    enum: Object.values(financeProfitStatuses),
    required: true,
    default: financeProfitStatuses.INCOMPLETE_COST,
    index: true,
  },
  calculatedAt: { type: Date, required: true, default: Date.now, index: true },
}, { timestamps: true });

financeSnapshotSchema.index({ shopId: 1, calculatedAt: -1 });
financeSnapshotSchema.index({ shopId: 1, orderedAt: -1 });
financeSnapshotSchema.index({ orderId: 1, calculatedAt: -1 });
financeSnapshotSchema.index({ sellerEmployeeCode: 1, calculatedAt: -1 });
financeSnapshotSchema.index({ teamId: 1, calculatedAt: -1 });
financeSnapshotSchema.index({ calculatedAt: -1, _id: -1 });

module.exports = mongoose.model('FinanceSnapshot', financeSnapshotSchema);
