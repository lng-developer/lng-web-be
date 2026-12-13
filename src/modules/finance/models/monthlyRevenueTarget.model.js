const mongoose = require('mongoose');

const monthlyRevenueTargetSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  targetAmount: { type: Number, required: true },
}, { timestamps: true });

module.exports = mongoose.model('MonthlyRevenueTarget', monthlyRevenueTargetSchema);
