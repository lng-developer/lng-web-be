const Order = require('../models/order.model');
const OrderItem = require('../models/orderItem.model');
const { sellerSkuFilter } = require('./orderItem.repository');

function findOrders(fields, condition, { scope, limit, externalIdPattern }) {
  const clauses = fields.map(field => ({ [field]: field === 'externalOrderId' && externalIdPattern ? externalIdPattern : condition }));
  return Order.find({ ...scope, $or: clauses })
    .select(limit ? '_id' : fields.join(' ')).limit(limit).lean();
}

function findItems(fields, condition, listingIds, orderIds, { scope, limit }) {
  const clauses = fields.map(field => ({ [field]: condition }));
  if (listingIds.length) clauses.push({ listingId: { $in: listingIds } });
  if (orderIds.length) clauses.push({ orderId: { $in: orderIds } });
  if (!clauses.length) return [];
  return OrderItem.find({ ...scope, $or: clauses })
    .select(limit ? 'orderId' : ['orderId', 'listingId', ...fields].join(' ')).limit(limit).lean();
}

function sellerItems(ids, code) {
  return OrderItem.distinct('_id', { _id: { $in: ids }, ...sellerSkuFilter(code) });
}

module.exports = { findOrders, findItems, sellerItems };
