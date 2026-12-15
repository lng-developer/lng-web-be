const mongoose = require('mongoose');

// Publish financial and seller aggregates atomically for each reporting day.
const schema = new mongoose.Schema({
  _id: String,
  date: { type: String, required: true },
  revision: { type: String, required: true },
  builtAt: { type: Date, required: true },
  daily: [mongoose.Schema.Types.Mixed],
  sellers: [mongoose.Schema.Types.Mixed],
}, { versionKey: false, collection: 'dashboarddailies' });

module.exports = mongoose.model('DashboardDaily', schema);
