const mongoose = require('mongoose');
const { orderCaseStatuses, orderCaseSeverities } = require('../constants/orderStatuses');

const orderCaseSchema = new mongoose.Schema({
  source: { type: String, enum: ['SYSTEM','MANUAL','LEGACY'], default: 'LEGACY', immutable: true },
  reasonCode: { type: String, enum: Object.keys(require('../constants/autoCaseRules')), immutable: true },
  blocking: { type: Boolean, default: true },
  scopeType: { type: String, enum: ['ORDER','ITEM','SUBMISSION','SHIPMENT'], immutable: true },
  scopeId: { type: mongoose.Schema.Types.ObjectId, immutable: true },
  vendorSubmissionId: mongoose.Schema.Types.ObjectId,
  shipmentId: mongoose.Schema.Types.ObjectId,
  vendorId: mongoose.Schema.Types.ObjectId,
  deduplicationKey: { type: String, immutable: true },
  firstDetectedAt: Date, lastDetectedAt: Date, evidenceAt: Date, recoveredAt: Date,
  incidentId: String, eventId: String, errorCode: String, runId: String,
  resolvedSource: { type: String, enum: ['SYSTEM','MANUAL'] },
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    required: true,
    index: true,
  },
  orderItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'OrderItem',
    default: null,
    index: true,
  },
  shopId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Shop',
    required: true,
    index: true,
  },
  caseType: {
    type: String,
    trim: true,
    uppercase: true,
    default: 'OTHER',
    index: true,
  },
  status: {
    type: String,
    enum: Object.values(orderCaseStatuses),
    default: orderCaseStatuses.OPEN,
    index: true,
  },
  severity: {
    type: String,
    enum: Object.values(orderCaseSeverities),
    default: orderCaseSeverities.MEDIUM,
    index: true,
  },
  title: {
    type: String,
    required: true,
    trim: true,
  },
  description: {
    type: String,
    trim: true,
    default: null,
  },
  resolutionNote: {
    type: String,
    trim: true,
    default: null,
  },
  cancelReason: {
    type: String,
    trim: true,
    default: null,
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  resolvedAt: { type: Date, default: null },
  cancelledBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  cancelledAt: { type: Date, default: null },
  comments: [{
    body: {
      type: String,
      required: true,
      trim: true,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

orderCaseSchema.index({ shopId: 1, status: 1, createdAt: -1 });
orderCaseSchema.index({ orderId: 1, status: 1 });
orderCaseSchema.index({ orderId: 1, status: 1, createdAt: -1, _id: -1 });

orderCaseSchema.index({ deduplicationKey: 1 }, {
  name: 'unique_open_system_case', unique: true,
  partialFilterExpression: { status: 'OPEN', source: 'SYSTEM', deduplicationKey: { $type: 'string' } },
});
orderCaseSchema.index({ deduplicationKey: 1, evidenceAt: -1 }, { sparse: true });
orderCaseSchema.index({ shopId: 1, status: 1, reasonCode: 1, firstDetectedAt: 1 });

module.exports = mongoose.model('OrderCase', orderCaseSchema);
