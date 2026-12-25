const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');
const mongoose = require('mongoose');
const Order = require('../models/order.model');
const OrderItem = require('../models/orderItem.model');

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFilter({
  orderId,
  orderIds,
  shopId,
  shopIds,
  status,
  excludeStatuses,
  externalStatus,
  salesChannelCode,
  marketplaceCode,
  listingId,
  externalOrderId,
  q,
  dateFrom,
  dateTo,
} = {}) {
  const filter = {};

  if (orderId) filter.orderId = toObjectId(orderId);
  if (orderIds?.length) filter.orderId = { $in: orderIds.map(toObjectId) };
  if (shopId) filter.shopId = toObjectId(shopId);
  if (shopIds && shopIds.length) filter.shopId = { $in: shopIds.map(toObjectId) };
  if (status) filter.status = status;
  if (excludeStatuses?.length) filter.status = { $nin: excludeStatuses };
  if (externalStatus) filter.externalStatus = Array.isArray(externalStatus)
    ? { $in: externalStatus }
    : externalStatus;
  if (salesChannelCode) filter.salesChannelCode = salesChannelCode;
  if (marketplaceCode) filter.marketplaceCode = marketplaceCode;
  if (listingId) filter.listingId = toObjectId(listingId);
  if (externalOrderId) filter.externalOrderId = externalOrderId;
  if (q) {
    const search = { $regex: escapeRegex(q), $options: 'i' };
    filter.$or = [
      { externalOrderId: search },
      { externalItemId: search },
      { sku: search },
      { asin: search },
    ];
  }
  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = dateFrom;
    if (dateTo) filter.createdAt.$lte = dateTo;
  }

  return filter;
}

async function create(payload) {
  const orderItem = await OrderItem.create(payload);
  return orderItem.toObject();
}

async function findById(orderItemId, { session, select } = {}) {
  const query = OrderItem.findById(orderItemId);
  if (select) query.select(select);
  if (session) query.session(session);
  return query.lean();
}

async function findItemListingRefs(listingIds = [], itemIds) {
  if (!listingIds.length || itemIds?.length === 0) return [];
  return OrderItem.find({ listingId: { $in: listingIds.map(toObjectId) },
    ...(itemIds ? { _id: { $in: itemIds.map(toObjectId) } } : {}) })
    .select('_id listingId').lean();
}

async function findByIds(orderItemIds = [], { select, replacementsOnly = false } = {}) {
  if (!orderItemIds.length) return [];
  return OrderItem.find({
    _id: { $in: orderItemIds.map(toObjectId) },
    ...(replacementsOnly ? { replacementOfOrderItemId: { $ne: null } } : {}),
  }, select).lean();
}

async function pageIds(after, limit) {
  const rows = await OrderItem.find(after ? { _id: { $gt: after } } : {})
    .select('_id').sort({ _id: 1 }).limit(limit).lean();
  return rows.map((row) => row._id);
}

const pendingFinanceItemPages = new Map();
const MAX_FINANCE_ORDER_DATE_WINDOW_MS = 90 * 86400000;

// Missing-snapshot coverage depends on the order date and the current set of items.
function dashboardOrderRevisions({ dateFrom, dateTo, timeZone }) {
  return Order.aggregate([
    { $match: { orderedAt: { $gte: dateFrom, $lte: dateTo } } },
    { $project: { orderedAt: 1, updatedAt: 1 } },
    { $lookup: {
      from: OrderItem.collection.name, localField: '_id', foreignField: 'orderId',
      pipeline: [{ $project: { updatedAt: 1, _id: 0 } }], as: 'items',
    } },
    { $group: {
      _id: { $dateToString: { format: '%Y-%m-%d', date: '$orderedAt', timezone: timeZone } },
      orders: { $sum: 1 }, items: { $sum: { $size: '$items' } },
      lastOrder: { $max: '$updatedAt' }, lastItem: { $max: { $max: '$items.updatedAt' } },
    } },
  ]);
}

async function pageFinanceItems(query = {}, after, limit = 500, { snapshotCollection } = {}) {
  const { dateFrom, dateTo, ...scope } = query;
  const filter = buildFilter(scope);
  if (after) filter._id = { $gt: toObjectId(after) };
  if (query.orderItemId) filter._id = toObjectId(query.orderItemId);
  if (Array.isArray(query.orderItemIds)) filter._id = { $in: query.orderItemIds.map(toObjectId), ...(after ? { $gt: toObjectId(after) } : {}) };
  if (Array.isArray(query.shopIds)) filter.shopId = { $in: query.shopIds.filter(id => !query.shopId || String(id) === String(query.shopId)).map(toObjectId) };
  if (query.currency) filter['price.currency'] = query.currency;
  if (query.sellerEmployeeCode) filter.sku = { $regex: `^${escapeRegex(query.sellerEmployeeCode)}(?:-|$)`, $options: 'i' };
  const dates = {};
  if (dateFrom) dates.$gte = new Date(dateFrom);
  if (dateTo) dates.$lte = new Date(dateTo);
  const snapshotStages = snapshotCollection ? [
    { $lookup: {
      from: snapshotCollection,
      localField: '_id',
      foreignField: 'orderItemId',
      as: 'financeSnapshot',
    } },
    { $match: { 'financeSnapshot.0': { $exists: false } } },
  ] : [];
  const itemFields = { _id: 1, orderId: 1, shopId: 1, salesChannelCode: 1, marketplaceCode: 1, sku: 1, price: 1 };
  // Start from indexed purchase dates for short reports without a narrower item index.
  const dateWindowMs = dates.$lte - dates.$gte;
  const startFromOrders = snapshotCollection && dateWindowMs >= 0 && dateWindowMs <= MAX_FINANCE_ORDER_DATE_WINDOW_MS &&
    !filter.shopId && !filter.orderId && !filter.externalOrderId && !filter.$or &&
    !query.orderItemId && !Array.isArray(query.orderItemIds);
  const source = startFromOrders ? Order : OrderItem;
  const sourceStages = startFromOrders ? [
    { $match: { orderedAt: dates } },
    { $project: { _id: 1, orderedAt: 1 } },
    { $lookup: {
      from: OrderItem.collection.name,
      localField: '_id',
      foreignField: 'orderId',
      as: 'orderItem',
      pipeline: [{ $match: filter }, { $project: itemFields }],
    } },
    { $unwind: '$orderItem' },
    { $replaceWith: { $mergeObjects: ['$orderItem', { orderedAt: '$orderedAt' }] } },
    ...snapshotStages,
  ] : [
    { $match: filter },
    ...snapshotStages,
    { $lookup: { from: Order.collection.name, localField: 'orderId', foreignField: '_id', as: 'parent' } },
    { $set: { orderedAt: { $arrayElemAt: ['$parent.orderedAt', 0] } } },
    ...(Object.keys(dates).length ? [{ $match: { orderedAt: dates } }] : []),
  ];
  const pipeline = [
    ...sourceStages,
    { $sort: { _id: 1 } }, { $limit: limit },
    { $project: { ...itemFields, orderedAt: 1, currency: '$price.currency' } },
  ];
  if (!snapshotCollection) return OrderItem.aggregate(pipeline);

  // The dashboard can request the same missing-snapshot page for several reports at once.
  const key = mongoose.mongo.BSON.EJSON.stringify(pipeline);
  const pending = pendingFinanceItemPages.get(key);
  if (pending) return pending;
  const rows = Promise.resolve(source.aggregate(pipeline)).finally(() => pendingFinanceItemPages.delete(key));
  pendingFinanceItemPages.set(key, rows);
  return rows;
}

async function findIds(query = {}) {
  return OrderItem.distinct('_id', buildFilter(query));
}

async function allItemsBelongToSeller(orderId, employeeCode) {
  if (!await hasSellerSku(orderId, employeeCode)) return false;
  const sku = new RegExp('^' + escapeRegex(employeeCode) + '-', 'i');
  return !await OrderItem.findOne({ orderId: toObjectId(orderId), sku: { $not: sku } }).select('_id').lean();
}

async function hasSellerSku(orderId, employeeCode) {
  if (!employeeCode) return false;
  return Boolean(await OrderItem.findOne({ orderId: toObjectId(orderId),
    sku: { $regex: `^${escapeRegex(employeeCode)}-`, $options: 'i' },
  }).select('_id').lean());
}

async function findFullyFulfilledOrderIds(orderIds) {
  if (!orderIds.length) return [];
  const rows = await OrderItem.aggregate([
    { $match: { orderId: { $in: orderIds.map(toObjectId) } } },
    { $group: { _id: '$orderId', allFulfilled: { $min: { $or: [
      { $eq: ['$fulfillmentStatus', 'FULFILLED'] }, { $eq: ['$status', 'SHIPPED'] },
    ] } } } },
    { $match: { allFulfilled: true } },
    { $project: { _id: 1 } },
  ]);
  return rows.map((row) => String(row._id));
}

async function findListingIdsByOrderIds(orderIds = []) {
  if (!orderIds.length) return [];
  return OrderItem.distinct('listingId', {
    orderId: { $in: orderIds.map(toObjectId) },
    listingId: { $ne: null },
  });
}

async function findByExternalIdentity({ orderId, externalItemId }) {
  return OrderItem.findOne({ orderId, externalItemId }).lean();
}

async function listImportAsinsByOrderIds(orderIds) {
  return OrderItem.find({ orderId: { $in: orderIds } })
    .select('orderId externalItemId asin listingId -_id')
    .lean();
}

async function findByFinanceIdentity({
  shopId,
  salesChannelCode,
  marketplaceCode,
  externalOrderId,
  sku,
  externalItemId,
} = {}) {
  if (!externalOrderId) return null;

  const filter = {
    shopId,
    salesChannelCode,
    marketplaceCode,
    externalOrderId,
  };

  if (externalItemId) {
    const item = await OrderItem.findOne({ ...filter, externalItemId }).lean();
    if (item) return item;
  }

  if (!sku) {
    if (externalItemId) return null;
    const orderMatches = await OrderItem.find(filter).limit(2).lean();
    return orderMatches.length === 1 ? orderMatches[0] : null;
  }
  const matches = await OrderItem.find({ ...filter, sku }).limit(2).lean();
  if (matches.length) return matches.length === 1 ? matches[0] : null;

  const originals = await OrderItem.find({
    ...filter,
    $or: [
      { 'externalData.originalSku': sku },
      { 'externalData.skuNormalization.originalSku': sku },
    ],
  }).limit(2).lean();
  return originals.length === 1 ? originals[0] : null;
}

function buildAtomicUpdate({ set = {}, addToSet = {} } = {}) {
  const update = {};

  if (Object.keys(set).length > 0) {
    update.$set = set;
  }

  Object.entries(addToSet).forEach(([field, values]) => {
    if (!Array.isArray(values) || values.length === 0) {
      return;
    }

    update.$addToSet = update.$addToSet || {};
    update.$addToSet[field] = { $each: values };
  });

  return update;
}

async function updateFromExternalImport(orderItemId, payload) {
  const imported = await OrderItem.findOneAndUpdate(
    { _id: orderItemId, quantityOverride: null },
    buildAtomicUpdate(payload),
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (imported) return imported;
  // Keep manual quantity edits when the marketplace report is imported again.
  const { quantity, ...set } = payload.set || {};
  return OrderItem.findByIdAndUpdate(orderItemId, buildAtomicUpdate({ ...payload, set }),
    { returnDocument: 'after', runValidators: true }).lean();
}

async function updateQuantity(orderItemId, quantity, { session, expectedQuantity, expectedUpdatedAt, marketplaceQuantity } = {}) {
  return OrderItem.findOneAndUpdate(
    { _id: orderItemId, quantity: expectedQuantity, updatedAt: expectedUpdatedAt },
    { $set: { quantity, quantityOverride: quantity, marketplaceQuantity } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function attachListingImage({ orderItemId, shopId, sourceUrl, mediaAssetId }) {
  return OrderItem.findOneAndUpdate({
    _id: orderItemId, shopId, salesChannelCode: 'ETSY', 'externalData.etsy.listingImageUrl': sourceUrl,
  }, { $set: { listingImage: { sourceUrl, mediaAssetId } } }, { returnDocument: 'after', runValidators: true }).lean();
}

async function updateStatus(orderItemId, status, { session } = {}) {
  return OrderItem.findByIdAndUpdate(
    orderItemId,
    { $set: { status } },
    { returnDocument: 'after', runValidators: true, ...(session ? { session } : {}) },
  ).lean();
}

async function updateExternalItemId(orderItemId, externalItemId) {
  return OrderItem.findByIdAndUpdate(
    orderItemId,
    { $set: { externalItemId } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function updateAsin(orderItemId, asin, { expectedSku, expectedAsin, normalization, session } = {}) {
  const set = { asin };
  if (normalization) {
    set.sku = normalization.canonicalSku;
    set['externalData.originalSku'] = normalization.originalSku;
    set['externalData.skuNormalization'] = normalization;
  }
  return OrderItem.findOneAndUpdate(
    { _id: orderItemId, ...(normalization && { sku: expectedSku, asin: expectedAsin ?? null }) },
    { $set: set },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function updateListingId(orderItemId, listingId) {
  return OrderItem.findByIdAndUpdate(
    orderItemId,
    { $set: { listingId } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function updateCsNote(orderItemId, csNote, { session } = {}) {
  return OrderItem.findByIdAndUpdate(
    orderItemId,
    { $set: { csNote: csNote || null } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function listByOrder(orderId, { page = 1, limit = 20, status, employeeCode } = {}) {
  const filter = { orderId };
  if (employeeCode) filter.sku = { $regex: `^${escapeRegex(employeeCode)}-`, $options: 'i' };

  if (status) {
    filter.status = status;
  }

  const [items, total] = await Promise.all([
    OrderItem.find(filter)
      .sort({ createdAt: 1, _id: 1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    OrderItem.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listAllByOrder(orderId, { session, select } = {}) {
  const query = OrderItem.find({ orderId }).sort({ createdAt: 1, _id: 1 });
  if (select) query.select(select);
  if (session) query.session(session);
  return query.lean();
}

async function listOrderIdsByListingId(listingId) {
  const orderIds = await OrderItem.distinct('orderId', { listingId: toObjectId(listingId) });
  return orderIds.map(String);
}

async function listByOrderIds(orderIds = [], { limitPerOrder = 100 } = {}) {
  if (!orderIds.length) return [];

  const items = await OrderItem.find({ orderId: { $in: orderIds } })
    .sort({ orderId: 1, createdAt: 1, _id: 1 })
    .lean();

  const counts = new Map();
  return items.filter((item) => {
    const orderId = String(item.orderId);
    const count = counts.get(orderId) || 0;
    if (count >= limitPerOrder) return false;
    counts.set(orderId, count + 1);
    return true;
  });
}

async function list({ page = 1, limit = 20, ...filters } = {}) {
  const filter = buildFilter(filters);
  const [result = {}] = await OrderItem.aggregate([
    { $match: filter },
    { $sort: { createdAt: -1, _id: -1 } },
    { $facet: {
      items: [{ $skip: getPaginationOffset({ page, limit }) }, { $limit: limit }],
      total: [{ $count: 'count' }],
    } },
  ]);
  return toPaginatedResult({ items: result.items || [], total: result.total?.[0]?.count || 0, page, limit });
}

async function findByIdWithOrder(orderItemId) {
  const [row] = await OrderItem.aggregate([
    { $match: { _id: toObjectId(orderItemId) } },
    { $lookup: { from: 'orders', localField: 'orderId', foreignField: '_id', as: 'order' } },
    { $unwind: '$order' },
  ]);
  if (!row) return null;
  const { order, ...item } = row;
  return { item, order };
}

async function summarize(query = {}) {
  const filter = buildFilter(query);
  const rows = await OrderItem.aggregate([
    { $match: filter },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);

  return rows.reduce((result, row) => {
    result[row._id] = row.count;
    return result;
  }, {});
}

async function summarizeSalesByListingIds(listingIds = []) {
  if (mongoose.connection.readyState !== 1) return [];
  const ids = [...new Set((listingIds || []).filter(Boolean).map(String))]
    .map((id) => new mongoose.Types.ObjectId(id));
  if (!ids.length) return [];
  return OrderItem.aggregate([
    { $match: { listingId: { $in: ids } } },
    {
      $group: {
        _id: '$listingId',
        orderIds: { $addToSet: '$orderId' },
        orderItemCount: { $sum: 1 },
        quantitySold: { $sum: '$quantity' },
        lastSoldAt: { $max: '$createdAt' },
      },
    },
    {
      $project: {
        _id: 0,
        listingId: '$_id',
        orderCount: { $size: '$orderIds' },
        orderItemCount: 1,
        quantitySold: 1,
        lastSoldAt: 1,
      },
    },
  ]);
}

async function listTopSalesByListing({
  shopId,
  shopIds,
  salesChannelCode,
  marketplaceCode,
  sort = 'quantitySoldDesc',
  page,
  limit,
} = {}) {
  const pagination = normalizePagination({ page, limit });
  const match = {
    $or: [{ listingId: { $ne: null } }, { asin: { $ne: null } }],
  };
  if (shopId) match.shopId = shopId;
  if (shopIds?.length) match.shopId = { $in: shopIds };
  if (salesChannelCode) match.salesChannelCode = salesChannelCode;
  if (marketplaceCode) match.marketplaceCode = marketplaceCode;
  const sortField = {
    orderCountDesc: 'orderCount',
    quantitySoldDesc: 'quantitySold',
    lastSoldAtDesc: 'lastSoldAt',
  }[sort] || 'quantitySold';

  const [result = {}] = await OrderItem.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $ifNull: ['$listingId', '$asin'] },
        listingId: { $first: '$listingId' },
        asin: { $first: '$asin' },
        title: { $first: '$title' },
        orderIds: { $addToSet: '$orderId' },
        orderItemCount: { $sum: 1 },
        quantitySold: { $sum: '$quantity' },
        lastSoldAt: { $max: '$createdAt' },
      },
    },
    {
      $project: {
        _id: 0,
        listingId: 1,
        asin: 1,
        title: 1,
        orderCount: { $size: '$orderIds' },
        orderItemCount: 1,
        quantitySold: 1,
        lastSoldAt: 1,
      },
    },
    { $sort: { [sortField]: -1, _id: 1 } },
    { $facet: {
      items: [{ $skip: getPaginationOffset(pagination) }, { $limit: pagination.limit }],
      total: [{ $count: 'count' }],
    } },
  ]);
  return toPaginatedResult({
    items: result.items || [],
    total: result.total?.[0]?.count || 0,
    ...pagination,
  });
}

async function findDistinctAsins({ listingId, shopId, salesChannelCode, marketplaceCode, sku } = {}) {
  const filter = { asin: { $type: 'string', $gt: '' } };
  if (listingId) filter.listingId = toObjectId(listingId);
  if (shopId) filter.shopId = toObjectId(shopId);
  if (salesChannelCode) filter.salesChannelCode = salesChannelCode;
  if (marketplaceCode) filter.marketplaceCode = marketplaceCode;
  if (sku) filter.sku = sku;
  return OrderItem.distinct('asin', filter);
}

async function findDistinctAsinsByListingId(listingId) {
  return findDistinctAsins({ listingId });
}

async function countByListingId(listingId) {
  return OrderItem.countDocuments({ listingId: toObjectId(listingId) });
}

async function hasActiveByListingId(listingId, { excludeOrderItemId } = {}) {
  if (!listingId) return false;
  const query = {
    listingId: toObjectId(listingId),
    status: { $nin: ['CANCELLED', 'REFUNDED'] },
  };
  if (excludeOrderItemId) {
    query._id = { $ne: toObjectId(excludeOrderItemId) };
  }
  return Boolean(await OrderItem.exists(query));
}

async function relinkItemsForCatalogMerge({ fromListingId, toListingId, asin }, { session } = {}) {
  return OrderItem.updateMany(
    { listingId: toObjectId(fromListingId) },
    { $set: { listingId: toObjectId(toListingId), asin } },
    session ? { session } : {},
  );
}

async function summarizeSalesByAsins(asins = []) {
  const normalizedAsins = [...new Set((asins || []).filter(Boolean).map((asin) => String(asin).trim().toUpperCase()))];
  if (!normalizedAsins.length) return [];
  return OrderItem.aggregate([
    { $match: { listingId: { $ne: null } } },
    {
      $lookup: {
        from: "listings",
        localField: "listingId",
        foreignField: "_id",
        pipeline: [
          { $match: { asin: { $in: normalizedAsins } } },
          { $project: { asin: 1 } },
        ],
        as: "listing",
      },
    },
    { $unwind: '$listing' },
    { $match: { 'listing.asin': { $in: normalizedAsins } } },
    {
      $group: {
        _id: '$listing.asin',
        orderIds: { $addToSet: '$orderId' },
        orderItemCount: { $sum: 1 },
        quantitySold: { $sum: '$quantity' },
        lastSoldAt: { $max: '$createdAt' },
      },
    },
    {
      $project: {
        _id: 0,
        asin: '$_id',
        orderCount: { $size: '$orderIds' },
        orderItemCount: 1,
        quantitySold: 1,
        lastSoldAt: 1,
      },
    },
  ]);
}

async function findIdsBySellerCode(employeeCode, shopIds) {
  if (!employeeCode) return [];
  return OrderItem.distinct('_id', { ...sellerSkuFilter(employeeCode), ...(shopIds && { shopId: { $in: shopIds } }) });
}

async function findOrderIdsBySellerCode(employeeCode, shopIds) {
  if (!employeeCode) return [];
  return OrderItem.distinct('orderId', { ...sellerSkuFilter(employeeCode), ...(shopIds && { shopId: { $in: shopIds } }) });
}

function sellerSkuFilter(employeeCode) {
  return { sku: { $regex: `^${escapeRegex(employeeCode)}-`, $options: 'i' } };
}

module.exports = {
  get orderItemCollection() { return OrderItem.collection.name; },
  sellerSkuFilter,
  dashboardOrderRevisions,
  pageFinanceItems,
  findItemListingRefs,
  updateQuantity,
  findIdsBySellerCode,
  findOrderIdsBySellerCode,
  hasSellerSku,
  allItemsBelongToSeller,
  attachListingImage,
  create,
  findById,
  findByIdWithOrder,
  findByIds,
  findIds,
  pageIds,
  findFullyFulfilledOrderIds,
  findListingIdsByOrderIds,
  findDistinctAsins,
  findDistinctAsinsByListingId,
  countByListingId,
  hasActiveByListingId,
  findByExternalIdentity,
  listImportAsinsByOrderIds,
  findByFinanceIdentity,
  updateFromExternalImport,
  updateStatus,
  updateExternalItemId,
  updateAsin,
  updateListingId,
  relinkItemsForCatalogMerge,
  updateCsNote,
  listAllByOrder,
  listOrderIdsByListingId,
  listByOrder,
  listByOrderIds,
  list,
  summarize,
  listTopSalesByListing,
  summarizeSalesByAsins,
  summarizeSalesByListingIds,
};
