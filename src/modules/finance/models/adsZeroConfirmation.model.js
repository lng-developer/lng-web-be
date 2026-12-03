const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, required: true },
  salesChannelCode: { type: String, required: true },
  marketplaceCode: { type: String, required: true },
  currency: { type: String, required: true },
  date: { type: String, required: true },
  source: { type: String, required: true },
  evidence: { type: String, required: true },
}, { timestamps: true });
schema.index({ shopId: 1, salesChannelCode: 1, marketplaceCode: 1, currency: 1, date: 1 }, { unique: true });
module.exports = mongoose.model('AdsZeroConfirmation', schema);
