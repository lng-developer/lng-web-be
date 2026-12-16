const mongoose = require('mongoose');
// A clear can arrive before the incident itself. Retain the latest source watermark even without a case.
const schema = new mongoose.Schema(
  {
    _id: String,
    evidenceAt: { type: Date, required: true },
    eventId: String,
  },
  { collection: 'ordercaseevidence', versionKey: false },
);
module.exports = mongoose.model('OrderCaseEvidence', schema);
