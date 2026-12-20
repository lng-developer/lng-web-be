const { Types } = require('mongoose');
const { escapeRegex } = require('../../../shared/utils/search');
const Order = require('../models/order.model');
const OrderItem = require('../models/orderItem.model');

function scopeFilter({ shopId, salesChannelCode, marketplaceCode }) {
  return {
    ...(shopId ? { shopId: new Types.ObjectId(shopId) } : {}),
    ...(salesChannelCode ? { salesChannelCode } : {}),
    ...(marketplaceCode ? { marketplaceCode } : {}),
  };
}

function orderFilter(scope, from) {
  if (!(from instanceof Date) || !Number.isFinite(from.getTime())) {
    throw new TypeError('An Orders backfill start date is required');
  }
  return { ...scope, orderedAt: { $gte: from } };
}

async function pageSellerBackfillItems({ scope = {}, sourceCodes, asin, from, afterId, limit = 100, jobId }) {
  const filter = scopeFilter(scope);
  const parentFilter = orderFilter(filter, from);
  const candidates = [];
  if (sourceCodes.length) {
    const codes = sourceCodes.map(escapeRegex).join('|');
    const prefix = new RegExp('^\\s*-*(?:' + codes + ')(?:-|\\s*$)', 'i');
    candidates.push(
      { sku: prefix },
      { 'externalData.originalSku': prefix },
      { 'externalData.skuNormalization.originalSku': prefix },
      { 'externalData.sellerMapping.sourceSeller': { $in: sourceCodes } },
    );
  }
  if (jobId) candidates.push({ 'externalData.sellerMapping.jobId': String(jobId) });
  if (!candidates.length) return [];

  return OrderItem.aggregate([
    { $match: {
      ...filter,
      ...(asin ? { asin: new RegExp('^' + escapeRegex(asin) + '$', 'i') } : {}),
      ...(afterId ? { _id: { $gt: new Types.ObjectId(afterId) } } : {}),
      $or: candidates,
    } },
    { $sort: { _id: 1 } },
    { $lookup: {
      from: Order.collection.name,
      localField: 'orderId',
      foreignField: '_id',
      pipeline: [{ $match: parentFilter }, { $project: { orderedAt: 1 } }],
      as: 'parent',
    } },
    { $unwind: '$parent' },
    { $limit: limit },
    { $project: {
      orderId: 1,
      shopId: 1,
      salesChannelCode: 1,
      marketplaceCode: 1,
      sku: 1,
      asin: 1,
      orderedAt: '$parent.orderedAt',
      'externalData.originalSku': 1,
      'externalData.skuNormalization.originalSku': 1,
      'externalData.sellerMapping': 1,
    } },
  ]);
}

async function updateSellerBackfillSku({
  orderItemId, expectedSku, nextSku, originalSku, asin, from, scope = {}, jobId, ruleId, sourceSeller,
}, { session } = {}) {
  const scoped = scopeFilter(scope);
  const parentFilter = orderFilter(scoped, from);
  const filter = {
    _id: orderItemId,
    ...scoped,
    ...(asin ? { asin: new RegExp('^' + escapeRegex(asin) + '$', 'i') } : {}),
  };
  const item = await OrderItem.findOne(filter).select('orderId sku externalData.sellerMapping').session(session).lean();
  if (!item) return null;

  const order = await Order.findOne({ _id: item.orderId, ...parentFilter }).select('_id').session(session).lean();
  if (!order) return null;
  const existingMarker = item.externalData?.sellerMapping;
  if (item.sku === nextSku && existingMarker?.jobId === String(jobId) && existingMarker.ruleId === String(ruleId)) {
    return item;
  }
  if (item.sku !== expectedSku) return null;

  const marker = { jobId: String(jobId), ruleId: String(ruleId), sourceSeller };
  return OrderItem.findOneAndUpdate(
    { ...filter, orderId: item.orderId, sku: expectedSku },
    [{ $set: {
      sku: { $literal: nextSku },
      externalData: {
        $mergeObjects: [
          { $cond: [{ $eq: [{ $type: '$externalData' }, 'object'] }, '$externalData', {}] },
          {
            originalSku: {
              $ifNull: ['$externalData.originalSku', '$externalData.skuNormalization.originalSku', { $literal: originalSku }],
            },
            sellerMapping: { $literal: marker },
          },
        ],
      },
    } }],
    { returnDocument: 'after', updatePipeline: true, session },
  ).select('orderId').lean();
}

module.exports = { pageSellerBackfillItems, updateSellerBackfillSku };
