const mongoose = require('mongoose');

const decisions = ['PENDING', 'SEPARATE', 'DUPLICATE'];
const { ObjectId } = mongoose.Schema.Types;
const schema = new mongoose.Schema({
  _id: String,
  shopId: { type: ObjectId, required: true },
  marketplaceCode: { type: String, required: true },
  externalOrderId: { type: String, required: true },
  batchId: { type: ObjectId, required: true },
  sourceRef: String,
  fingerprint: { type: String, required: true },
  rowKeys: [String],
  row: { type: mongoose.Schema.Types.Mixed, required: true },
  decision: { type: String, enum: decisions, default: 'PENDING' },
  revision: { type: Number, default: 0 },
  settlementId: String,
  history: [{
    _id: false,
    decision: { type: String, enum: decisions, required: true },
    at: { type: Date, required: true },
    actorId: ObjectId,
    source: { type: String, enum: ['MANUAL', 'SETTLEMENT'], required: true },
    note: String,
    itemIds: [ObjectId],
    batchId: ObjectId,
    settlementId: String,
  }],
}, { timestamps: true });

schema.index({ shopId: 1, marketplaceCode: 1, externalOrderId: 1 });
schema.index({ shopId: 1, updatedAt: -1 });

module.exports = mongoose.model('FinanceRefundConflict', schema);
