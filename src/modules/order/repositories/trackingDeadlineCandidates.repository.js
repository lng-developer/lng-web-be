const Order = require('../models/order.model');

function findOverdueOrders({ cutoff, cursor, limit }) {
  return Order.find({
    status: { $nin: ['CANCELLED', 'REFUNDED'] }, deliveredAt: null,
    shipByDate: { $type: 'date', $lte: cutoff },
    ...(cursor && { $or: [
      { shipByDate: { $gt: cursor.shipByDate } },
      { shipByDate: cursor.shipByDate, _id: { $gt: cursor._id } },
    ] }),
  }).select('_id shipByDate').sort({ shipByDate: 1, _id: 1 }).limit(limit).lean();
}

module.exports = { findOverdueOrders };
