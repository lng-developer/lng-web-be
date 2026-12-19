const { findFieldReferences, searchFilter, matchedValues } = require('../../../shared/utils/referenceSearch');
const { referenceFilter } = require('../../../shared/utils/batchSearch');
const ProductionTask = require('../models/productionTask.model');
const readLargePage = require('../../../shared/utils/readLargePage');
const shareInFlight = require('../../../shared/utils/shareInFlight');
const mongoose = require('mongoose');
const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');
const { escapeRegex, normalizeSearchTerm } = require('../../../shared/utils/search');
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');
const { productionQcStatuses, productionTaskStatuses } = require('../constants/production.constants');

const { BSON } = mongoose.mongo;
const pendingUrgencyTablePages = new Map();
const inputPath = 'customizationSnapshot.customerInputs';

function packCustomizationInputs(inputs) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return inputs;
  return packBsonFields(inputs, ['texts', 'options']);
}

function withCustomizationInputs(task, customerInputs) {
  return { ...task, customizationSnapshot: { ...task.customizationSnapshot, customerInputs } };
}

function readTask(task) {
  const inputs = task?.customizationSnapshot?.customerInputs;
  return inputs?._packedBson ? withCustomizationInputs(task, unpackBsonFields(inputs)) : task;
}

function writeTask(patch) {
  if (process.env.PRODUCTION_TASK_CUSTOMIZATION_PACKED_WRITE !== 'true') return patch;
  const inputs = patch.customizationSnapshot?.customerInputs;
  const stored = packCustomizationInputs(inputs);
  return stored === inputs ? patch : withCustomizationInputs(patch, stored);
}

const OUTPUT_UPLOADED_STATUSES = [
  productionTaskStatuses.QC_PENDING,
  productionTaskStatuses.QC_REJECTED,
  productionTaskStatuses.READY_TO_SEND_VENDOR,
  productionTaskStatuses.SENT_TO_VENDOR,
];

const DESIGN_OPEN_STATUSES = [
  productionTaskStatuses.BLOCKED,
  productionTaskStatuses.NEED_SCALE,
];
const DEFAULT_SORT = { updatedAt: -1 };
const SORT_FIELDS = new Set([
  'createdAt',
  'updatedAt',
  'assignedAt',
  'readyAt',
  'sentToVendorAt',
  'status',
  'scaleStatus',
  'qcStatus',
]);

function toObjectId(value) {
  if (!value) return value;
  if (value instanceof mongoose.Types.ObjectId) return value;
  if (typeof value === 'string' && mongoose.isValidObjectId(value)) {
    return new mongoose.Types.ObjectId(value);
  }
  return value;
}
const LIST_SELECT = [
  'designType',
  'designTypeSource',
  'orderId',
  'orderItemId',
  'orderSnapshot.status', 'orderSnapshot.caseStatus', 'orderSnapshot.addressValidationStatus',
  'orderSnapshot.orderedAt', 'orderSnapshot.shipByDate', 'orderSnapshot.assignedStaffId',
  'orderSnapshot.shippingService.level', 'orderSnapshot.shippingService.name',
  'orderSnapshot.shippingAddress.name', 'orderSnapshot.buyer.name',
  'orderItemSnapshot',
  'shopId',
  'fulfillmentPlanId',
  'listingVariantId',
  'listingSnapshot',
  'templateSnapshot',
  'customizationSnapshot',
  'vendorProductSnapshot',
  'vendorCostCenterSnapshot',
  'fulfillQty',
  'status',
  'scaleStatus',
  'qcStatus',
  'blockers',
  'fileChecks',
  'assignedDesignUserId',
  'assignedAt',
  'designNote',
  'csAssigneeId',
  'csAssignedBy',
  'csAssignedAt',
  'csStatus',
  'csNote',
  'qcBy',
  'readyAt',
  'sentToVendorAt',
  'vendorSubmissionId',
  'createdAt',
  'updatedAt',
].join(' ');

const listProjection = Object.fromEntries(LIST_SELECT.split(' ').map(field => [field, 1]));

const tableProjection = Object.fromEntries([
  '_id', 'orderId', 'orderSnapshot.orderedAt', 'orderSnapshot.shipByDate',
  'orderItemSnapshot.externalOrderId', 'orderItemSnapshot.salesChannelCode', 'orderItemSnapshot.sku',
  'shopId', 'status', 'qcStatus', 'designType', 'assignedDesignUserId', 'listingVariantId',
  'listingSnapshot.scaleDifficulty.level', 'createdAt', 'updatedAt',
].map(field => [field, 1]));

function addDateRange(filter, field, from, to) {
  if (!from && !to) return;
  filter[field] = {};
  if (from) filter[field].$gte = from;
  if (to) filter[field].$lte = to;
}

function parseSort(sort) {
  if (!sort) return DEFAULT_SORT;
  const parsed = {};
  String(sort).split(',').forEach((part) => {
    const value = part.trim();
    if (!value) return;
    const direction = value.startsWith('-') ? -1 : 1;
    const field = value.replace(/^-/, '');
    if (SORT_FIELDS.has(field)) parsed[field] = direction;
  });
  return { ...(Object.keys(parsed).length ? parsed : DEFAULT_SORT), _id: 1 };
}

async function findById(taskId) {
  return readTask(await ProductionTask.findById(taskId).lean());
}

async function findByOrderItem(orderItemId, { session } = {}) {
  const query = ProductionTask.findOne({ orderItemId });
  if (session) query.session(session);
  return readTask(await query.lean());
}

async function listByOrderItemIds(orderItemIds = []) {
  return (await ProductionTask.find({ orderItemId: { $in: orderItemIds } }).lean()).map(readTask);
}

async function listSummariesByOrderItemIds(orderItemIds = []) {
  return ProductionTask.find({ orderItemId: { $in: orderItemIds } })
    .select('orderId orderItemId fulfillmentPlanId orderSnapshot orderItemSnapshot shopId status scaleStatus qcStatus blockers fulfillQty assignedDesignUserId assignedAt designNote csAssigneeId csAssignedBy csAssignedAt csStatus csNote qcBy readyAt sentToVendorAt vendorSubmissionId vendorProductSnapshot vendorCostCenterSnapshot fileChecks createdAt updatedAt')
    .lean();
}

function sellerCodeRegex(value) {
  const sellerCode = normalizeSearchTerm(value);
  return sellerCode ? new RegExp(`^${escapeRegex(sellerCode)}(?:-|$)`, 'i') : null;
}

async function summarizeScaleFilesByListings(groups = [], { sellerCode, includeOrderCount = false, dateFrom, dateTo } = {}) {
  if (!groups.length || sellerCode === '') return [];
  const shops = new Map();
  for (const { asin, listings } of groups) {
    for (const { listingId, shopId } of listings) {
      const key = String(shopId);
      if (!shops.has(key)) shops.set(key, { shopId: toObjectId(shopId), listings: new Map() });
      const byId = shops.get(key).listings;
      if (!byId.has(String(listingId))) byId.set(String(listingId), asin);
    }
  }
  if (!shops.size) return [];
  const matches = [];
  const branches = [];
  for (const { shopId, listings } of shops.values()) {
    const ids = [...listings.keys()];
    matches.push({ shopId, $or: [
      { 'listingSnapshot.id': { $in: ids } },
      { 'listingSnapshot._id': { $in: [...ids, ...ids.filter(id => mongoose.isValidObjectId(id)).map(toObjectId)] } },
    ] });
    // If old snapshots contain both IDs, keep the first matching group in caller order.
    branches.push({ case: { $eq: ['$shopId', shopId] }, then: { $let: {
      vars: { ids: { $literal: ids } },
      in: { $let: {
        vars: { current: { $indexOfArray: ['$$ids', '$listingSnapshot.id'] },
          legacy: { $indexOfArray: ['$$ids', { $toString: '$listingSnapshot._id' }] } },
        in: { $arrayElemAt: [{ $literal: [...listings.values()] }, { $min: [
          { $cond: [{ $gte: ['$$current', 0] }, '$$current', ids.length] },
          { $cond: [{ $gte: ['$$legacy', 0] }, '$$legacy', ids.length] },
        ] }] },
      } },
    } } });
  }
  const hasAsset = (field) => ({ $ne: [{ $ifNull: [field, null] }, null] });
  const filter = {
    status: { $ne: productionTaskStatuses.CANCELLED },
    'orderSnapshot.status': { $ne: 'CANCELLED' },
    ...(sellerCode ? { 'orderItemSnapshot.sku': sellerCodeRegex(sellerCode) } : {}),
    $or: matches,
  };
  addDateRange(filter, 'createdAt', dateFrom && new Date(dateFrom), dateTo && new Date(dateTo));
  return ProductionTask.aggregate([
    { $match: filter },
    { $project: { scaleStatus: 1, ...(includeOrderCount ? { orderId: 1, orderItemId: 1 } : {}), asin: { $switch: { branches, default: null } }, checks: { $filter: {
      input: { $ifNull: ['$fileChecks', []] }, as: 'check', cond: { $and: [
        { $eq: ['$$check.sourceType', 'CUSTOMER_IMAGE'] },
        { $or: [{ $eq: ['$$check.required', true] }, hasAsset('$$check.inputAssetId'),
          hasAsset('$$check.outputAssetId'), { $in: ['$$check.scaleStatus', ['NEED_SCALE', 'SCALED']] }] },
      ] },
    } } } },
    { $set: {
      // shortcut: unknown output slots count as one minimum; use exact slots when checks are populated.
      requiredSlots: { $cond: [
        { $and: [{ $eq: [{ $size: '$checks' }, 0] }, { $eq: ['$scaleStatus', 'NEED_SCALE'] }] },
        1, { $size: '$checks' },
      ] },
      scaledSlots: { $size: { $filter: { input: '$checks', as: 'check',
        cond: { $and: [hasAsset('$$check.outputAssetId'), { $ne: ['$$check.qcStatus', 'REJECTED'] },
          { $not: [{ $in: ['QC_REJECTED', { $ifNull: ['$$check.blockers', []] }] }] }] },
      } } },
    } },
    { $group: { _id: '$asin', productionTaskCount: { $sum: 1 },
      ...(includeOrderCount ? {
        orderIds: { $addToSet: { $toString: '$orderId' } },
        orderItemIds: { $addToSet: { $toString: '$orderItemId' } },
        pendingOrderItemIds: { $addToSet: { $cond: [
          { $lt: ['$scaledSlots', '$requiredSlots'] }, { $toString: '$orderItemId' }, null,
        ] } },
      } : {}),
      totalFileCount: { $sum: '$requiredSlots' },
      scaledFileCount: { $sum: '$scaledSlots' },
    } },
    { $project: { _id: 0, asin: '$_id', productionTaskCount: 1, totalFileCount: 1, scaledFileCount: 1,
      ...(includeOrderCount ? {
        orderCount: { $size: { $setDifference: ['$orderIds', [null]] } },
        orderItemCount: { $size: { $setDifference: ['$orderItemIds', [null]] } },
        pendingOrderItemCount: { $size: { $setDifference: ['$pendingOrderItemIds', [null]] } },
      } : {}) } },
  ]);
}

function samplePsdBlockedTasks(limit) {
  return ProductionTask.find({ blockers: 'PSD_MISSING' })
    .select('orderItemId shopId blockers listingSnapshot.id listingSnapshot._id listingSnapshot.productImageUrl orderItemSnapshot.externalOrderId orderItemSnapshot.productImageUrl')
    .limit(limit).lean();
}

async function listPsdBlockedByListingIds(listingIds = []) {
  if (!listingIds.length) return [];
  const strings = listingIds.map(String);
  const mixed = [...strings, ...strings.filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id))];
  return ProductionTask.find({ blockers: 'PSD_MISSING', $or: [
    { 'listingSnapshot.id': { $in: strings } }, { 'listingSnapshot._id': { $in: mixed } },
  ] }).select('_id orderItemId shopId blockers orderItemSnapshot listingSnapshot').lean();
}

async function listPsdBlockedByListingId(listingId) {
  const listingObjectId = mongoose.Types.ObjectId.isValid(listingId)
    ? new mongoose.Types.ObjectId(listingId)
    : null;
  const listingMatches = [
    { 'listingSnapshot.id': String(listingId) },
    { 'listingSnapshot._id': String(listingId) },
  ];
  if (listingObjectId) listingMatches.push({ 'listingSnapshot._id': listingObjectId });

  return ProductionTask.find({
    blockers: 'PSD_MISSING',
    $or: listingMatches,
  })
    .select('_id orderItemId shopId blockers orderItemSnapshot')
    .lean();
}

async function listPsdBlockedByOrderItemIds(orderItemIds = []) {
  if (!orderItemIds.length) return [];
  return ProductionTask.find({
    blockers: 'PSD_MISSING',
    orderItemId: { $in: orderItemIds },
  })
    .select('_id orderItemId shopId blockers orderItemSnapshot listingSnapshot')
    .lean();
}

async function listPsdBlockedByExternalOrderId(externalOrderId) {
  const search = normalizeSearchTerm(externalOrderId);
  if (!search) return [];
  return ProductionTask.find({
    blockers: 'PSD_MISSING',
    'orderItemSnapshot.externalOrderId': new RegExp(escapeRegex(search), 'i'),
  })
    .select('_id orderItemId shopId blockers orderItemSnapshot listingSnapshot')
    .lean();
}

function findBatchReferences(search, { shopId, shopIds } = {}) {
  return findFieldReferences(search, {
    orderId: ['orderItemSnapshot.externalOrderId'],
    sku: ['orderItemSnapshot.sku', 'listingSnapshot.sku'],
    asin: ['orderItemSnapshot.asin', 'listingSnapshot.asin'],
    listingId: ['orderItemSnapshot.externalListingId', 'orderItemSnapshot.etsyListingId', 'listingSnapshot.etsyListingId', 'listingSnapshot.id'],
  }, (filter, paths, limit) => ProductionTask.find({
      ...filter, ...(shopId ? { shopId } : shopIds && { shopId: { $in: shopIds } }),
    }).select(['orderId', 'orderItemId', ...paths].join(' ')).limit(limit).lean());
}

function buildFilter(query = {}) {
  if (query.sellerOrderItemIds && !query.sellerOrderItemIds.length) return { _id: null };
  const filter = {};
  if (query.designType) filter.designType = query.designType === 'UNCLASSIFIED' ? null : query.designType;
  const andClauses = [];
  if (query.sellerOrderItemIds) andClauses.push({ orderItemId: { $in: query.sellerOrderItemIds.map(id => new mongoose.Types.ObjectId(String(id))) } });
  if (query.qcTeamAccountIds) {
    const accountIds = query.qcTeamAccountIds.map((id) => new mongoose.Types.ObjectId(String(id)));
    andClauses.push({ $or: [
      ...(query.allowNonQcTasks ? [{ qcStatus: { $nin: ['PENDING', 'PASSED', 'REJECTED'] } }] : []),
      { assignedDesignUserId: { $in: accountIds } },
      { csAssigneeId: { $in: accountIds } },
      { 'fileChecks.outputWorkerId': { $in: accountIds } },
      ...(query.qcReadShopIds?.length ? [{ shopId: {
        $in: query.qcReadShopIds.map((id) => new mongoose.Types.ObjectId(String(id))),
      } }] : []),
    ] });
  }
  if (query.status) {
    if (Array.isArray(query.status)) {
      filter.status = { $in: query.status };
    } else if (typeof query.status === 'string' && query.status.includes(',')) {
      filter.status = { $in: query.status.split(',').map((s) => s.trim()) };
    } else {
      filter.status = query.status;
    }
  }
  if (query.scaleStatus) {
    if (Array.isArray(query.scaleStatus)) {
      filter.scaleStatus = { $in: query.scaleStatus };
    } else if (typeof query.scaleStatus === 'string' && query.scaleStatus.includes(',')) {
      filter.scaleStatus = { $in: query.scaleStatus.split(',').map((s) => s.trim()) };
    } else {
      filter.scaleStatus = query.scaleStatus;
    }
  }
  if (query.qcStatus) {
    if (Array.isArray(query.qcStatus)) {
      filter.qcStatus = { $in: query.qcStatus };
    } else if (typeof query.qcStatus === 'string' && query.qcStatus.includes(',')) {
      filter.qcStatus = { $in: query.qcStatus.split(',').map((s) => s.trim()) };
    } else {
      filter.qcStatus = query.qcStatus;
    }
  }
  if (query.scaleQueueOnly) {
    const scaleQueueStatuses = [productionTaskStatuses.NEED_SCALE, productionTaskStatuses.QC_REJECTED];
    filter.status = scaleQueueStatuses.includes(query.status) ? query.status : { $in: scaleQueueStatuses };
  }
  if (query.qcQueueOnly) {
    filter.qcStatus = productionQcStatuses.PENDING;
    if (!filter.status) filter.status = { $ne: productionTaskStatuses.CANCELLED };
  }
  if (query.view === 'QC') {
    if (!filter.status) filter.status = { $ne: productionTaskStatuses.CANCELLED };
    if (!query.qcStatus && !query.status) {
      filter.qcStatus = {
        $in: [
          productionQcStatuses.PENDING,
          productionQcStatuses.PASSED,
          productionQcStatuses.REJECTED,
        ],
      };
    }
  }
  if (query.view === 'SCALE' && !query.status && query.designType !== 'CUSTOM_IMAGE') {
    filter.status = {
      $in: [
        productionTaskStatuses.NEED_SCALE,
        productionTaskStatuses.QC_REJECTED,
        productionTaskStatuses.QC_PENDING,
        productionTaskStatuses.READY_TO_SEND_VENDOR,
        productionTaskStatuses.SENT_TO_VENDOR,
        productionTaskStatuses.BLOCKED,
      ],
    };
  }
  if (query.salesChannelCode) filter['orderItemSnapshot.salesChannelCode'] = query.salesChannelCode;
  const hasOutput = { outputAssetId: { $exists: true, $ne: null } };
  if (query.fileOutput === 'MISSING') {
    andClauses.push({ fileChecks: { $not: { $elemMatch: hasOutput } } });
  }
  if (query.fileOutput === 'PRESENT' || query.fileQcStatus || query.outputAssetIds) {
    andClauses.push({
      fileChecks: {
        $elemMatch: {
          ...hasOutput,
          ...(query.outputAssetIds ? { outputAssetId: { $in: query.outputAssetIds.map(toObjectId) } } : {}),
          ...(query.fileQcStatus ? { qcStatus: query.fileQcStatus } : {}),
        },
      },
    });
  }
  if (query.psdReadyOnly === true) {
    andClauses.push({
      fileChecks: {
        $elemMatch: {
          sourceType: 'PSD_TEMPLATE',
          inputAssetId: { $exists: true, $ne: null },
        },
      },
    });
  }
  if (query.listingVariantIds) filter.listingVariantId = { $in: query.listingVariantIds.map(toObjectId) };
  if (query.blocker) filter.blockers = query.blocker;
  if (query.readyForScale === true) {
    filter.vendorProductSnapshot = { $ne: null };
    filter.vendorCostCenterSnapshot = { $ne: null };
    filter['orderSnapshot.addressValidationStatus'] = { $in: ['VALID', 'OVERRIDDEN'] };
    andClauses.push(
      { $or: [{ blockers: { $size: 0 } }, { blockers: { $exists: false } }] },
      { fileChecks: { $elemMatch: { sourceType: 'PSD_TEMPLATE', inputAssetId: { $ne: null } } } },
    );
  }
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds && query.shopIds.length) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.sellerCode) {
    const regex = sellerCodeRegex(query.sellerCode);
    if (regex) filter['orderItemSnapshot.sku'] = regex;
  }
  if (query.tab === 'ADDRESS_INVALID') filter['orderSnapshot.addressValidationStatus'] = 'INVALID';
  if (query.tab === 'FAILED') {
    andClauses.push({ $or: [
      { status: productionTaskStatuses.QC_REJECTED },
      { status: productionTaskStatuses.CANCELLED },
      { qcStatus: 'REJECTED' },
      { blockers: 'QC_REJECTED' },
    ] });
  }
  if (Object.prototype.hasOwnProperty.call(query, 'assignedDesignUserId')) {
    filter.assignedDesignUserId = toObjectId(query.assignedDesignUserId);
  }
  if (query.assignedDesignUserIds && query.assignedDesignUserIds.length) {
    andClauses.push({ assignedDesignUserId: {
      $in: [
        ...query.assignedDesignUserIds.map(toObjectId),
        ...(query.includeUnassignedDesignUser ? [null] : []),
      ],
    } });
  }
  if (query.qcBy) filter.qcBy = toObjectId(query.qcBy);
  if (Object.prototype.hasOwnProperty.call(query, 'csAssigneeId')) {
    filter.csAssigneeId = toObjectId(query.csAssigneeId);
  }
  if (query.csUnassigned === true) filter.csAssigneeId = null;
  if (query.csStatus) filter.csStatus = query.csStatus;
  addDateRange(filter, 'createdAt', query.dateFrom, query.dateTo);
  addDateRange(filter, 'assignedAt', query.assignedAtFrom, query.assignedAtTo);
  addDateRange(filter, 'readyAt', query.readyAtFrom, query.readyAtTo);
  if (query.designAssignmentStatus === 'UNASSIGNED') {
    filter.assignedDesignUserId = null;
  }
  if (query.designAssignmentStatus === 'ASSIGNED') {
    if (!Object.prototype.hasOwnProperty.call(filter, 'assignedDesignUserId')) {
      filter.assignedDesignUserId = { $ne: null };
    }
    if (!filter.status) filter.status = { $in: DESIGN_OPEN_STATUSES };
  }
  if (query.designAssignmentStatus === 'OUTPUT_UPLOADED' && !filter.status) {
    filter.status = { $in: OUTPUT_UPLOADED_STATUSES };
  }

  if (query.batchSearch) andClauses.push(searchFilter(query));
  const search = normalizeSearchTerm(query.search, { maxLength: 255 });
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    andClauses.push({ $or: [
      ...(query.searchReferences ? [referenceFilter(query.searchReferences)] : []),
      { 'orderItemSnapshot.externalOrderId': regex },
      { 'orderItemSnapshot.externalItemId': regex },
      { 'orderItemSnapshot.sku': regex },
      { 'orderItemSnapshot.asin': regex },
      { 'orderItemSnapshot.etsyListingId': regex },
      { 'orderItemSnapshot.externalListingId': regex },
      { 'listingSnapshot.asin': regex },
      { 'listingSnapshot.etsyListingId': regex },
      { 'listingSnapshot.id': regex },
      { 'orderItemSnapshot.title': regex },
      { 'listingSnapshot.sku': regex },
      { 'listingSnapshot.title': regex },
      { 'listingSnapshot.code': regex },
      { 'templateSnapshot.code': regex },
      { 'templateSnapshot.name': regex },
      { 'vendorProductSnapshot.code': regex },
      { 'vendorProductSnapshot.name': regex },
      { 'vendorCostCenterSnapshot.code': regex },
      { 'vendorCostCenterSnapshot.name': regex },
    ] });
  }

  if (andClauses.length === 1) Object.assign(filter, andClauses[0]);
  if (andClauses.length > 1) filter.$and = andClauses;

  return filter;
}

function mapCountRows(rows = []) {
  return (rows || []).reduce((result, row) => {
    if (row && row._id !== null && row._id !== undefined) result[row._id] = row.count || 0;
    return result;
  }, {});
}

function urgencyPipeline(filter, skip, limit, projection) {
  return [
    { $match: filter },
    ...(projection ? [{ $project: projection }] : []),
    { $set: {
      queueClosed: { $cond: [{ $in: ['$status', ['SENT_TO_VENDOR', 'CANCELLED']] }, 1, 0] },
      queueDeadline: { $ifNull: ['$orderSnapshot.shipByDate', new Date('9999-12-31T00:00:00Z')] },
      queueOrderedAt: { $ifNull: ['$orderSnapshot.orderedAt', '$createdAt'] },
    } },
    { $sort: { queueClosed: 1, queueDeadline: 1, queueOrderedAt: 1, _id: 1 } },
    { $skip: skip },
    { $limit: limit },
    { $unset: ['queueClosed', 'queueDeadline', 'queueOrderedAt'] },
  ];
}

async function list(query = {}, options) {
  const filter = buildFilter(query);
  if (!query.batchSearch) return readList(query, filter, options);
  const [page, matches] = await Promise.all([
    readList(query, filter, options),
    ProductionTask.find(filter).select('orderId orderItemId').lean(),
  ]);
  return { ...page, batchMatched: matchedValues(query, matches) };
}

async function readList(query, filter, { maxLimit = 100 } = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 50, maxLimit });
  const table = query.projection === 'table';
  const skip = getPaginationOffset({ page, limit });
  if (table && query.sort === 'urgency') {
    const key = BSON.EJSON.stringify({ filter, page, limit });
    return shareInFlight(pendingUrgencyTablePages, key, async () => {
      const [items, total] = await Promise.all([
        ProductionTask.aggregate(urgencyPipeline(filter, skip, limit, tableProjection)),
        ProductionTask.countDocuments(filter),
      ]);
      return toPaginatedResult({ items, total, page, limit });
    });
  }
  function readPage() {
    if (query.sort !== 'urgency') {
      const sorted = (fields = table ? tableProjection : LIST_SELECT) => ProductionTask.find(filter)
        .select(fields).sort(parseSort(query.sort)).skip(skip).limit(limit).lean();
      if (table) return sorted();
      return readLargePage(limit, sorted, ids => ProductionTask.find({ $and: [filter, { _id: { $in: ids } }] })
        .select(LIST_SELECT).lean());
    }
    return readLargePage(limit,
      (fields = listProjection) => ProductionTask.aggregate([
        ...urgencyPipeline(filter, skip, limit), { $project: fields },
      ]),
      ids => ProductionTask.aggregate([{ $match: filter }, { $match: { _id: { $in: ids } } }, { $project: listProjection }]));
  }
  const [items, total] = await Promise.all([readPage(), ProductionTask.countDocuments(filter)]);

  return toPaginatedResult({ items: table ? items : items.map(readTask), total, page, limit });
}

async function summarize(query = {}) {
  const filter = buildFilter(query);
  const [facetResult = {}] = await ProductionTask.aggregate([
      { $match: filter },
      {
        $facet: {
          totals: [{
            $group: {
              _id: null,
              total: { $sum: 1 },
              unassigned: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$assignedDesignUserId', null] }, null] }, 1, 0] } },
              assigned: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$assignedDesignUserId', null] }, null] }, 1, 0] } },
              blocked: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.BLOCKED] }, 1, 0] } },
              needScale: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.NEED_SCALE] }, 1, 0] } },
              qcPending: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.QC_PENDING] }, 1, 0] } },
              scaleQueue: { $sum: { $cond: [{ $in: ['$status', [productionTaskStatuses.NEED_SCALE, productionTaskStatuses.QC_REJECTED]] }, 1, 0] } },
              qcQueue: {
                $sum: {
                  $cond: [{
                    $and: [
                      { $ne: ['$status', productionTaskStatuses.CANCELLED] },
                      { $eq: ['$qcStatus', productionQcStatuses.PENDING] },
                    ],
                  }, 1, 0],
                },
              },
              readyToSendVendor: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.READY_TO_SEND_VENDOR] }, 1, 0] } },
              sentToVendor: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.SENT_TO_VENDOR] }, 1, 0] } },
              cancelled: { $sum: { $cond: [{ $eq: ['$status', productionTaskStatuses.CANCELLED] }, 1, 0] } },
              addressInvalid: { $sum: { $cond: [{ $eq: ['$orderSnapshot.addressValidationStatus', 'INVALID'] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $or: [
                { $eq: ['$status', productionTaskStatuses.QC_REJECTED] },
                { $eq: ['$status', productionTaskStatuses.CANCELLED] },
                { $eq: ['$qcStatus', 'REJECTED'] },
                { $in: ['QC_REJECTED', { $ifNull: ['$blockers', []] }] },
              ] }, 1, 0] } },
              csUnassigned: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$csAssigneeId', null] }, null] }, 1, 0] } },
              csAssigned: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$csAssigneeId', null] }, null] }, 1, 0] } },
            },
          }],
          blockers: [
            { $unwind: '$blockers' },
            { $group: { _id: '$blockers', count: { $sum: 1 } } },
          ],
          scaleStatuses: [
            { $group: { _id: '$scaleStatus', count: { $sum: 1 } } },
          ],
          qcStatuses: [
            { $group: { _id: '$qcStatus', count: { $sum: 1 } } },
          ],
          assignmentStatuses: [
            {
              $project: {
                assignmentStatus: {
                  $cond: [
                    { $in: ['$status', OUTPUT_UPLOADED_STATUSES] },
                    'OUTPUT_UPLOADED',
                    { $cond: [{ $eq: ['$assignedDesignUserId', null] }, 'UNASSIGNED', 'ASSIGNED'] },
                  ],
                },
              },
            },
            { $group: { _id: '$assignmentStatus', count: { $sum: 1 } } },
          ],
          csStatuses: [
            { $group: { _id: { $ifNull: ['$csStatus', 'UNASSIGNED'] }, count: { $sum: 1 } } },
          ],
          salesChannels: [
            { $group: { _id: '$orderItemSnapshot.salesChannelCode', count: { $sum: 1 } } },
          ],
        },
      },
    ]);
  const totals = facetResult.totals?.[0] || {};

  return {
    total: totals.total || 0,
    unassigned: totals.unassigned || 0,
    assigned: totals.assigned || 0,
    blocked: totals.blocked || 0,
    needScale: totals.needScale || 0,
    qcPending: totals.qcPending || 0,
    qcRejected: mapCountRows(facetResult.qcStatuses).REJECTED || 0,
    scaleQueue: totals.scaleQueue || 0,
    qcQueue: totals.qcQueue || 0,
    readyToSendVendor: totals.readyToSendVendor || 0,
    sentToVendor: totals.sentToVendor || 0,
    cancelled: totals.cancelled || 0,
    addressInvalid: totals.addressInvalid || 0,
    failed: totals.failed || 0,
    csUnassigned: totals.csUnassigned || 0,
    csAssigned: totals.csAssigned || 0,
    byScaleStatus: mapCountRows(facetResult.scaleStatuses),
    byQcStatus: mapCountRows(facetResult.qcStatuses),
    byAssignmentStatus: mapCountRows(facetResult.assignmentStatuses),
    byCsStatus: mapCountRows(facetResult.csStatuses),
    bySalesChannelCode: mapCountRows(facetResult.salesChannels),
    blockers: mapCountRows(facetResult.blockers),
  };
}

function psdReadyExpression() {
  return {
    $gt: [{
      $size: {
        $filter: {
          input: { $ifNull: ['$fileChecks', []] },
          as: 'fileCheck',
          cond: {
            $and: [
              { $eq: ['$$fileCheck.sourceType', 'PSD_TEMPLATE'] },
              { $ne: [{ $ifNull: ['$$fileCheck.inputAssetId', null] }, null] },
            ],
          },
        },
      },
    }, 0],
  };
}

async function summarizeQueueCounts(query = {}) {
  const filter = buildFilter(query);
  const psdReady = psdReadyExpression();
  const scaleDesignType = query.designType === 'CUSTOM_IMAGE' ? 'CUSTOM_IMAGE' : 'NORMAL';
  const orderKeyExpr = {
    $ifNull: [
      '$orderItemSnapshot.externalOrderId',
      { $ifNull: ['$orderSnapshot.id', { $toString: '$orderId' }] },
    ],
  };
  const [result = {}] = await ProductionTask.aggregate([
    { $match: filter },
    {
      $group: {
        _id: orderKeyExpr,
        hasBlocked: { $max: { $cond: [{ $eq: ['$status', productionTaskStatuses.BLOCKED] }, 1, 0] } },
        hasScaleQueue: {
          $max: {
            $cond: [{
              $and: [
                psdReady,
                { $eq: ['$designType', scaleDesignType] },
                { $in: ['$status', [productionTaskStatuses.NEED_SCALE, productionTaskStatuses.QC_REJECTED]] },
              ],
            }, 1, 0],
          },
        },
        hasUnassigned: { $max: { $cond: [{ $and: [
          { $eq: [{ $ifNull: ['$assignedDesignUserId', null] }, null] },
          { $in: ['$status', ['NEED_SCALE', 'QC_REJECTED']] },
        ] }, 1, 0] } },
        hasNeedScale: {
          $max: {
            $cond: [{
              $and: [
                psdReady,
                { $eq: ['$designType', scaleDesignType] },
                { $eq: ['$status', productionTaskStatuses.NEED_SCALE] },
              ],
            }, 1, 0],
          },
        },
        hasQcRejected: {
          $max: {
            $cond: [{
              $and: [
                psdReady,
                { $eq: ['$designType', scaleDesignType] },
                { $eq: ['$status', productionTaskStatuses.QC_REJECTED] },
              ],
            }, 1, 0],
          },
        },
        hasQcPending: {
          $max: {
            $cond: [{ $eq: ['$status', productionTaskStatuses.QC_PENDING] }, 1, 0],
          },
        },
        hasUnclassified: {
          $max: {
            $cond: [{
              $and: [
                psdReady,
                { $eq: [{ $ifNull: ['$designType', null] }, null] },
                { $in: ['$status', [productionTaskStatuses.NEED_SCALE, productionTaskStatuses.QC_REJECTED]] },
              ],
            }, 1, 0],
          },
        },
        hasQcQueue: {
          $max: {
            $cond: [{
              $and: [
                psdReady,
                { $ne: ['$status', productionTaskStatuses.CANCELLED] },
                { $eq: ['$qcStatus', productionQcStatuses.PENDING] },
              ],
            }, 1, 0],
          },
        },
        hasReady: { $max: { $cond: [{ $eq: ['$status', productionTaskStatuses.READY_TO_SEND_VENDOR] }, 1, 0] } },
        hasSent: { $max: { $cond: [{ $eq: ['$status', productionTaskStatuses.SENT_TO_VENDOR] }, 1, 0] } },
        hasCancelled: { $max: { $cond: [{ $eq: ['$status', productionTaskStatuses.CANCELLED] }, 1, 0] } },
      },
    },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        blocked: { $sum: '$hasBlocked' },
        scaleQueue: { $sum: '$hasScaleQueue' },
        unassigned: { $sum: '$hasUnassigned' },
        needScale: { $sum: '$hasNeedScale' },
        qcRejected: { $sum: '$hasQcRejected' },
        qcPending: { $sum: '$hasQcPending' },
        unclassified: { $sum: '$hasUnclassified' },
        qcQueue: { $sum: '$hasQcQueue' },
        ready: { $sum: '$hasReady' },
        sent: { $sum: '$hasSent' },
        cancelled: { $sum: '$hasCancelled' },
      },
    },
  ]);
  return {
    total: result.total || 0,
    blocked: result.blocked || 0,
    scaleQueue: result.scaleQueue || 0,
    unassigned: result.unassigned || 0,
    needScale: result.needScale || 0,
    qcRejected: result.qcRejected || 0,
    qcPending: result.qcPending || 0,
    qcQueue: result.qcQueue || 0,
    ready: result.ready || 0,
    sent: result.sent || 0,
    cancelled: result.cancelled || 0,
    unclassified: result.unclassified || 0,
  };
}

async function listForExport(query = {}) {
  const filter = buildFilter(query);
  const limit = Math.min(Number(query.limit || 1000), 5000);
  const tasks = await (query.sort === 'urgency'
    ? ProductionTask.aggregate(urgencyPipeline(filter, 0, limit))
    : ProductionTask.find(filter).sort(parseSort(query.sort)).limit(limit).lean());
  return tasks.map(readTask);
}

async function upsertByOrderItem(orderItemId, payload, { session } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    { orderItemId },
    { $set: writeTask(payload) },
    {
      upsert: true,
      returnDocument: 'after',
      runValidators: true,
      setDefaultsOnInsert: true,
      session,
    },
  ).lean());
}

async function cancelTask(taskId, { session, allowSentToVendor = false, patch = {} } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    {
      _id: taskId,
      ...(allowSentToVendor ? {} : { status: { $ne: productionTaskStatuses.SENT_TO_VENDOR } }),
    },
    {
      $set: {
        status: productionTaskStatuses.CANCELLED,
        'orderSnapshot.status': 'CANCELLED',
        ...writeTask(patch),
      },
    },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

async function updateById(taskId, patch, { session } = {}) {
  return readTask(await ProductionTask.findByIdAndUpdate(
    taskId,
    { $set: writeTask(patch) },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

async function upsertByOrderItemWithResult(
  orderItemId, payload, { session, setOnInsert = {} } = {},
) {
  const result = await ProductionTask.findOneAndUpdate(
    { orderItemId },
    { $set: writeTask(payload), $setOnInsert: writeTask(setOnInsert) },
    {
      upsert: true,
      returnDocument: 'after',
      runValidators: true,
      setDefaultsOnInsert: true,
      includeResultMetadata: true,
      session,
    },
  ).lean();
  return { task: readTask(result.value), created: !result.lastErrorObject?.updatedExisting };
}

async function updateByIdIf(taskId, filter, patch, { session } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    { _id: taskId, ...filter },
    { $set: writeTask(patch) },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

async function updateScaledOutputIfMutable(taskId, patch, { session } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    {
      _id: taskId,
      status: {
        $nin: [
          productionTaskStatuses.READY_TO_SEND_VENDOR,
          productionTaskStatuses.SENT_TO_VENDOR,
          productionTaskStatuses.CANCELLED,
        ],
      },
      qcStatus: { $ne: 'PASSED' },
    },
    { $set: patch },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

function mutableScaleFilter(taskId) {
  return {
    _id: taskId,
    status: {
      $nin: [
        productionTaskStatuses.READY_TO_SEND_VENDOR,
        productionTaskStatuses.SENT_TO_VENDOR,
        productionTaskStatuses.CANCELLED,
      ],
    },
    qcStatus: { $ne: 'PASSED' },
  };
}

async function appendFileCheckIfMutable(taskId, fileCheck, { session, assignedDesignUserId } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    { ...mutableScaleFilter(taskId), 'fileChecks.slotKey': { $ne: fileCheck.slotKey },
      ...(assignedDesignUserId ? { assignedDesignUserId } : {}),
    },
    { $push: { fileChecks: fileCheck } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

async function updateFileCheckOutputIfMutable(
  taskId, fileCheckId, expected, patch, { session, assignedDesignUserId } = {},
) {
  return readTask(await ProductionTask.findOneAndUpdate(
    {
      ...mutableScaleFilter(taskId),
      ...(assignedDesignUserId ? { assignedDesignUserId } : {}),
      fileChecks: { $elemMatch: { _id: fileCheckId, ...expected } },
    },
    {
      $set: Object.fromEntries(
        Object.entries(patch).map(([key, value]) => [`fileChecks.$[check].${key}`, value]),
      ),
    },
    {
      arrayFilters: [{ 'check._id': fileCheckId }],
      returnDocument: 'after',
      runValidators: true,
      session,
    },
  ).lean());
}

async function updateOrderAddressSnapshot(orderId, order = {}) {
  return ProductionTask.updateMany(
    { orderId },
    {
      $set: {
        'orderSnapshot.addressValidationStatus': order.addressValidationStatus || null,
        'orderSnapshot.shippingAddress': order.shippingAddress || null,
      },
    },
  );
}

async function listQcPassedForWorkScore(limit) {
  const tasks = await ProductionTask.find({ qcStatus: productionQcStatuses.PASSED }).sort({ _id: 1 }).limit(limit).lean();
  return tasks.map(readTask);
}

async function listByOrderId(orderId) {
  const tasks = await ProductionTask.find({ orderId }).sort({ createdAt: 1, _id: 1 }).lean();
  return tasks.map(readTask);
}

function findAssignedTaskReferencingInputAsset(assetId, assignedDesignUserId) {
  return ProductionTask.findOne({
    assignedDesignUserId,
    $or: [
      { 'fileChecks.inputAssetId': assetId },
      { 'listingSnapshot.psdTemplateAssetId': assetId },
      { 'customizationSnapshot.customerInputs.images.assetId': assetId },
      { 'customizationSnapshot.imageAssets.assetId': assetId },
    ],
  }).select('_id').lean();
}

function findSellerTaskReferencingAsset(assetId, orderItemIds) {
  return ProductionTask.findOne({ orderItemId: { $in: orderItemIds }, $or: [
    { 'fileChecks.inputAssetId': assetId }, { 'fileChecks.outputAssetId': assetId },
    { 'listingSnapshot.psdTemplateAssetId': assetId },
    { 'customizationSnapshot.customerInputs.images.assetId': assetId },
    { 'customizationSnapshot.imageAssets.assetId': assetId },
  ] }).select('_id').lean();
}

async function removeFileCheck(taskId, fileCheckId) {
  return readTask(await ProductionTask.findByIdAndUpdate(
    taskId,
    { $pull: { fileChecks: { _id: fileCheckId, outputAssetId: null } } },
    { returnDocument: 'after' },
  ).lean());
}

async function removeFileCheckIfMutable(taskId, fileCheckId, { session } = {}) {
  return readTask(await ProductionTask.findOneAndUpdate(
    {
      ...mutableScaleFilter(taskId),
      fileChecks: { $elemMatch: { _id: fileCheckId } },
    },
    { $pull: { fileChecks: { _id: fileCheckId } } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

async function rewriteCustomizationInputs({ mode, dryRun = true, limit = 0 }) {
  if (!['pack', 'inline'].includes(mode)) throw new Error('Customization rewrite mode must be pack or inline');
  const pack = mode === 'pack';
  const filter = {
    [`${inputPath}._packedBson`]: { $exists: !pack },
    ...(pack && { $or: ['texts', 'options'].map((key) => ({ [`${inputPath}.${key}`]: { $exists: true } })) }),
  };
  const rows = ProductionTask.find(filter).select(`updatedAt ${inputPath}`).sort({ _id: 1 }).limit(limit).lean()
    .cursor({ batchSize: 50 });
  const result = { scanned: 0, eligible: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  for await (const row of rows) {
    result.scanned += 1;
    const before = row.customizationSnapshot.customerInputs;
    const after = pack ? packCustomizationInputs(before) : unpackBsonFields(before);
    if (after === before) continue;
    result.eligible += 1;
    result.beforeBytes += BSON.calculateObjectSize(before);
    result.afterBytes += BSON.calculateObjectSize(after);
    if (dryRun) continue;

    const saved = await ProductionTask.collection.updateOne({
      _id: row._id, updatedAt: row.updatedAt ?? null, [inputPath]: { $eq: before },
    }, { $set: { [inputPath]: after } });
    result.written += saved.modifiedCount;
    result.conflicts += 1 - saved.modifiedCount;
  }
  return result;
}

async function syncListingDisplayImage(listingId, productImageUrl) {
  return ProductionTask.updateMany(
    { 'listingSnapshot.id': String(listingId) },
    { $set: { 'listingSnapshot.productImageUrl': productImageUrl, 'orderItemSnapshot.productImageUrl': productImageUrl } },
  );
}

// Production disables autoIndex. Build only the sparse pending-job index.
async function ensureQcDispatchIndex() {
  await ProductionTask.collection.createIndex({ 'qcDispatch.dueAt': 1 }, { sparse: true });
}

async function claimQcDispatch(now, leaseUntil, claimId) {
  return ProductionTask.findOneAndUpdate({ 'qcDispatch.dueAt': { $lte: now } }, {
    $set: { 'qcDispatch.dueAt': leaseUntil, 'qcDispatch.claimId': claimId },
    $inc: { 'qcDispatch.attempts': 1 },
  }, { sort: { 'qcDispatch.dueAt': 1 }, returnDocument: 'after', timestamps: false })
    .select('_id shopId status qcStatus qcBy qcDispatch').lean();
}

function finishQcDispatch(taskId, claimId, retryAt) {
  const update = retryAt
    ? { $set: { 'qcDispatch.dueAt': retryAt }, $unset: { 'qcDispatch.claimId': 1 } }
    : { $unset: { qcDispatch: 1 } };
  return ProductionTask.updateOne({ _id: taskId, 'qcDispatch.claimId': claimId }, update, { timestamps: false });
}

module.exports = {
  findBatchReferences,
  ensureQcDispatchIndex,
  claimQcDispatch,
  finishQcDispatch,
  syncListingDisplayImage,
  summarizeScaleFilesByListings,
  findSellerTaskReferencingAsset,
  findAssignedTaskReferencingInputAsset,
  findById,
  findByOrderItem,
  list,
  listForExport,
  listQcPassedForWorkScore,
  listByOrderId,
  listPsdBlockedByListingId,
  listPsdBlockedByListingIds,
  samplePsdBlockedTasks,
  listPsdBlockedByOrderItemIds,
  listPsdBlockedByExternalOrderId,
  listByOrderItemIds,
  listSummariesByOrderItemIds,
  summarize,
  summarizeQueueCounts,
  cancelTask,
  updateById,
  updateByIdIf,
  appendFileCheckIfMutable,
  removeFileCheck,
  removeFileCheckIfMutable,
  rewriteCustomizationInputs,
  updateFileCheckOutputIfMutable,
  updateScaledOutputIfMutable,
  updateOrderAddressSnapshot,
  upsertByOrderItem,
  upsertByOrderItemWithResult,
};
