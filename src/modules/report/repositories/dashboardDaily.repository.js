const DashboardDaily = require('../models/dashboardDaily.model');

function findDays(ids) {
  return DashboardDaily.find({ _id: { $in: ids } }).lean();
}

function publishDays(days) {
  return DashboardDaily.bulkWrite(days.map(day => ({
    replaceOne: { filter: { _id: day._id }, replacement: day, upsert: true },
  })));
}

module.exports = { findDays, publishDays };
