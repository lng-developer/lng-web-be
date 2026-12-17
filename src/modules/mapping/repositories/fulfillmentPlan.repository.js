const FulfillmentPlan = require('../models/fulfillmentPlan.model');
const mongoose = require('mongoose');
const { getPaginationOffset, normalizePagination } = require('../../../shared/utils/pagination');
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');
const { fulfillmentPipelineStageBlockers, fulfillmentPlanStatuses } = require('../constants/fulfillmentPlan.constants');

const { BSON } = mongoose.mongo;
const centerPath = 'snapshot.vendorCostCenter';

function readPlan(plan) {
  if (!plan?._packedBson) return plan;
  const { _packedBson, ...inline } = plan;
  const { vendorCostCenter } = unpackBsonFields({ _packedBson });
  return { ...inline, snapshot: { ...inline.snapshot, vendorCostCenter } };
}

function packCostCenter(vendorCostCenter) {
  const { _packedBson } = packBsonFields({ vendorCostCenter }, ['vendorCostCenter']);
  if (_packedBson
    && BSON.calculateObjectSize({ vendorCostCenter: null, _packedBson }) < BSON.calculateObjectSize({ vendorCostCenter })) {
    return _packedBson;
  }
  return null;
}

async function planWrite(payload) {
  const { snapshot } = payload;
  if (snapshot === undefined) return { $set: payload };
  if (snapshot?.vendorCostCenter && process.env.FULFILLMENT_PLAN_SNAPSHOT_PACKED_WRITE === 'true') {
    // Validate and cast the typed snapshot before replacing its cost center with BSON.
    const candidate = new FulfillmentPlan({ snapshot });
    await candidate.validate(['snapshot']);
    const { vendorCostCenter } = candidate.snapshot.toObject();
    const _packedBson = packCostCenter(vendorCostCenter);
    if (_packedBson) {
      return { $set: { ...payload, snapshot: { ...snapshot, vendorCostCenter: null }, _packedBson } };
    }
  }
  return { $set: payload, $unset: { _packedBson: 1 } };
}

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function buildFilter(query = {}) {
  const filter = {};
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds && query.shopIds.length) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.salesChannelCode) filter.salesChannelCode = query.salesChannelCode;
  if (query.marketplaceCode) filter.marketplaceCode = query.marketplaceCode;
  if (query.status) filter.status = query.status;
  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) filter.createdAt.$gte = query.dateFrom;
    if (query.dateTo) filter.createdAt.$lte = query.dateTo;
  }
  return filter;
}

async function findByOrderItem(orderItemId, { session } = {}) {
  const query = FulfillmentPlan.findOne({ orderItemId });
  if (session) query.session(session);
  return readPlan(await query.lean());
}

async function listByOrder(orderId, { session } = {}) {
  const query = FulfillmentPlan.find({ orderId });
  if (session) query.session(session);
  return (await query.lean()).map(readPlan);
}

async function updateSnapshot(orderItemId, snapshot, { session } = {}) {
  const update = await planWrite({ snapshot });
  return readPlan(await FulfillmentPlan.findOneAndUpdate(
    { orderItemId }, update,
    { session, returnDocument: 'after', runValidators: true },
  ).lean());
}

async function listByOrderItemIds(orderItemIds = [], { session } = {}) {
  if (!orderItemIds.length) return [];
  const query = FulfillmentPlan.find({ orderItemId: { $in: orderItemIds } })
    .select('orderId orderItemId listingId listingVariantId status selectionMode snapshot _packedBson blockingReasons checks resolvedAt createdAt updatedAt');
  if (session) query.session(session);
  const plans = await query.lean();
  return plans.map(readPlan);
}

async function listByListingId(listingId) {
  return FulfillmentPlan.find({ listingId: toObjectId(listingId) }).select('_id status').lean();
}

async function relinkPlansForCatalogMerge({ fromListingId, toListingId, listing }, { session } = {}) {
  return FulfillmentPlan.updateMany(
    { listingId: toObjectId(fromListingId) },
    {
      $set: {
        listingId: toObjectId(toListingId),
        'snapshot.listing.id': String(listing.id || toListingId),
        'snapshot.listing.sku': listing.sku,
        'snapshot.listing.title': listing.title,
      },
    },
    session ? { session } : {},
  );
}

async function listBlockedByListingAndProductType(listingId, productTypeGroupId) {
  return FulfillmentPlan.find({ listingId, productTypeGroupId, status: 'BLOCKED' })
    .select('orderItemId')
    .lean();
}

async function listPsdRefreshTargetsByListingAndProductType(listingId, productTypeGroupId) {
  return FulfillmentPlan.find({
    listingId,
    productTypeGroupId,
    $or: [
      { status: 'BLOCKED' },
      { listingVariantId: null },
      { listingVariantId: { $exists: false } },
    ],
  })
    .select('orderItemId')
    .lean();
}

async function listBlockedOrderItemIdsForRuleScope(query = {}) {
  const limit = Math.min(Number(query.limit) || 50, 100);
  const filter = { ...buildFilter(query), status: 'BLOCKED' };
  if (query.productTypeGroupId) filter.productTypeGroupId = toObjectId(query.productTypeGroupId);
  if (query.configCode) {
    const escaped = escapeRegex(String(query.configCode).trim());
    filter['snapshot.orderItem.sku'] = new RegExp(`(^|-)${escaped}(-|$)`, 'i');
  }

  return FulfillmentPlan.find(filter)
    .sort({ updatedAt: 1, _id: 1 })
    .limit(limit)
    .select('orderItemId')
    .lean();
}

async function upsertByOrderItem(orderItemId, payload, { session } = {}) {
  const update = await planWrite(payload);
  return readPlan(await FulfillmentPlan.findOneAndUpdate(
    { orderItemId },
    update,
    {
      upsert: true,
      session,
      returnDocument: 'after',
      runValidators: true,
      setDefaultsOnInsert: true,
    },
  ).lean());
}

async function rewriteSnapshotCostCenters({ mode, dryRun = true, limit = 0 }) {
  if (!['pack', 'inline'].includes(mode)) throw new Error('Snapshot rewrite mode must be pack or inline');
  const pack = mode === 'pack';
  const filter = { _packedBson: { $exists: !pack }, ...(pack && { [centerPath]: { $type: 'object' } }) };
  const rows = FulfillmentPlan.find(filter).sort({ _id: 1 }).limit(limit).lean().cursor({ batchSize: 50 });
  const result = { scanned: 0, eligible: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  for await (const row of rows) {
    result.scanned += 1;
    const _packedBson = pack ? packCostCenter(row.snapshot.vendorCostCenter) : null;
    if (pack && !_packedBson) continue;
    const next = pack
      ? { ...row, snapshot: { ...row.snapshot, vendorCostCenter: null }, _packedBson }
      : readPlan(row);
    result.eligible += 1;
    result.beforeBytes += BSON.calculateObjectSize(row);
    result.afterBytes += BSON.calculateObjectSize(next);
    if (dryRun) continue;

    const update = pack
      ? { $set: { [centerPath]: null, _packedBson } }
      : { $set: { [centerPath]: next.snapshot.vendorCostCenter }, $unset: { _packedBson: 1 } };
    const originalPath = pack ? centerPath : '_packedBson';
    const original = pack ? row.snapshot.vendorCostCenter : row._packedBson;
    const saved = await FulfillmentPlan.collection.updateOne({
      ...filter, _id: row._id, updatedAt: row.updatedAt ?? null, [originalPath]: { $eq: original },
    }, update);
    result.written += saved.modifiedCount;
    result.conflicts += 1 - saved.modifiedCount;
  }
  return result;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const liveOrderItemStages = Object.freeze([
  { $lookup: { from: 'orderitems', localField: 'orderItemId', foreignField: '_id', as: '_orderItem' } },
  { $match: { '_orderItem.0': { $exists: true } } },
  { $unset: '_orderItem' },
]);

async function listUnmatched(query = {}) {
  const { page, limit } = normalizePagination(query);
  const filter = { ...buildFilter(query), status: fulfillmentPlanStatuses.BLOCKED };
  if (query.blocker) filter.blockingReasons = query.blocker;
  if (query.blockers?.length) filter.blockingReasons = { $in: query.blockers };
  if (query.age) {
    const ageMs = query.age === 'OVER_3_DAYS' ? 3 * 86400000 : 86400000;
    filter.updatedAt = query.age === 'TODAY'
      ? { $gte: new Date(Date.now() - ageMs) }
      : { $lte: new Date(Date.now() - ageMs) };
  }
  if (query.q) {
    const pattern = new RegExp(escapeRegex(String(query.q).trim()), 'i');
    filter.$or = [
      { 'snapshot.orderItem.externalOrderId': pattern },
      { 'snapshot.orderItem.id': pattern },
      { 'snapshot.orderItem.sku': pattern },
      { 'snapshot.orderItem.title': pattern },
    ];
  }

  const [result = {}] = await FulfillmentPlan.aggregate([
    { $match: filter },
    ...liveOrderItemStages,
    { $sort: { updatedAt: -1, _id: -1 } },
    {
      $facet: {
        items: [{ $skip: getPaginationOffset({ page, limit }) }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ]);
  return {
    items: (result.items || []).map(readPlan),
    pagination: { total: result.total?.[0]?.count || 0, page, limit },
  };
}

async function summarize(query = {}) {
  const filter = buildFilter(query);
  const stageExpressions = Object.entries(fulfillmentPipelineStageBlockers).map(([stage, blockers]) => ({
    $cond: [
      { $gt: [{ $size: { $setIntersection: [{ $ifNull: ['$blockingReasons', []] }, blockers] } }, 0] },
      stage,
      null,
    ],
  }));
  const [result = {}] = await FulfillmentPlan.aggregate([
    { $match: filter },
    ...liveOrderItemStages,
    {
      $facet: {
        total: [{ $count: 'count' }],
        byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        bySelectionMode: [{ $group: { _id: '$selectionMode', count: { $sum: 1 } } }],
        byBlockingReason: [
          { $unwind: '$blockingReasons' },
          { $group: { _id: '$blockingReasons', count: { $sum: 1 } } },
        ],
        byStage: [
          { $match: { status: fulfillmentPlanStatuses.BLOCKED } },
          {
            $project: {
              stages: {
                $filter: {
                  input: stageExpressions,
                  as: 'stage',
                  cond: { $ne: ['$$stage', null] },
                },
              },
            },
          },
          { $unwind: '$stages' },
          { $group: { _id: '$stages', count: { $sum: 1 } } },
        ],
      },
    },
  ]);

  const mapRows = (rows = []) => Object.fromEntries(
    rows.filter((row) => row._id !== null && row._id !== undefined).map((row) => [row._id, row.count || 0]),
  );

  return {
    total: result.total?.[0]?.count || 0,
    byStatus: mapRows(result.byStatus),
    bySelectionMode: mapRows(result.bySelectionMode),
    byBlockingReason: mapRows(result.byBlockingReason),
    byStage: mapRows(result.byStage),
  };
}

async function findVendorReferences(condition, { scope, limit }) {
  const plans = await FulfillmentPlan.find({ ...scope, $or: [
    { 'snapshot.vendor.code': condition }, { 'snapshot.vendorProduct.vendor.code': condition },
  ] }).select('orderId orderItemId snapshot.vendor.code snapshot.vendorProduct.vendor.code').limit(limit).lean();
  return plans.flatMap(({ orderId, orderItemId, snapshot }) =>
    [...new Set([snapshot.vendor?.code, snapshot.vendorProduct?.vendor?.code])]
      .filter(value => value && (limit ? condition.test(value) : condition.$in.includes(value)))
      .map(value => ({ orderId, orderItemId, value })));
}

module.exports = {
  findVendorReferences,
  listByOrder,
  updateSnapshot,
  buildFilter,
  findActiveByOrderItem: findByOrderItem,
  findByOrderItem,
  listByOrderItemIds,
  listByListingId,
  relinkPlansForCatalogMerge,
  listBlockedByListingAndProductType,
  listPsdRefreshTargetsByListingAndProductType,
  listBlockedOrderItemIdsForRuleScope,
  listUnmatched,
  rewriteSnapshotCostCenters,
  summarize,
  upsertActiveByOrderItem: upsertByOrderItem,
  upsertByOrderItem,
};
