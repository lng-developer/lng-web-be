const MonthlyRevenueTarget = require('../models/monthlyRevenueTarget.model');

function findByMonth(month) {
  return MonthlyRevenueTarget.findById(month).lean();
}

function upsert(month, targetAmount) {
  return MonthlyRevenueTarget.findOneAndUpdate(
    { _id: month },
    { $set: { targetAmount } },
    { returnDocument: 'after', upsert: true, runValidators: true },
  ).lean();
}

module.exports = { findByMonth, upsert };
