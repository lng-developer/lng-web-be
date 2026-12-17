const Joi = require('joi');
const AppError = require('../errors/appError');
const errorCodes = require('../constants/errorCodes');

const batchSearchSchema = Joi.object({
    field: Joi.string().valid('orderId', 'sku', 'asin', 'listingId', 'tracking', 'customer', 'vendor').required(),
    values: Joi.array().items(Joi.string().trim().min(1).max(255).pattern(/^[^\x00-\x1F\x7F]+$/)).min(1).max(1000).required(),
});
const requestSchema = Joi.object({ batchSearch: batchSearchSchema.required() }).required();

function readBatch(req, res, next) {
  const { error, value } = requestSchema.validate(req.body);
  if (error) return next(new AppError('Invalid batch search', 400, true, errorCodes.VALIDATION_ERROR));
  const { field, values } = value.batchSearch;
  req.batchSearch = { field, values: [...new Set(values)] };
  return next();
}

// Both methods run the same authentication, access checks and query validator.
function registerSearchRoute(router, path, ...handlers) {
  const handler = handlers.pop();
  router.get(path, ...handlers, handler);
  router.post(`${path.replace(/\/$/, '')}/_search`, ...handlers, readBatch, handler);
}

function referenceFilter(references, { orderId = 'orderId', orderItemId = 'orderItemId' } = {}) {
  const orders = new Map();
  const items = new Map();
  for (const ref of references) {
    if (orderItemId && ref.orderItemId) items.set(String(ref.orderItemId), ref.orderItemId);
    else if (orderId && ref.orderId) orders.set(String(ref.orderId), ref.orderId);
  }
  const byItem = { [orderItemId]: { $in: [...items.values()] } };
  const byOrder = { [orderId]: { $in: [...orders.values()] } };
  if (items.size && orders.size) return { $or: [byItem, byOrder] };
  return items.size || !orderId ? byItem : byOrder;
}

function matchedReferences(references, rows, { orderId = 'orderId', orderItemId = 'orderItemId' } = {}) {
  const orders = new Set();
  const items = new Set();
  for (const row of rows) {
    if (orderId && row[orderId]) orders.add(String(row[orderId]));
    if (orderItemId && row[orderItemId]) items.add(String(row[orderItemId]));
  }
  const matched = new Set();
  for (const ref of references) {
    const visible = orderItemId && ref.orderItemId
      ? items.has(String(ref.orderItemId)) : orders.has(String(ref.orderId));
    if (visible) matched.add(ref.value);
  }
  return [...matched];
}

module.exports = { batchSearchSchema, registerSearchRoute, referenceFilter, matchedReferences };
