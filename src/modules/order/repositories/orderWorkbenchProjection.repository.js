const { hydrateVersionedPage, versionedPageKeyFields } = require('../../../shared/utils/readLargePage');
const mongoose = require('mongoose');
const OrderWorkbenchProjection = require('../models/orderWorkbenchProjection.model');
const { externalOrderIdFilter } = require('./externalOrderIdFilter');
const { trackingSlaPageStages } = require('./orderSortStages');
const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const { mapPackedRecords } = require('../../../shared/utils/packedBson');
const { rewriteStoredFields } = require('../../../shared/utils/rewriteStoredFields');
const { detailFields, packedGroups, packWorkbenchItem, unpackWorkbenchItem, compactWorkbenchItem, compactWritesEnabled } = require('../utils/workbenchItemStorage');
const {
  activeOrderStatuses, addressValidationStatuses, caseStatuses, costCenterStatuses, orderItemStatuses, orderListTabs, orderStatuses, paymentStatuses,
} = require('../constants/orderStatuses');

const ITEM_STATUS_BY_TAB = Object.freeze({
  [orderListTabs.NEEDS_CUSTOMIZATION]: orderItemStatuses.CUSTOMIZATION_PENDING,
  [orderListTabs.NEEDS_MAPPING]: orderItemStatuses.MAPPING_PENDING,
  [orderListTabs.READY_FOR_PRODUCTION]: orderItemStatuses.NEED_PRODUCTION,
  [orderListTabs.SENT_TO_VENDOR]: orderItemStatuses.SENT_TO_VENDOR,
  [orderListTabs.TRACKING_PENDING]: orderItemStatuses.TRACKING_PENDING,
});
const NEW_ORDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const SORT_FIELDS = new Set(['orderedAt', 'shipByDate', 'externalOrderId', 'status', 'salesChannelCode', 'marketplaceCode', 'createdAt', 'updatedAt']);

function newOrderCutoff() {
  return new Date(Date.now() - NEW_ORDER_WINDOW_MS);
}

function applyNewOrderWindow(filter) {
  const cutoff = newOrderCutoff();
  const existing = filter.orderedAt || {};
  const existingLowerBound = existing.$gte ? new Date(existing.$gte) : null;
  filter.orderedAt = {
    ...existing,
    $gte: existingLowerBound && existingLowerBound > cutoff ? existingLowerBound : cutoff,
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeStatusFilter(filter, statuses) {
  const allowed = Array.isArray(statuses) ? statuses : [statuses];
  if (!filter.status) {
    filter.status = allowed.length === 1 ? allowed[0] : { $in: allowed };
    return;
  }
  const current = filter.status.$in || [filter.status];
  const intersection = current.filter((status) => allowed.includes(status));
  filter.status = intersection.length === 1 ? intersection[0] : { $in: intersection };
}

function toDate(value) {
  if (!value) return value;
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed;
}

function buildFilter(query = {}) {
  const filter = {};
  if (query.recordId) filter.orderId = toObjectId(query.recordId);
  else if (query.recordIds?.length) filter.orderId = { $in: query.recordIds.map(toObjectId) };
  const directFields = ['shopId', 'status', 'salesChannelCode', 'marketplaceCode', 'externalAccountId', 'costCenterStatus', 'psdStatus', 'addressValidationStatus', 'caseStatus'];
  directFields.forEach((field) => {
    const source = field === 'externalAccountId' ? query.seller : query[field];
    if (source) filter[field] = source;
  });
  if (query.shopIds?.length) filter.shopId = { $in: query.shopIds };
  if (query.assignedStaffIds?.length) filter.assignedStaffIds = { $in: query.assignedStaffIds };
  if (query.orderId) filter.externalOrderId = externalOrderIdFilter(query.orderId);
  [['dateFrom', 'dateTo', 'orderedAt'], ['createdAtFrom', 'createdAtTo', 'sourceCreatedAt'], ['shipByDateFrom', 'shipByDateTo', 'shipByDate']]
    .forEach(([from, to, field]) => {
      if (!query[from] && !query[to]) return;
      filter[field] = {
        ...(query[from] ? { $gte: toDate(query[from]) } : {}),
        ...(query[to] ? { $lte: toDate(query[to]) } : {}),
      };
    });
  return filter;
}

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function buildSummaryFilter(query = {}) {
  const filter = buildFilter(query);
  if (filter.shopId) {
    filter.shopId = Array.isArray(filter.shopId.$in)
      ? { $in: filter.shopId.$in.map(toObjectId) }
      : toObjectId(filter.shopId);
  }
  if (filter.assignedStaffIds?.$in) {
    filter.assignedStaffIds = { $in: filter.assignedStaffIds.$in.map(toObjectId) };
  }
  return filter;
}

function emptyTabCounts() {
  return Object.fromEntries(Object.values(orderListTabs).map((tabName) => [tabName, 0]));
}

function tabCountGroupStage() {
  const cutoff = newOrderCutoff();
  const hasItemStatus = (status) => ({ $in: [status, '$items.item.status'] });
  const notCancelled = { $ne: ['$status', orderStatuses.CANCELLED] };
  return {
    _id: null,
    [orderListTabs.ALL]: { $sum: 1 },
    [orderListTabs.NEW_ORDER]: {
      $sum: { $cond: [{ $and: [{ $gte: ['$orderedAt', cutoff] }, notCancelled] }, 1, 0] },
    },
    [orderListTabs.NO_COST_CENTER]: {
      $sum: {
        $cond: [
          {
            $and: [
              { $in: ['$costCenterStatus', [costCenterStatuses.MISSING, null]] },
              notCancelled,
            ],
          },
          1,
          0,
        ],
      },
    },
    [orderListTabs.NO_PSD]: {
      $sum: { $cond: [{ $and: [{ $eq: ['$hasCurrentPsd', false] }, notCancelled] }, 1, 0] },
    },
    [orderListTabs.ADDRESS_ISSUE]: {
      $sum: {
        $cond: [
          {
            $and: [
              { $not: [{ $in: ['$addressValidationStatus', [addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN]] }] },
              notCancelled,
            ],
          },
          1,
          0,
        ],
      },
    },
    [orderListTabs.NEEDS_CUSTOMIZATION]: {
      $sum: { $cond: [{ $and: [hasItemStatus(orderItemStatuses.CUSTOMIZATION_PENDING), notCancelled] }, 1, 0] },
    },
    [orderListTabs.NEEDS_MAPPING]: {
      $sum: { $cond: [{ $and: [hasItemStatus(orderItemStatuses.MAPPING_PENDING), notCancelled] }, 1, 0] },
    },
    [orderListTabs.READY_FOR_PRODUCTION]: {
      $sum: { $cond: [{ $and: [hasItemStatus(orderItemStatuses.NEED_PRODUCTION), notCancelled] }, 1, 0] },
    },
    [orderListTabs.SENT_TO_VENDOR]: {
      $sum: { $cond: [{ $and: [hasItemStatus(orderItemStatuses.SENT_TO_VENDOR), notCancelled] }, 1, 0] },
    },
    [orderListTabs.TRACKING_PENDING]: {
      $sum: { $cond: [{ $and: [hasItemStatus(orderItemStatuses.TRACKING_PENDING), notCancelled] }, 1, 0] },
    },
    [orderListTabs.PAYMENT_PENDING]: {
      $sum: { $cond: [{ $and: [{ $eq: ['$paymentStatus', paymentStatuses.PENDING] }, notCancelled] }, 1, 0] },
    },
    [orderListTabs.IN_PROGRESS]: {
      $sum: { $cond: [{ $in: ['$status', [orderStatuses.PROCESSING, orderStatuses.ON_HOLD, orderStatuses.PARTIALLY_SHIPPED]] }, 1, 0] },
    },
    [orderListTabs.SHIPPED]: {
      $sum: { $cond: [{ $and: [{ $eq: ['$status', orderStatuses.SHIPPED] }, { $eq: ['$deliveredAt', null] }] }, 1, 0] },
    },
    [orderListTabs.DELIVERED]: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$deliveredAt', null] }, null] }, 1, 0] } },
    [orderListTabs.CANCELLED]: { $sum: { $cond: [{ $eq: ['$status', orderStatuses.CANCELLED] }, 1, 0] } },
    [orderListTabs.OPEN_CASE]: { $sum: { $cond: [{ $eq: ['$caseStatus', caseStatuses.OPEN] }, 1, 0] } },
  };
}

function applyTabFilter(filter, tab = orderListTabs.ALL) {
  const next = { ...filter };
  if (tab === orderListTabs.NEW_ORDER) {
    applyNewOrderWindow(next);
    mergeStatusFilter(next, activeOrderStatuses);
  }
  if (tab === orderListTabs.NO_COST_CENTER) {
    next.costCenterStatus = { $in: [costCenterStatuses.MISSING, null] };
    mergeStatusFilter(next, activeOrderStatuses);
  }
  if (tab === orderListTabs.NO_PSD) {
    next.hasCurrentPsd = false;
    mergeStatusFilter(next, activeOrderStatuses);
  }
  if (tab === orderListTabs.ADDRESS_ISSUE) {
    next.addressValidationStatus = { $nin: [addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN] };
    mergeStatusFilter(next, activeOrderStatuses);
  }
  if (tab === orderListTabs.PAYMENT_PENDING) {
    next.paymentStatus = paymentStatuses.PENDING;
    mergeStatusFilter(next, activeOrderStatuses);
  }
  if (tab === orderListTabs.IN_PROGRESS) mergeStatusFilter(next, [orderStatuses.PROCESSING, orderStatuses.ON_HOLD, orderStatuses.PARTIALLY_SHIPPED]);
  if (tab === orderListTabs.SHIPPED) { mergeStatusFilter(next, orderStatuses.SHIPPED); next.deliveredAt = null; }
  if (tab === orderListTabs.DELIVERED) next.deliveredAt = { $exists: true, $ne: null };
  if (tab === orderListTabs.CANCELLED) mergeStatusFilter(next, orderStatuses.CANCELLED);
  if (tab === orderListTabs.OPEN_CASE) next.caseStatus = caseStatuses.OPEN;
  const itemStatus = ITEM_STATUS_BY_TAB[tab];
  if (itemStatus) {
    next['items.item.status'] = itemStatus;
    mergeStatusFilter(next, activeOrderStatuses);
  }
  return next;
}

function addAndClause(filter, clause) {
  if (!filter.$and) filter.$and = [];
  filter.$and.push(clause);
}

function applyStageFilter(filter, stage) {
  if (!stage) return filter;
  const s = String(stage).toUpperCase();

  switch (s) {
    case 'TRACKING_PENDING':
      filter['items.item.status'] = 'TRACKING_PENDING';
      break;
    case 'READY_FOR_SCALE':
      addAndClause(filter, {
        $or: [
          { 'items.production.scaleStatus': 'NEED_SCALE' },
          { 'items.item.status': 'NEED_PRODUCTION' },
        ],
      });
      break;
    case 'IN_SCALE':
      filter['items.production.scaleStatus'] = 'NEED_SCALE';
      filter['items.production.assignedDesignUserId'] = { $ne: null };
      break;
    case 'QC_PENDING':
      filter['items.production.qcStatus'] = 'PENDING';
      break;
    case 'QC_REJECTED':
      addAndClause(filter, {
        $or: [
          { 'items.production.qcStatus': 'REJECTED' },
          { 'items.production.productionStatus': 'QC_REJECTED' },
        ],
      });
      break;
    case 'READY_TO_SEND_VENDOR':
      addAndClause(filter, {
        $or: [
          { 'items.item.status': 'READY_TO_SEND_VENDOR' },
          { 'items.production.productionStatus': 'READY_TO_SEND_VENDOR' },
        ],
      });
      break;
    case 'SENT_TO_VENDOR':
      addAndClause(filter, {
        $or: [
          { 'items.item.status': 'SENT_TO_VENDOR' },
          { 'items.production.productionStatus': 'SENT_TO_VENDOR' },
        ],
      });
      break;
    case 'SHIPPED':
      addAndClause(filter, {
        $or: [
          { status: 'SHIPPED' },
          { 'items.item.status': 'SHIPPED' },
        ],
      });
      break;
    case 'DELIVERED':
      filter.deliveredAt = { $exists: true, $ne: null };
      break;
    case 'CANCELLED':
      addAndClause(filter, {
        $or: [
          { status: 'CANCELLED' },
          { 'items.item.status': 'CANCELLED' },
        ],
      });
      break;
    case 'OPEN_CASE':
      filter.caseStatus = 'OPEN';
      break;
    case 'NEED_ADDRESS':
      filter.addressValidationStatus = { $nin: [addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN] };
      mergeStatusFilter(filter, activeOrderStatuses);
      break;
    case 'NEED_PSD':
      filter.hasCurrentPsd = false;
      mergeStatusFilter(filter, activeOrderStatuses);
      break;
    default:
      filter['items.item.status'] = s;
      break;
  }
  return filter;
}

function appendSearchFilters(filter, { search, employeeCode, vendorId } = {}) {
  if (search) {
    const regex = { $regex: escapeRegex(search), $options: 'i' };
    filter.$or = [
      { externalOrderId: regex }, { 'order.buyer.name': regex }, { 'order.buyer.emailMasked': regex },
      { 'items.item.sku': regex }, { 'items.item.asin': regex }, { 'items.item.title': regex },
    ];
  }
  if (employeeCode) filter['items.item.sku'] = { $regex: `^${escapeRegex(employeeCode)}-`, $options: 'i' };
  if (vendorId) {
    filter.$and = [...(filter.$and || []), { $or: [
      { 'items.fulfillmentPlan.vendor.id': String(vendorId) },
      { 'items.fulfillmentPlan.vendorProduct.vendor.id': String(vendorId) },
    ] }];
  }
}

function parseSort(sort) {
  if (!sort) return { orderedAt: -1, _id: -1 };
  const parsed = {};
  String(sort).split(',').forEach((part) => {
    const value = part.trim();
    const field = value.replace(/^-/, '');
    if (SORT_FIELDS.has(field)) {
      const projectionField = field === 'createdAt' ? 'sourceCreatedAt' : field === 'updatedAt' ? 'sourceUpdatedAt' : field;
      parsed[projectionField] = value.startsWith('-') ? -1 : 1;
    }
  });
  return { ...(Object.keys(parsed).length ? parsed : { orderedAt: -1 }), _id: 1 };
}

function withSession(options = {}) {
  return options.session ? { session: options.session } : {};
}

async function upsertBase(projection, options = {}) {
  if (options.preserveEnrichment) {
    const { items, ...base } = projection;
    delete base.case;
    delete base.hasCurrentPsd;
    // Merge on the server so concurrent enrichment patches are not overwritten by an import.
    const fields = Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { $literal: value }]));
    fields.orderId = { $literal: toObjectId(projection.orderId) };
    fields.shopId = { $literal: toObjectId(projection.shopId) };
    fields.hasCurrentPsd = { $ifNull: ['$hasCurrentPsd', false] };
    fields.items = { $map: {
      input: { $literal: items.map(entry => ({ ...entry, orderItemId: toObjectId(entry.orderItemId) })) }, as: 'incoming',
      in: { $mergeObjects: ['$$incoming', { $ifNull: [{ $arrayElemAt: [{ $filter: {
        input: { $ifNull: ['$items', []] }, as: 'existing', cond: { $eq: ['$$existing.orderItemId', '$$incoming.orderItemId'] },
      } }, 0] }, {}] }, { item: '$$incoming.item' }] },
    } };
    return OrderWorkbenchProjection.findOneAndUpdate(
      { orderId: projection.orderId }, [{ $set: fields }],
      { upsert: true, returnDocument: 'after', updatePipeline: true, ...withSession(options) },
    ).lean();
  }
  return OrderWorkbenchProjection.findOneAndUpdate(
    { orderId: projection.orderId },
    { $set: projection },
    { upsert: true, returnDocument: 'after', runValidators: true, ...withSession(options) },
  ).lean();
}

async function setOrderFields(orderId, patch, options = {}) {
  const fields = Object.fromEntries(Object.entries(patch || {}).map(([key, value]) => [key, value]));
  if (!Object.keys(fields).length) return null;
  return OrderWorkbenchProjection.findOneAndUpdate(
    { orderId },
    { $set: fields },
    { returnDocument: 'after', runValidators: true, ...withSession(options) },
  ).lean();
}

async function setItemFields(orderId, orderItemId, patch, options = {}) {
  const fields = Object.fromEntries(Object.entries(patch || {}).map(([key, value]) => [`items.$[item].${key}`, value]));
  if (!Object.keys(fields).length) return null;
  return OrderWorkbenchProjection.findOneAndUpdate(
    { orderId },
    { $set: fields },
    {
      arrayFilters: [{ 'item.orderItemId': orderItemId, ...(options.expectedListingImageUrl ? { 'item.item.listingImageUrl': options.expectedListingImageUrl } : {}) }],
      returnDocument: 'after',
      runValidators: true,
      ...withSession(options),
    },
  ).lean();
}

async function createBase(projection, options = {}) {
  return OrderWorkbenchProjection.findOneAndUpdate(
    { orderId: projection.orderId },
    { $setOnInsert: projection },
    { upsert: true, returnDocument: 'after', runValidators: true, ...withSession(options) },
  ).lean();
}

async function findByOrderId(orderId) {
  return OrderWorkbenchProjection.findOne({ orderId }).lean();
}

async function setListingImageByListingId(listingId, productImageUrl) {
  if (!listingId) return { modifiedCount: 0 };
  const normalizedListingId = toObjectId(listingId);
  return OrderWorkbenchProjection.updateMany(
    { 'items.item.listingId': normalizedListingId },
    [{
      $set: {
        items: {
          $map: {
            input: '$items',
            as: 'entry',
            in: {
              $cond: [
                { $eq: ['$$entry.item.listingId', normalizedListingId] },
                {
                  $mergeObjects: [
                    '$$entry',
                    {
                      listing: {
                        $mergeObjects: [
                          { $ifNull: ['$$entry.listing', {}] },
                          { productImageUrl: { $literal: productImageUrl } },
                        ],
                      },
                    },
                  ],
                },
                '$$entry',
              ],
            },
          },
        },
      },
    }],
    {
      runValidators: true,
      updatePipeline: true,
    },
  );
}

async function setListingPsdTemplateAssetByListingId(listingId, defaultPsdTemplateAssetId) {
  if (!listingId) return { modifiedCount: 0 };
  const normalizedListingId = toObjectId(listingId);
  return OrderWorkbenchProjection.updateMany(
    { 'items.item.listingId': normalizedListingId },
    [{
      $set: {
        items: {
          $map: {
            input: '$items',
            as: 'entry',
            in: {
              $cond: [
                { $eq: ['$$entry.item.listingId', normalizedListingId] },
                {
                  $mergeObjects: [
                    '$$entry',
                    {
                      listing: {
                        $mergeObjects: [
                          { $ifNull: ['$$entry.listing', {}] },
                          { defaultPsdTemplateAssetId: { $literal: defaultPsdTemplateAssetId || null } },
                        ],
                      },
                    },
                  ],
                },
                '$$entry',
              ],
            },
          },
        },
      },
    }],
    {
      runValidators: true,
      updatePipeline: true,
    },
  );
}

async function setListingVariantPsdById(variantId, psdTemplateAssetId, psdReadiness) {
  if (!variantId) return { modifiedCount: 0 };
  const normalizedVariantId = toObjectId(variantId);
  return OrderWorkbenchProjection.updateMany(
    {
      $or: [
        { 'items.listingVariant.id': String(variantId) },
        { 'items.listingVariant._id': normalizedVariantId },
      ],
    },
    [{
      $set: {
        items: {
          $map: {
            input: '$items',
            as: 'entry',
            in: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$$entry.listingVariant.id', String(variantId)] },
                    { $eq: ['$$entry.listingVariant._id', normalizedVariantId] },
                  ],
                },
                {
                  $mergeObjects: [
                    '$$entry',
                    {
                      listingVariant: {
                        $mergeObjects: [
                          { $ifNull: ['$$entry.listingVariant', {}] },
                          {
                            psdTemplateAssetId: { $literal: psdTemplateAssetId || null },
                            psdReadiness: { $literal: psdReadiness || null },
                          },
                        ],
                      },
                    },
                  ],
                },
                '$$entry',
              ],
            },
          },
        },
      },
    }],
    {
      runValidators: true,
      updatePipeline: true,
    },
  );
}

// Packed legacy groups must be decoded to reproduce the workflow stage and cost.
const tableFields = Object.fromEntries([
  'case.firstDetectedAt','case.createdAt','case.reasonCode','case.blocking',
  'order.openCaseCount','order.blockingCaseCount','order.hasBlockingCase','order.hasOrderLevelBlock','order.blockingOrderItemIds',
  'shop', 'case.title', 'order._id', 'order.id', 'order.externalOrderId', 'order.createdAt', 'order.orderedAt',
  'order.shipByDate', 'order.status', 'order.buyer.name', 'order.currency', 'order.shopId',
  'order.addressValidationStatus', 'order.shippingService.name', 'order.shippingService.level', 'order.caseStatus',
  'items.item._id', 'items.item.id', 'items.item.status', 'items.item.sku', 'items.item.price',
  'items.item.customizationRawSummary.hasCustomization', 'items.customization.required',
  'items.customization.status', 'items.customization._packedBson', 'items.fulfillmentPlan.status',
  'items.fulfillmentPlan.vendorProduct.id', 'items.fulfillmentPlan.vendorProduct._id',
  'items.fulfillmentPlan.vendorCostCenter.id', 'items.fulfillmentPlan.vendorCostCenter._id',
  'items.fulfillmentPlan.costEstimate', 'items.fulfillmentPlan.checks.internalTemplate.ok',
  'items.fulfillmentPlan._packedBson', 'items.listing.psdReadiness.effectivePsdAssetId',
  'items.listing.psdTemplateAssetId', 'items.listing.defaultPsdTemplateAssetId',
  'items.production.status', 'items.production.productionStatus', 'items.production.qcStatus',
  'items.production.assignedDesignUserId', 'items.production.scaleStatus', 'items.production.blockers',
  'items.production.fileChecks.slotKey', 'items.production.fileChecks.inputAssetId', 'items.production._packedBson',
  'items.tracking.status', 'items.tracking._packedBson', 'updatedAt',
].map(path => [path, 1]));

async function readTrackingSlaPage(filter, direction, offset, limit, projection) {
  const pipeline = [
    { $match: filter },
    ...trackingSlaPageStages({ direction, itemStatusPath: '$items.item.status', offset, limit }),
  ];
  const page = () => OrderWorkbenchProjection.aggregate([
    ...pipeline, ...(projection ? [{ $project: projection }] : []),
  ]);
  if (!projection || limit < 50 || limit > 100 || process.env.MONGO_PAGE_READ_STRATEGY === 'direct') return page();

  const keys = await OrderWorkbenchProjection.aggregate([...pipeline, { $project: versionedPageKeyFields }]);
  const items = await hydrateVersionedPage(keys, match => OrderWorkbenchProjection.find({
    ...filter, ...match,
  }, projection).lean(), { largeBatchCount: 10 });
  return items || page();
}

async function readSortedPage(filter, sortFields, offset, limit, projection) {
  const find = (criteria, fields = projection) => fields
    ? OrderWorkbenchProjection.find(criteria, fields)
    : OrderWorkbenchProjection.find(criteria);
  const page = fields => find(filter, fields).sort(sortFields).skip(offset).limit(limit).lean();
  if (projection || process.env.MONGO_PAGE_READ_STRATEGY === 'direct' || limit < 10 || limit > 100) return page();
  const { BSON } = mongoose.mongo;
  const keys = await page(versionedPageKeyFields);
  if (!keys.length) return [];
  if (keys.some(key => !(key.updatedAt instanceof Date))) return page();
  const version = JSON.stringify(keys.map(row => [String(row._id), row.updatedAt.getTime(), row.signature]));
  const previous = pageCache.get(version);
  if (previous) return BSON.deserialize(previous.data).items;

  // Match the versions actually selected, even if a write races the hydration query.
  const items = await hydrateVersionedPage(keys, match => find({ ...filter, ...match }).lean());
  if (!items) return page();
  if (!pageCache.has(version) && BSON.calculateObjectSize({ items }) <= pageCacheBudget / 4) {
    const data = BSON.serialize({ items });
    const size = data.length + Buffer.byteLength(version);
    while (pageCacheBytes + size > pageCacheBudget) removeCachedPage(pageCache.keys().next().value);
    pageCache.set(version, { data, size });
    pageCacheBytes += size;
  }
  return items;
}

// Keep authorized page membership and ordering live. Bound memory per API process.
const pageCache = new Map();
const pageCacheBudget = 8 * 1024 * 1024;
let pageCacheBytes = 0;
function removeCachedPage(key) {
  pageCacheBytes -= pageCache.get(key).size;
  pageCache.delete(key);
}

async function findPage({ view, page = 1, limit = 20, tab = orderListTabs.ALL, sort, search, employeeCode, vendorId, stage, itemStatus, ...query } = {}) {
  const filter = applyTabFilter(buildSummaryFilter(query), tab);
  applyStageFilter(filter, stage || itemStatus);
  appendSearchFilters(filter, { search, employeeCode, vendorId });
  const sortFields = parseSort(sort);
  const offset = getPaginationOffset({ page, limit });
  const projection = view === 'table' ? tableFields : undefined;
  const [items, [counts]] = await Promise.all([
    sortFields.shipByDate
      ? readTrackingSlaPage(filter, sortFields.shipByDate, offset, limit, projection)
      : readSortedPage(filter, sortFields, offset, limit, projection),
    OrderWorkbenchProjection.aggregate([
      { $match: filter },
      {
        $project: {
          count: {
            $sum: {
              $map: {
                input: { $ifNull: ['$items', []] },
                as: 'entry',
                in: { $ifNull: ['$$entry.item.quantity', 1] },
              },
            },
          },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          totalItems: { $sum: '$count' },
        },
      },
    ]),
  ]);
  return {
    ...toPaginatedResult({ items, total: counts?.total ?? 0, page, limit }),
    totalItems: counts?.totalItems ?? 0,
  };
}

async function countByTabs({ search, employeeCode, vendorId, stage, itemStatus, ...query } = {}) {
  const filter = buildSummaryFilter(query);
  applyStageFilter(filter, stage || itemStatus);
  appendSearchFilters(filter, { search, employeeCode, vendorId });
  const [result = {}] = await OrderWorkbenchProjection.aggregate([
    { $match: filter },
    { $group: tabCountGroupStage() },
    { $project: { _id: 0 } },
  ]);
  return { ...emptyTabCounts(), ...result };
}

function rewriteProjectionStorage({ mode, ...options }) {
  if (mode === 'inline' && options.dryRun === false && compactWritesEnabled()) {
    throw new Error('Disable compact Workbench writes before restoring inline storage');
  }
  const compact = mode === 'compact';
  const paths = mode === 'pack'
    ? Object.entries(detailFields).flatMap(([group, fields]) =>
      fields.map(field => ({ [`items.${group}.${field}`]: { $exists: true } })))
    : packedGroups.map(group => ({ [`items.${group}._packedBson`]: { $exists: true } }));
  const transformItem = compact ? compactWorkbenchItem : mode === 'pack' ? packWorkbenchItem : unpackWorkbenchItem;
  return rewriteStoredFields(OrderWorkbenchProjection.collection, {
    ...options,
    mode: compact ? 'pack' : mode,
    filter: compact ? { 'items.0': { $exists: true } } : { $or: paths },
    fields: ['items'],
    transform(row) {
      const items = mapPackedRecords(row.items, transformItem);
      return items === row.items ? row : { ...row, items };
    },
  });
}

module.exports = {
  rewriteProjectionStorage,
  buildFilter,
  countByTabs,
  findPage,
  findByOrderId,
  caseDetails(orderIds) {
    return OrderWorkbenchProjection.find({orderId:{$in:orderIds}},
      'orderId shopId items.orderItemId items.item.sku items.fulfillmentPlan').lean();
  },
  createBase,
  upsertBase,
  setOrderFields,
  setItemFields,
  setListingImageByListingId,
  setListingPsdTemplateAssetByListingId,
  setListingVariantPsdById,
};
