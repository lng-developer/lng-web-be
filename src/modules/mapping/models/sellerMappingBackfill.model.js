const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  ruleId: { type: mongoose.Schema.Types.ObjectId, required: true },
  ruleRevision: { type: Date, required: true },
  actorAccountId: { type: mongoose.Schema.Types.ObjectId, default: null },
  status: {
    type: String,
    enum: ['PREVIEW', 'PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'],
    required: true,
  },
  expiresAt: Date,
  availableAt: Date,
  leaseToken: String,
  failures: { type: Number, default: 0 },
  phase: { type: String, enum: ['ORDERS', 'ADS'], default: 'ORDERS' },
  cursor: mongoose.Schema.Types.ObjectId,
  ordersProcessed: { type: Number, default: 0 },
  financeProcessed: { type: Number, default: 0 },
  adsProcessed: { type: Number, default: 0 },
}, { timestamps: true });

schema.index({ ruleId: 1, createdAt: -1, _id: -1 });
schema.index({ status: 1, availableAt: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('SellerMappingBackfill', schema);
