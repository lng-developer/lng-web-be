const { findFieldReferences, searchFilter, matchedValues } = require('../../../shared/utils/referenceSearch');
const Shipment = require('../models/shipment.model');
const mongoose = require('mongoose');
const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');
const { hydratePage } = require('../../../shared/utils/readLargePage');
const { escapeRegex } = require('../../../shared/utils/search');
const { shipmentStatuses, AMAZON_TRACKING_NUMBER_PATTERN, AMAZON_SHIPPING_SERVICES, SUPPORTED_TRACKING_PROVIDERS } = require('../constants/shipment.constants');

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

const searchFields = {
  tracking: ['trackingNumber'],
  vendor: ['vendorExternalOrderId', 'vendorOrderCode', 'vendorOrderReference'],
  orderId: ['externalOrderId'],
};

function findBatchReferences(search, { shopId, shopIds, bySubmission = false } = {}) {
  const recordKey = bySubmission ? 'vendorSubmissionId' : '_id';
  return findFieldReferences(search, searchFields, (filter, paths, limit) =>
    Shipment.find({
      ...filter, ...(shopId ? { shopId } : shopIds && { shopId: { $in: shopIds } }),
    }).select([recordKey, 'orderId', 'orderItemId', ...paths].join(' ')).limit(limit).lean(), recordKey);
}

function buildFilter(query = {}) {
  const filter = {};
  if (query.sellerOrderItemIds) filter.$and = [{ orderItemId: { $in: query.sellerOrderItemIds.map(toObjectId) } }];
  if (query.searchReferences) filter.$and = [...(filter.$and || []), searchFilter(query)];
  if (query.id) filter._id = toObjectId(query.id);
  if (query.status) filter.status = query.status;
  if (query.provider) filter.provider = String(query.provider).trim().toUpperCase();
  if (query.marketplaceConfirmationStatus) filter.marketplaceConfirmationStatus = query.marketplaceConfirmationStatus;
  if (query.vendorSubmissionId) filter.vendorSubmissionId = toObjectId(query.vendorSubmissionId);
  if (query.orderId) filter.orderId = toObjectId(query.orderId);
  if (query.orderItemId) filter.orderItemId = toObjectId(query.orderItemId);
  if (query.orderItemIds && query.orderItemIds.length) filter.orderItemId = { $in: query.orderItemIds.map(toObjectId) };
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds && query.shopIds.length) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.externalOrderId) filter.externalOrderId = new RegExp(escapeRegex(String(query.externalOrderId).trim()), 'i');
  if (query.vendorExternalOrderId) {
    const term = new RegExp(escapeRegex(String(query.vendorExternalOrderId).trim()), 'i');
    filter.$and = [...(filter.$and || []), { $or: [
      { vendorExternalOrderId: term }, { vendorOrderCode: term }, { vendorOrderReference: term },
    ] }];
  }
  if (query.trackingNumber) filter.trackingNumber = new RegExp(escapeRegex(String(query.trackingNumber).trim()), 'i');
  if (query.carrier) filter.carrier = new RegExp(`^${escapeRegex(String(query.carrier).trim())}$`, 'i');
  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) filter.createdAt.$gte = new Date(query.dateFrom);
    if (query.dateTo) {
      filter.createdAt.$lte = new Date(
        typeof query.dateTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.dateTo)
          ? `${query.dateTo}T23:59:59.999Z`
          : query.dateTo,
      );
    }
  }
  return filter;
}

function withTrackingWrite(mutate) {
  return Shipment.db.transaction(mutate);
}

async function create(payload, session) {
  const prior = await Shipment.findOne({ orderItemId: payload.orderItemId, vendorRematched: true,
    marketplaceConfirmationStatus: 'CONFIRMED' }, '_id', { session }).lean();
  const shipment = await new Shipment(prior ? { ...payload, trackingChanged: true } : payload).save({ session });
  return shipment.toObject();
}

async function findById(shipmentId) {
  return Shipment.findById(shipmentId).lean();
}

async function findActiveByVendorSubmission(vendorSubmissionId, session) {
  const query = Shipment.findOne({ vendorSubmissionId });
  return (session ? query.session(session) : query).lean();
}

async function findByOrderItem(orderItemId) {
  return Shipment.findOne({ orderItemId, vendorRematched: { $ne: true } }).sort({ updatedAt: -1 }).lean();
}

async function hasTrackedShipment(orderItemId) {
  return Boolean(await Shipment.findOne({ orderItemId, trackingNumber: /\S/ }).select('_id').lean());
}

async function listByOrderItemIds(orderItemIds = []) {
  return Shipment.find({
    orderItemId: { $in: orderItemIds },
    status: { $ne: shipmentStatuses.CANCELLED },
  }).lean();
}

const marketplaceServicePatterns = Object.keys(AMAZON_SHIPPING_SERVICES)
  .map(service => new RegExp('^' + escapeRegex(service) + '$', 'i'));

function validMarketplaceTrackingFields() {
  return {
    $or: [
      { vendorShipMethod: { $in: marketplaceServicePatterns } },
      { vendorShipMethod: null, carrier: { $in: marketplaceServicePatterns } },
    ],
    trackingNumber: AMAZON_TRACKING_NUMBER_PATTERN,
    reportedShippedAt: { $type: 'date', $lte: new Date() },
  };
}

function pendingMarketplaceTrackingFilter(shopId) {
  return {
    shopId: toObjectId(shopId),
    status: shipmentStatuses.SHIPPED,
    trackingNumber: { $type: 'string', $ne: '' },
    marketplaceConfirmationStatus: { $in: ['PENDING', 'FAILED'] },
  };
}

async function findReadyForMarketplaceUpload(shopId, { limit = 100 } = {}) {
  return Shipment.find({
    ...pendingMarketplaceTrackingFilter(shopId),
    ...validMarketplaceTrackingFields(),
  })
    .sort({ shippedAt: 1 })
    .limit(limit)
    .lean();
}

const amazonTrackingIdentityFields = ['orderItemId', 'externalOrderId'];
const amazonTrackingDetailFields = [
  'orderId', 'shopId', 'status', 'carrier', 'trackingNumber', 'provider', 'reportedShippedAt', 'observedDispatchedAt',
  'vendorShipMethod', 'vendorShipDate', 'shippedAt', 'marketplaceConfirmationStatus', 'marketplaceConfirmedAt', 'marketplaceSubmissionId', 'trackingChanged',
];
const amazonTrackingFields = [...amazonTrackingIdentityFields, ...amazonTrackingDetailFields].join(' ');
const amazonTrackingPendingProjection = Object.fromEntries([
  ...amazonTrackingIdentityFields.map(field => [field, 1]),
  ...amazonTrackingDetailFields.map(field => [
    field, { $cond: [{ $eq: ['$marketplaceConfirmationStatus', 'CONFIRMED'] }, '$$REMOVE', `$${field}`] },
  ]),
]);

async function findShippedByShop(shopId, {
  limit = 200, pendingMarketplaceOnly = false, confirmedIdentityOnly = false, shipmentIds, parallelPreview = false,
} = {}) {
  const direction = pendingMarketplaceOnly ? 1 : -1;
  const filter = {
    shopId: toObjectId(shopId),
    status: shipmentStatuses.SHIPPED,
    ...(shipmentIds ? { _id: { $in: shipmentIds.map(toObjectId) } } : {}),
    ...(pendingMarketplaceOnly ? { marketplaceConfirmationStatus: { $in: [null, '', 'PENDING', 'FAILED'] } } : {}),
  };
  if (parallelPreview && limit === 0 && !confirmedIdentityOnly && process.env.MONGO_PAGE_READ_STRATEGY !== 'direct') {
    const keys = await Shipment.find(filter, '_id updatedAt').sort({ shippedAt: direction, _id: direction }).lean();
    if (!keys.length) return [];
    if (keys.length > 250 && keys.every(key => key.updatedAt instanceof Date)) {
      const rows = await hydratePage(keys, ids => Shipment.find(
        { ...filter, _id: { $in: ids } }, `${amazonTrackingFields} updatedAt`,
      ).lean().batchSize(ids.length));
      if (rows) return rows;
    }
  }
  const query = Shipment.find(filter, confirmedIdentityOnly ? amazonTrackingPendingProjection : amazonTrackingFields)
    .sort({ shippedAt: direction, _id: direction })
    .limit(limit)
    .lean();
  if (!confirmedIdentityOnly) return query;
  const shipments = await query.batchSize(2500);
  for (const shipment of shipments) {
    // This query matches SHIPPED, so only the compact confirmed rows omit status.
    if (shipment.status === undefined) shipment.marketplaceConfirmationStatus = 'CONFIRMED';
  }
  return shipments;
}


const amazonPreviewRowLimit = 200;
const amazonPreviewFields = Object.fromEntries(amazonTrackingFields.split(' ').map(field => [field, 1]));
const previewConfirmed = { $eq: ['$marketplaceConfirmationStatus', 'CONFIRMED'] };
const previewPending = { $ne: ['$marketplaceConfirmationStatus', 'CONFIRMED'] };
const hasPreviewParent = { $ne: ['$previewParentId', null] };
const previewOrderPresent = { $ne: ['$previewOrderId', ''] };

function amazonPreviewScope(shopId, orderItemCollection) {
  return [
    { $match: { shopId: toObjectId(shopId), status: shipmentStatuses.SHIPPED } },
    { $set: { previewItemId: { $convert: {
      input: '$orderItemId', to: 'objectId', onError: '$orderItemId', onNull: null,
    } } } },
    { $lookup: {
      from: orderItemCollection,
      localField: 'previewItemId',
      foreignField: '_id',
      as: 'previewItem',
    } },
    { $set: { previewParentId: { $ifNull: [
      { $arrayElemAt: [{ $filter: {
        input: '$previewItem.replacementOfOrderItemId',
        as: 'parent',
        // Preserve the original match for both scalar and legacy array values.
        cond: { $eq: [{ $size: { $setIntersection: [
          { $cond: [{ $isArray: '$$parent' }, '$$parent', ['$$parent']] },
          [null, ''],
        ] } }, 0] },
      } }, 0] },
      null,
    ] } } },
    { $unset: 'previewItem' },
  ];
}

async function findAmazonPendingPreviewCandidates(shopId, orderItemCollection) {
  const [preview] = await Shipment.aggregate([
    ...amazonPreviewScope(shopId, orderItemCollection),
    { $facet: {
      size: [{ $count: 'shipments' }],
      rows: [
        { $match: { $expr: { $or: [previewPending, hasPreviewParent] } } },
        { $sort: { shippedAt: -1, _id: -1 } },
        { $limit: amazonPreviewRowLimit + 1 },
        { $project: { ...amazonPreviewFields, previewParentId: 1 } },
      ],
    } },
  ]);
  if (preview.rows.length > amazonPreviewRowLimit) return null;
  return { rows: preview.rows, totalShipments: preview.size[0]?.shipments || 0 };
}

async function summarizeAmazonPendingPreview(shopId, { orderItemCollection, replacements, pendingOrderIds }) {
  const branches = replacements.map(({ _id, orderItemId, previewParentId, externalOrderId }) => ({
    case: { $and: [
      { $eq: ['$_id', _id] },
      { $eq: ['$previewItemId', toObjectId(orderItemId)] },
      { $eq: ['$previewParentId', previewParentId] },
    ] },
    then: { $literal: externalOrderId },
  }));
  const flag = condition => ({ $cond: [condition, 1, 0] });
  const [preview] = await Shipment.aggregate([
    ...amazonPreviewScope(shopId, orderItemCollection),
    { $set: { previewOriginalOrderId: branches.length ? { $switch: { branches, default: null } } : null } },
    { $set: {
      previewOrderId: { $ifNull: ['$previewOriginalOrderId', '$externalOrderId', ''] },
      previewVerified: { $and: [
        { $eq: [{ $ne: ['$previewOriginalOrderId', null] }, hasPreviewParent] },
        { $in: [{ $type: '$externalOrderId' }, ['string', 'missing', 'null']] },
      ] },
    } },
    { $facet: {
      totals: [
        { $group: {
          _id: { $cond: [previewOrderPresent, '$previewOrderId', { $toString: '$_id' }] },
          shipments: { $sum: 1 },
          pending: { $max: flag(previewPending) },
          confirmed: { $max: flag(previewConfirmed) },
          orders: { $max: flag(previewOrderPresent) },
          confirmedOrders: { $max: flag({ $and: [previewConfirmed, previewOrderPresent] }) },
          verified: { $min: flag('$previewVerified') },
        } },
        { $group: {
          _id: null,
          all: { $sum: 1 },
          totalShipments: { $sum: '$shipments' },
          pending: { $sum: '$pending' },
          confirmed: { $sum: '$confirmed' },
          totalOrders: { $sum: '$orders' },
          confirmedOrders: { $sum: '$confirmedOrders' },
          verified: { $min: '$verified' },
        } },
      ],
      rows: [
        { $match: { $expr: { $or: [previewPending, { $in: ['$previewOrderId', { $literal: pendingOrderIds }] }] } } },
        { $sort: { shippedAt: -1, _id: -1 } },
        { $limit: amazonPreviewRowLimit + 1 },
        { $project: { ...amazonPreviewFields, previewParentId: 1 } },
      ],
    } },
  ]);
  const totals = preview.totals[0];
  // Large pending/overlap sets and changed replacement identities use the existing read path.
  if (!totals?.verified || preview.rows.length > amazonPreviewRowLimit) return null;
  const { all, pending, confirmed, totalShipments, totalOrders, confirmedOrders } = totals;
  return { rows: preview.rows, counts: { all, pending, confirmed }, totalShipments, totalOrders, confirmedOrders };
}

async function listTrackingOrders(query, orderCollection) {
  const { shopId, page, limit, filter, status, search, sort, includeAmazonPreview, batchSearch } = query;
  const scope = { shopId: toObjectId(shopId), status: shipmentStatuses.SHIPPED, trackingNumber: /\S/ };
  const statusMatches = [];
  if (filter === 'PENDING') statusMatches.push({ $ne: ['$confirmation', 'CONFIRMED'] });
  if (filter === 'CONFIRMED') statusMatches.push({ $eq: ['$confirmation', 'CONFIRMED'] });
  if (status) statusMatches.push({ $eq: ['$confirmation', status] });
  const included = statusMatches.length ? { $and: statusMatches } : true;
  const asString = input => ({ $convert: { input, to: 'string', onError: '', onNull: '' } });
  const searchMatches = search ? { $or: ['$marketplaceOrderId', '$trackingNumber', '$carrier'].map(input => ({
    $regexMatch: { input: asString(input), regex: escapeRegex(search), options: 'i' },
  })) } : true;
  const orderIds = batchSearch?.field === 'orderId' && batchSearch.values;
  const searchConditions = query.searchReferences && [searchFilter(query, {
    orderId: 'searchRows.orderId', orderItemId: 'searchRows.orderItemId',
  }, 'searchRows._id')];
  if (orderIds) searchConditions.push({ externalOrderId: { $in: orderIds }, 'searchRows.0': { $exists: true } });
  if (searchConditions && !batchSearch) searchConditions.push({ matched: 1 });
  const matched = searchConditions ? { $or: searchConditions } : { matched: 1 };
  const ordering = sort
    ? [{ $set: { missingDeadline: { $eq: ['$shipByDate', null] } } }, {
      $sort: { missingDeadline: 1, shipByDate: sort === '-shipByDate' ? -1 : 1, newest: -1, _id: 1 },
    }]
    : [{ $sort: { newest: -1, _id: 1 } }];

  const [result] = await Shipment.aggregate([
    { $match: scope },
    { $project: {
      orderId: 1, orderItemId: 1, externalOrderId: 1, trackingNumber: 1, carrier: 1, shippedAt: 1, marketplaceConfirmationStatus: 1,
      orderKey: { $convert: { input: '$orderId', to: 'objectId', onError: null, onNull: null } },
    } },
    { $lookup: {
      from: orderCollection,
      localField: 'orderKey',
      foreignField: '_id',
      pipeline: [{ $match: { shopId: scope.shopId } }, { $project: {
        _id: 0, externalOrderId: 1, shipByDate: 1, 'externalData.replacement.rootExternalOrderId': 1,
      } }],
      as: 'order',
    } },
    { $set: { order: { $first: '$order' } } },
    { $set: {
      marketplaceOrderId: { $ifNull: [
        '$order.externalData.replacement.rootExternalOrderId', '$order.externalOrderId', '$externalOrderId', '',
      ] },
      confirmation: { $cond: [
        { $in: ['$marketplaceConfirmationStatus', ['CONFIRMED', 'SUBMITTED', 'FAILED']] },
        '$marketplaceConfirmationStatus', 'PENDING',
      ] },
    } },
    { $group: {
      _id: { $cond: [{ $ne: ['$marketplaceOrderId', ''] }, { external: '$marketplaceOrderId' }, {
        local: { $ifNull: ['$orderId', '$_id'] },
      }] },
      externalOrderId: { $first: '$marketplaceOrderId' },
      shipByDate: { $min: '$order.shipByDate' },
      newest: { $max: { $cond: [included, '$shippedAt', null] } },
      confirmed: { $max: { $cond: [{ $eq: ['$confirmation', 'CONFIRMED'] }, 1, 0] } },
      pending: { $max: { $cond: [{ $ne: ['$confirmation', 'CONFIRMED'] }, 1, 0] } },
      matched: { $max: { $cond: [{ $and: [included, searchMatches] }, 1, 0] } },
      shipmentIds: { $push: { $cond: [included, '$_id', null] } },
      ...(searchConditions && { searchRows: { $push: { $cond: [included,
        { _id: '$_id', orderId: '$orderKey', orderItemId: '$orderItemId', externalOrderId: '$marketplaceOrderId' }, '$$REMOVE',
      ] } } }),
    } },
    { $facet: {
      counts: [{ $group: { _id: null, all: { $sum: 1 }, pending: { $sum: '$pending' }, confirmed: { $sum: '$confirmed' } } }],
      total: [{ $match: matched }, { $count: 'orders' }],
      ...(batchSearch && { matches: [{ $match: matched }, { $unwind: '$searchRows' }, { $replaceWith: '$searchRows' }] }),
      items: [
        { $match: matched },
        ...ordering,
        { $skip: getPaginationOffset({ page, limit }) },
        { $limit: limit },
        { $lookup: {
          from: Shipment.collection.name,
          localField: 'shipmentIds',
          foreignField: '_id',
          pipeline: [
            { $match: scope },
            { $sort: { shippedAt: -1, _id: -1 } },
            { $project: {
              trackingNumber: 1, carrier: 1, reportedShippedAt: 1, observedDispatchedAt: 1, vendorShipDate: 1, shippedAt: 1,
              marketplaceConfirmationStatus: 1, trackingChanged: 1,
              ...(includeAmazonPreview && {
                shopId: 1, status: 1, provider: 1, vendorShipMethod: 1, orderId: 1, orderItemId: 1, externalOrderId: 1,
                marketplaceSubmissionId: 1,
              }),
            } },
          ],
          as: 'shipments',
        } },
        { $project: { externalOrderId: 1, shipByDate: 1, shipments: 1 } },
      ],
    } },
  ]);
  const batchMatched = batchSearch && matchedValues(query, result?.matches || []);
  if (orderIds) {
    const visible = new Set(result?.matches.map(row => row.externalOrderId));
    for (const value of orderIds) if (visible.has(value) && !batchMatched.includes(value)) batchMatched.push(value);
  }
  return {
    ...(batchMatched && { batchMatched }),
    items: result?.items || [],
    total: result?.total[0]?.orders || 0,
    counts: result?.counts[0] || { all: 0, pending: 0, confirmed: 0 },
  };
}

async function list(query = {}, { maxLimit = 100 } = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit });
  const filter = buildFilter(query);
  const [items, total, matches] = await Promise.all([
    Shipment.find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    Shipment.countDocuments(filter),
    query.batchSearch && Shipment.find(filter).select('orderId orderItemId').lean(),
  ]);
  const pageResult = toPaginatedResult({
    items, total, page, limit,
  });
  if (matches) pageResult.batchMatched = matchedValues(query, matches);
  return pageResult;
}

async function summarize(query = {}) {
  const filter = buildFilter(query);
  const [result = {}] = await Shipment.aggregate([
    { $match: filter },
    {
      $group: {
        _id: '$orderId',
        status: { $max: '$status' },
        carrier: { $first: '$carrier' },
      },
    },
    {
      $facet: {
        total: [{ $count: 'count' }],
        byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        byCarrier: [
          { $group: { _id: { $ifNull: ['$carrier', 'UNKNOWN'] }, count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
      },
    },
  ]);

  const byStatus = Object.fromEntries((result.byStatus || [])
    .filter((row) => row._id)
    .map((row) => [row._id, row.count || 0]));

  return {
    total: result.total?.[0]?.count || 0,
    byStatus,
    byCarrier: (result.byCarrier || []).map((row) => ({
      carrier: row._id === 'UNKNOWN' ? null : row._id,
      count: row.count || 0,
    })),
  };
}

async function summarizeShippedByOrderItemIds(orderItemIds = []) {
  const uniqueIds = [...new Set(orderItemIds.map(String).filter(Boolean))];
  if (uniqueIds.length === 0) return {};

  const rows = await Shipment.aggregate([
    {
      $match: {
        orderItemId: { $in: uniqueIds.map(toObjectId) },
        status: { $in: [shipmentStatuses.SHIPPED, shipmentStatuses.DELIVERED] },
      },
    },
    { $group: { _id: '$orderItemId', count: { $sum: 1 } } },
  ]);

  return rows.reduce((result, row) => {
    result[String(row._id)] = row.count;
    return result;
  }, {});
}

async function updateById(shipmentId, patch) {
  return Shipment.findByIdAndUpdate(
    shipmentId,
    { $set: patch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function findManualCandidates({ shopIds, sellerOrderItemIds, rows }) {
  const matches = rows.filter(row => row.externalOrderId || row.vendorExternalOrderId).map(row => ({
    ...(row.externalOrderId && { externalOrderId: row.externalOrderId }),
    ...(row.vendorExternalOrderId && { vendorExternalOrderId: row.vendorExternalOrderId }),
    ...(row.shipmentId && { _id: row.shipmentId }),
  }));
  if (!matches.length) return [];
  return Shipment.find({
    provider: { $in: ['MANUAL', ...SUPPORTED_TRACKING_PROVIDERS] },
    status: { $ne: shipmentStatuses.CANCELLED },
    ...(shopIds && { shopId: { $in: shopIds } }),
    ...(sellerOrderItemIds && { orderItemId: { $in: sellerOrderItemIds } }),
    $or: matches,
  }).select('provider vendorSubmissionId orderId orderItemId shopId externalOrderId vendorExternalOrderId status marketplaceConfirmationStatus trackingNumber updatedAt awaitingVendorTracking vendorShipMethod vendorShipDate carrier')
    .limit(501).lean();
}

async function findTrackingOwners(shopIds, trackingNumbers, sellerOrderItemIds) {
  return Shipment.find({
    shopId: { $in: shopIds }, trackingNumber: { $in: trackingNumbers }, status: { $ne: shipmentStatuses.CANCELLED },
    ...(sellerOrderItemIds && { orderItemId: { $in: sellerOrderItemIds } }),
  }).select('shopId orderId trackingNumber').lean();
}

async function updateManualTracking(current, patch, session) {
  return Shipment.findOneAndUpdate({
    _id: current._id, provider: current.provider, updatedAt: current.updatedAt,
    ...(current.provider !== 'MANUAL' && current.trackingNumber && { awaitingVendorTracking: true }),
    status: current.status, trackingNumber: current.trackingNumber || null,
    marketplaceConfirmationStatus: patch.marketplaceConfirmationStatus === 'PENDING'
      ? current.marketplaceConfirmationStatus || null : { $in: [null, '', 'PENDING', 'FAILED'] },
  }, { $set: patch, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session }).lean();
}

async function reconcileVendorTracking(current, patch, session) {
  return Shipment.findOneAndUpdate({
    _id: current._id, vendorSubmissionId: current.vendorSubmissionId, provider: current.provider,
    awaitingVendorTracking: true, trackingNumber: current.trackingNumber, updatedAt: current.updatedAt,
    status: current.status, marketplaceConfirmationStatus: current.marketplaceConfirmationStatus || null,
  }, { $set: patch, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session }).lean();
}

async function updateTrackingIfNotDelivered(shipmentId, patch, session) {
  return Shipment.findOneAndUpdate(
    {
      _id: shipmentId,
      awaitingVendorTracking: { $ne: true },
      status: {
        $in: [
          shipmentStatuses.TRACKING_PENDING,
          shipmentStatuses.SHIPPED,
        ],
      },
    },
    { $set: patch, $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function touchLastCheckedAtByVendorSubmission(vendorSubmissionId, lastCheckedAt, session) {
  return Shipment.findOneAndUpdate(
    { vendorSubmissionId },
    { $max: { lastCheckedAt } },
    { returnDocument: 'after', runValidators: true, timestamps: false, session },
  ).lean();
}

async function updateVendorShipDateIfCurrent(shipment, vendorShipDate, shippedAt, session) {
  return Shipment.findOneAndUpdate(
    {
      _id: shipment._id,
      trackingNumber: shipment.trackingNumber,
      status: shipment.status,
      updatedAt: shipment.updatedAt,
    },
    { $set: { vendorShipDate, shippedAt }, $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function updateStatusIfCurrent(shipmentId, currentStatus, patch, session) {
  return Shipment.findOneAndUpdate(
    { _id: shipmentId, status: currentStatus },
    { $set: patch, $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function findByIds(shipmentIds = []) {
  return Shipment.find({ _id: { $in: shipmentIds } }).lean();
}

const fulfillmentTableFields = 'vendorSubmissionId orderId orderItemId shopId provider vendorExternalOrderId '
  + 'carrier trackingNumber status lastCheckedAt updatedAt vendorShipMethod vendorShipDate reportedShippedAt observedDispatchedAt '
  + 'marketplaceConfirmationStatus awaitingVendorTracking trackingChanged';
const fulfillmentTableSnapshotFields = Object.fromEntries(
  ['_id', ...fulfillmentTableFields.split(' ')].map((field) => [field, `$${field}`]),
);

function findFulfillmentRecords(ids, { table } = {}) {
  const detail = 'externalOrderId vendorOrderCode vendorOrderReference trackingUrl shippedAt '
    + 'deliveredAt note createdAt marketplaceConfirmedAt marketplaceSubmissionId';
  return Shipment.find({ _id: { $in: ids } })
    .select(table ? fulfillmentTableFields : `${fulfillmentTableFields} ${detail}`).lean();
}

async function updateMarketplaceConfirmationIfCurrent(shipmentId, expectedStatus, patch) {
  const status = expectedStatus === 'PENDING' ? { $in: ['PENDING', null, ''] } : expectedStatus;
  return Shipment.findOneAndUpdate({ _id: shipmentId, marketplaceConfirmationStatus: status },
    { $set: patch }, { returnDocument: 'after', runValidators: true }).lean();
}

async function updateMarketplaceConfirmation(shipmentIds = [], {
  status, confirmedAt, submissionId, expectedSubmissionId, manualVersions, session,
}) {
  return Shipment.updateMany(
    {
      _id: { $in: shipmentIds },
      ...(manualVersions && {
        $or: [
          { _id: { $nin: manualVersions.map(row => row.id) } },
          {
            status: 'SHIPPED', marketplaceConfirmationStatus: { $in: ['PENDING', 'FAILED', null, ''] },
            $or: manualVersions.map(({ id, updatedAt }) => ({ _id: id, updatedAt })),
          },
        ],
      }),
      ...(expectedSubmissionId && {
        marketplaceSubmissionId: expectedSubmissionId,
        marketplaceConfirmationStatus: 'SUBMITTED',
      }),
    },
    {
      $set: {
        marketplaceConfirmationStatus: status,
        ...(confirmedAt !== undefined ? { marketplaceConfirmedAt: confirmedAt } : {}),
        ...(submissionId !== undefined ? { marketplaceSubmissionId: submissionId } : {}),
      },
      ...(status === 'CONFIRMED' && { $unset: { trackingChanged: 1 } }),
    },
    ...(session ? [{ session }] : []),
  );
}

async function recordVendorOrderIdentity(vendorSubmissionId, shopId, externalId, code, reference, session) {
  return Shipment.findOneAndUpdate(
    { vendorSubmissionId, shopId, provider: 'MERCHIZE', vendorExternalOrderId: externalId,
      ...(code && { $or: [{ vendorOrderCode: null }, { vendorOrderCode: code }] }) },
    { $set: { ...(code && { vendorOrderCode: code }), vendorOrderReference: reference } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

module.exports = {
  findBatchReferences,
  reconcileVendorTracking,
  findManualCandidates,
  findTrackingOwners,
  updateManualTracking,
  fulfillmentTableSnapshotFields,
  withTrackingWrite,
  fulfillmentCollection: Shipment.collection.name,
  findFulfillmentRecords,
  recordVendorOrderIdentity,
  buildFilter,
  create,
  findActiveByVendorSubmission,
  findById,
  findByIds,
  findReadyForMarketplaceUpload,
  updateVendorShipDateIfCurrent,
  findShippedByShop,
  findAmazonPendingPreviewCandidates,
  summarizeAmazonPendingPreview,
  listTrackingOrders,
  updateMarketplaceConfirmation,
  updateMarketplaceConfirmationIfCurrent,
  findByOrderItem,
  list,
  listByOrderItemIds,
  hasTrackedShipment,
  summarize,
  summarizeShippedByOrderItemIds,
  updateById,
  touchLastCheckedAtByVendorSubmission,
  updateStatusIfCurrent,
  updateTrackingIfNotDelivered,
};
