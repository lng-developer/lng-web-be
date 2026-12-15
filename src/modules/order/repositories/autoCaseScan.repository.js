const mongoose = require('mongoose');
const Order = require('../models/order.model');
const Case = require('../models/orderCase.model');

async function listOrderIds({ shopId, cursor, limit, activeOnly = false }) {
  const shops = (process.env.AUTO_CASE_SHOP_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
  const scope = shopId ? { shopId: new mongoose.Types.ObjectId(String(shopId)) }
    : shops.length ? { shopId: { $in: shops.map(id => new mongoose.Types.ObjectId(id)) } } : {};
  const query = { ...scope, ...(cursor && { _id: { $gt: cursor } }) };
  if (activeOnly) {
    const open = await Case.aggregate([
      { $match: { ...scope, status: 'OPEN', ...(cursor && { orderId: { $gt: new mongoose.Types.ObjectId(cursor) } }) } },
      { $group: { _id: '$orderId' } }, { $sort: { _id: 1 } }, { $limit: limit },
    ]);
    query.$or = [
      { status: { $nin: ['CANCELLED', 'REFUNDED'] }, deliveredAt: null },
      { _id: { $in: open.map(row => row._id) } },
    ];
  }
  return Order.find(query).select('_id shopId').sort({ _id: 1 }).limit(limit).lean();
}

function listUnrecovered(orderId, session) {
  return Case.find({ orderId, source: 'SYSTEM', resolvedSource: 'MANUAL', recoveredAt: null })
    .select('reasonCode scopeType scopeId').session(session || null).lean();
}

module.exports = { listOrderIds, listUnrecovered };
