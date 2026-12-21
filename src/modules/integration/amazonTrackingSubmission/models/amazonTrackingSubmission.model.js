const mongoose = require('mongoose');
const { amazonTrackingSubmissionStatuses } = require('../constants/amazonTrackingSubmission.constants');

const trackingSubmissionRowSchema = new mongoose.Schema({
  shipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shipment', required: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
  externalOrderId: { type: String, required: true },
  externalItemId: { type: String, default: null },
  quantity: { type: Number, default: null },
  shipDate: { type: String, required: true },
  carrierCode: { type: String, required: true },
  carrier: { type: String, default: null },
  carrierName: { type: String, default: null },
  trackingNumber: { type: String, required: true },
  shipMethod: { type: String, required: true },
  trackingFallbackApplied: { type: Boolean, default: false },
  shipDateEstimated: { type: Boolean, default: false },
  operatorConfirmed: { type: Boolean, default: false },
}, { _id: false });

const amazonTrackingSubmissionSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  agentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ExtensionAgent',
    default: null,
    required() { return this.status !== amazonTrackingSubmissionStatuses.DRAFT; },
    index: true,
  },
  commandId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExtensionCommand', default: null, index: true },
  shipmentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Shipment' }],
  rows: [trackingSubmissionRowSchema],
  filename: { type: String, required: true },
  tsv: { type: String, required: true },
  rowCount: { type: Number, required: true },
  checksum: { type: String, required: true },
  explicitTrackingData: { type: Boolean, default: false },
  status: {
    type: String,
    enum: Object.values(amazonTrackingSubmissionStatuses),
    default: amazonTrackingSubmissionStatuses.PENDING,
    index: true,
  },
  amazonBatchId: { type: String, default: null },
  reportFile: { filename: String, sha256: String, size: Number },
  reportJob: { nextAttemptAt: Date },
  manualStatus: { type: String, enum: ['SUCCEEDED', 'FAILED', null], default: null },
  result: {
    importedCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    diagnostics: [{ type: String }],
    processingReport: { type: String, default: null },
    parseFailed: Boolean,
  },
  submittedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  errorMessage: { type: String, default: null, maxlength: 1000 },
}, { timestamps: true });

amazonTrackingSubmissionSchema.index({ shopId: 1, createdAt: -1 });
amazonTrackingSubmissionSchema.index({ 'reportJob.nextAttemptAt': 1 }, { sparse: true });

module.exports = mongoose.model('AmazonTrackingSubmission', amazonTrackingSubmissionSchema);
