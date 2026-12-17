const { searchFilter, matchedValues } = require('../../../shared/utils/referenceSearch');
const mongoose = require('mongoose');
const { escapeRegex } = require('../../../shared/utils/search');
const { getPaginationOffset } = require('../../../shared/utils/pagination');
const { reportDayStart, reportDayEnd } = require('../../../shared/utils/reportTimeZone');

function objectId(input) {
  return { $convert: { input, to: 'objectId', onError: null, onNull: null } };
}

function dateValue(input) {
  return { $convert: { input, to: 'date', onError: null, onNull: null } };
}

function nonemptyString(input) {
  return { $cond: [
    { $eq: [input, ''] },
    null,
    { $convert: { input, to: 'string', onError: null, onNull: null } },
  ] };
}

function searchRegex(value) {
  if (!value) return null;
  const digits = /^[\d\s-]+$/.test(value) && value.match(/\d/g);
  return new RegExp(digits ? digits.join('[\\s-]*') : escapeRegex(value), 'i');
}

function sourceStages(source, identity, query, { selection = false, prefilter, snapshot = false } = {}) {
  const { shopIds, sellerFilter } = source.scope;
  const validShopIds = shopIds?.filter((id) => mongoose.isObjectIdOrHexString(id)).map((id) => id.toLowerCase());
  const selectedShopIds = query.shopId
    ? [query.shopId].filter((id) => !validShopIds || validShopIds.includes(id))
    : validShopIds;
  const linkedItem = { $arrayElemAt: ['$linkedItems', 0] };
  const provider = { $toUpper: nonemptyString('$provider') };
  const manualReady = source.kind === 'submissions' && query.manualVendorIds && { $and: [
    { $eq: ['$status', source.statuses.READY] },
    { $eq: [{ $ifNull: ['$provider', ''] }, ''] },
    { $in: [nonemptyString({ $ifNull: source.vendorIdFields }), query.manualVendorIds] },
  ] };
  const scopedRecords = [
    ...(prefilter ? [{ $match: prefilter }] : []),
    ...(selectedShopIds ? [{ $match: { shopId: { $in: selectedShopIds.flatMap((id) => [id, id.toUpperCase(), new mongoose.Types.ObjectId(id)]) } } }] : []),
    { $project: {
      kind: { $literal: source.kind },
      orderId: objectId('$orderId'),
      orderItemId: objectId('$orderItemId'),
      originalOrderId: { $ifNull: ['$orderId', null] },
      originalItemId: { $ifNull: ['$orderItemId', null] },
      shopId: objectId('$shopId'),
      status: { $ifNull: ['$status', null] },
      externalOrderId: { $ifNull: [...source.externalOrderIdFields.map(nonemptyString), null] },
      updatedAt: { $ifNull: [dateValue('$updatedAt'), dateValue('$createdAt')] },
      ...(source.kind === 'submissions' && { lastSubmittedAt: dateValue('$submittedAt') }),
      ...(source.kind === 'shipments' && {
        lastShippedAt: dateValue('$shippedAt'),
        ...(query.sort?.endsWith('lastTrackingCheckedAt') && { trackingRecord: {
          vendorSubmissionId: objectId('$vendorSubmissionId'), orderItemId: '$orderItemId', shopId: '$shopId',
          lastCheckedAt: '$lastCheckedAt', status: '$status',
        } }),
        ...(query.trackingNumber && { trackingNumber: nonemptyString('$trackingNumber') }),
        ...(snapshot && { cancellationLookupId: objectId('$vendorSubmissionId') }),
        ...(selection && {
          awaitingVendorTracking: 1,
          marketplaceConfirmationStatus: 1,
          submissionId: objectId('$vendorSubmissionId'),
          rawProvider: { $ifNull: ['$provider', null] },
        }),
      }),
      ...(query.provider && { provider: manualReady ? { $cond: [manualReady, 'MANUAL', provider] } : provider }),
      ...(snapshot && { child: source.tableSnapshotFields }),
    } },
    { $match: { shopId: { $ne: null } } },
  ];
  const linkOrderItem = [
    ...(sellerFilter ? [{ $set: { itemLookupId: '$orderItemId' } }] : []),
    { $lookup: {
      from: identity.orderItemCollection,
      localField: sellerFilter ? 'itemLookupId' : 'orderItemId',
      foreignField: '_id',
      let: { shopId: '$shopId' },
      pipeline: [
        { $match: { ...sellerFilter, $expr: { $eq: [objectId('$shopId'), '$$shopId'] } } },
        { $project: { orderId: objectId('$orderId') } },
      ],
      as: 'linkedItems',
    } },
    { $set: { linkedItem } },
    ...(sellerFilter ? [{ $match: { $expr: { $and: [
      { $ne: [{ $ifNull: ['$linkedItem.orderId', null] }, null] },
      { $or: [{ $eq: ['$orderId', null] }, { $eq: ['$orderId', '$linkedItem.orderId'] }] },
    ] } } }] : []),
    { $set: { orderId: { $ifNull: ['$orderId', '$linkedItem.orderId', null] } } },
    { $match: { orderId: { $ne: null } } },
  ];
  if (sellerFilter) return [...scopedRecords, ...linkOrderItem];

  // A correlated lookup runs for every input row, even if its lookup key is null.
  return [
    ...scopedRecords,
    { $match: { orderId: { $ne: null } } },
    { $unionWith: {
      coll: source.collection,
      pipeline: [{ $match: { $expr: { $eq: [objectId('$orderId'), null] } } }, ...scopedRecords, ...linkOrderItem],
    } },
  ];
}

function snapshotSourceStages(sources, identity) {
  const query = { trackingNumber: true, provider: true };
  const [first, ...others] = sources;
  return [
    ...sourceStages(first, identity, query, { snapshot: true }),
    ...others.map((source) => ({ $unionWith: {
      coll: source.collection, pipeline: sourceStages(source, identity, query, { snapshot: true }),
    } })),
  ];
}

function orderIdentityStages(identity) {
  return [
    { $lookup: {
      from: identity.orderCollection,
      localField: '_id.orderId',
      foreignField: '_id',
      let: { shopId: '$_id.shopId' },
      pipeline: [
        { $match: { $expr: { $eq: [objectId('$shopId'), '$$shopId'] } } },
        { $project: { _id: 0, externalOrderId: nonemptyString('$externalOrderId') } },
      ],
      as: 'order',
    } },
    { $set: { externalOrderId: { $ifNull: [{ $arrayElemAt: ['$order.externalOrderId', 0] }, '$externalOrderId', null] } } },
    { $unset: 'order' },
  ];
}

function progressMatch(progress) {
  switch (progress) {
    case 'SUBMISSION_FAILED': return { submissionFailed: 1 };
    case 'TRACKING_PENDING': return { trackingPending: 1 };
    case 'READY': return { ready: 1 };
    case 'DELIVERED': return { delivered: { $gt: 0 }, $expr: { $eq: ['$delivered', '$activeShipments'] } };
    default: return null;
  }
}

function groupStage(statuses, { externalOrderRegex, trackingNumberRegex, provider, selection, sort, searchReferences }) {
  const submission = { $eq: ['$kind', 'submissions'] };
  const shipment = { $eq: ['$kind', 'shipments'] };
  const activeShipment = { $and: [shipment, { $ne: ['$status', statuses.shipments.CANCELLED] }] };
  return { $group: {
    _id: { orderId: '$orderId', shopId: '$shopId' },
    ...(searchReferences && { searchRows: { $push: { _id: '$_id', orderItemId: '$orderItemId', orderId: '$orderId' } } }),
    externalOrderId: { $max: '$externalOrderId' },
    updatedAt: { $max: '$updatedAt' },
    lastSubmittedAt: { $max: '$lastSubmittedAt' },
    lastShippedAt: { $max: '$lastShippedAt' },
    ...(sort?.endsWith('lastTrackingCheckedAt') && { shipmentRecords: { $push: '$trackingRecord' } }),
    ...(selection
      ? { candidates: { $push: { $cond: [
        { $and: [shipment, { $eq: ['$rawProvider', { $literal: provider }] },
          { $or: [
            { $eq: ['$status', statuses.shipments.TRACKING_PENDING] },
            { $and: [{ $eq: ['$status', statuses.shipments.SHIPPED] }, '$awaitingVendorTracking',
              { $ne: ['$marketplaceConfirmationStatus', 'SUBMITTED'] }] },
          ] }, { $ne: ['$submissionId', null] }] },
        { shipmentId: '$_id', submissionId: '$submissionId', itemId: '$orderItemId' },
        '$$REMOVE',
      ] } } }
      : {
        itemIds: { $addToSet: '$orderItemId' },
        refs: { $push: { id: '$_id', kind: '$kind', itemId: '$originalItemId', orderId: '$originalOrderId' } },
      }),
    submissionFailed: { $max: { $cond: [{ $and: [submission, { $in: ['$status', [statuses.submissions.FAILED, statuses.submissions.NEEDS_REVIEW]] }] }, 1, 0] } },
    ready: { $max: { $cond: [{ $and: [submission, { $eq: ['$status', statuses.submissions.READY] }] }, 1, 0] } },
    trackingPending: { $max: { $cond: [{ $and: [shipment, { $eq: ['$status', statuses.shipments.TRACKING_PENDING] }] }, 1, 0] } },
    activeShipments: { $sum: { $cond: [activeShipment, 1, 0] } },
    delivered: { $sum: { $cond: [{ $and: [shipment, { $eq: ['$status', statuses.shipments.DELIVERED] }] }, 1, 0] } },
    ...(externalOrderRegex && { sourceMatchesSearch: { $max: { $cond: [{ $regexMatch: {
      input: { $ifNull: ['$externalOrderId', ''] }, regex: externalOrderRegex,
    } }, 1, 0] } } }),
    ...(provider && { providerMatches: { $max: { $cond: [{ $eq: ['$provider', { $literal: provider }] }, 1, 0] } } }),
    ...(trackingNumberRegex && { trackingNumberMatches: { $max: { $cond: [{ $and: [
      activeShipment,
      { $regexMatch: { input: { $ifNull: ['$trackingNumber', ''] }, regex: trackingNumberRegex } },
    ] }, 1, 0] } } }),
  } };
}

function updatedAtRange({ dateFrom, dateTo, timeZone }) {
  // Requests predating the zone selector use UTC calendar days.
  const range = {};
  if (dateFrom) range.$gte = timeZone ? reportDayStart(dateFrom, timeZone) : new Date(dateFrom);
  if (dateTo) range.$lte = timeZone ? reportDayEnd(dateTo, timeZone) : new Date(`${dateTo}T23:59:59.999Z`);
  return range;
}

function matchingOrders(query, sources, identity, statuses, selection = false) {
  const [first, ...others] = sources;
  const { provider, trackingNumber, dateFrom, dateTo } = query;
  const externalOrderRegex = searchRegex(query.externalOrderId);
  const trackingNumberRegex = trackingNumber && new RegExp(escapeRegex(trackingNumber), 'i');
  const filter = {
    ...progressMatch(query.progress),
    ...(query.searchReferences && searchFilter(query, { orderId: 'searchRows.orderId', orderItemId: 'searchRows.orderItemId' }, 'searchRows._id')),
    ...(provider && { providerMatches: 1 }),
    ...(trackingNumberRegex && { trackingNumberMatches: 1 }),
    ...((dateFrom || dateTo) && { updatedAt: updatedAtRange(query) }),
  };
  return [
    ...sourceStages(first, identity, query, { selection }),
    ...others.map((source) => ({ $unionWith: {
      coll: source.collection, pipeline: sourceStages(source, identity, query, { selection }),
    } })),
    groupStage(statuses, { externalOrderRegex, trackingNumberRegex, provider, selection, sort: query.sort,
      searchReferences: query.searchReferences }),
    ...(selection ? [{ $match: { ...filter, 'candidates.0': { $exists: true } } }]
      : Object.keys(filter).length ? [{ $match: filter }] : []),
    ...(externalOrderRegex || query.externalOrderIds ? [
      ...orderIdentityStages(identity),
      { $match: query.externalOrderIds
        ? { externalOrderId: { $in: query.externalOrderIds } }
        : { $or: [{ externalOrderId: externalOrderRegex }, { sourceMatchesSearch: 1 }] } },
    ] : []),
  ];
}

function cancelledLookup(collection, localField, status) {
  return { $lookup: {
    from: collection, localField, foreignField: '_id',
    pipeline: [{ $match: { status } }, { $project: { shopId: 1, orderItemId: 1 } }],
    as: 'cancelled',
  } };
}

// Match applyCurrentShipments even when the operator cannot read submission details.
function lastTrackingCheck(cancelledStatus) {
  const superseded = { $anyElementTrue: [{ $map: {
    input: '$cancelled', as: 'sub', in: { $and: [
      { $eq: [objectId('$$ship.vendorSubmissionId'), '$$sub._id'] },
      { $eq: [nonemptyString('$$ship.shopId'), nonemptyString('$$sub.shopId')] },
      { $eq: [nonemptyString('$$ship.orderItemId'), nonemptyString('$$sub.orderItemId')] },
    ] },
  } }] };
  return { $max: { $map: {
    input: '$shipmentRecords', as: 'ship',
    in: { $cond: [
      { $or: [{ $eq: ['$$ship.status', cancelledStatus] }, superseded] }, null, dateValue('$$ship.lastCheckedAt'),
    ] },
  } } };
}

async function list(query, sources, identity, statuses, submissionCollection) {
  const [first] = sources;
  if (!first) return { rows: [], total: 0 };
  const sort = query.sort || '-updatedAt';
  const descending = sort.startsWith('-');
  const sortField = descending ? sort.slice(1) : sort;
  const byCheck = sortField === 'lastTrackingCheckedAt';
  const pipeline = [
    ...matchingOrders(query, sources, identity, statuses),
    { $facet: {
      rows: [
        ...(byCheck ? [
          cancelledLookup(submissionCollection, 'shipmentRecords.vendorSubmissionId', statuses.submissions.CANCELLED),
          { $set: { lastTrackingCheckedAt: lastTrackingCheck(statuses.shipments.CANCELLED) } },
          { $unset: ['shipmentRecords', 'cancelled'] },
        ] : []),
        { $set: { missingSortDate: { $eq: [`$${sortField}`, null] } } },
        { $sort: { missingSortDate: 1, [sortField]: descending ? -1 : 1, ...(byCheck && { updatedAt: -1 }),
          '_id.orderId': -1, '_id.shopId': -1 } },
        { $skip: getPaginationOffset(query) },
        { $limit: query.limit },
        { $project: {
          externalOrderId: 1, refs: 1, updatedAt: 1, lastSubmittedAt: 1, lastShippedAt: 1,
          itemCount: { $size: { $setDifference: ['$itemIds', [null]] } },
        } },
      ],
      total: [{ $count: 'count' }],
      ...(query.batchSearch && { matches: [{ $unwind: '$searchRows' }, { $replaceWith: '$searchRows' },
        { $match: searchFilter(query) }] }),
    } },
  ];
  const [result] = await mongoose.connection.collection(first.collection).aggregate(pipeline, { allowDiskUse: true }).toArray();
  return {
    rows: result?.rows || [], total: result?.total[0]?.count || 0,
    ...(query.batchSearch && { batchMatched: matchedValues(query, result?.matches || []) }),
  };
}

async function listPendingShipmentIds(query, sources, identity, statuses, cancelledCollection, writeShops, paginated) {
  const shipment = sources.find((source) => source.kind === 'shipments');
  if (!shipment || writeShops?.length === 0) return { rows: [], total: 0 };
  const { externalOrderId, dateFrom, dateTo, trackingNumber, provider } = query;
  // Date, order and tracking searches can match a sibling record in the same fulfillment order.
  const groupByOrder = Boolean(query.searchReferences || externalOrderId || query.externalOrderIds || dateFrom || dateTo || trackingNumber);
  const pipeline = groupByOrder ? [
    ...matchingOrders(query, sources, identity, statuses, true),
    { $unwind: '$candidates' },
    { $project: { _id: 0, shopId: '$_id.shopId', orderId: '$_id.orderId', shipmentId: '$candidates.shipmentId',
      submissionId: '$candidates.submissionId', itemId: '$candidates.itemId' } },
  ] : [
    ...sourceStages(shipment, identity, query, {
      selection: true, prefilter: { provider, $or: [
        { status: statuses.shipments.TRACKING_PENDING },
        { status: statuses.shipments.SHIPPED, awaitingVendorTracking: true, marketplaceConfirmationStatus: { $ne: 'SUBMITTED' } },
      ] },
    }),
    { $project: { _id: 0, shopId: 1, orderId: 1, shipmentId: '$_id', submissionId: 1, itemId: '$orderItemId' } },
  ];
  pipeline.push(
    { $match: {
      submissionId: { $ne: null },
      ...(writeShops && { shopId: { $in: writeShops.map((id) => new mongoose.Types.ObjectId(id)) } }),
    } },
    { $lookup: {
      from: cancelledCollection,
      localField: 'submissionId',
      foreignField: '_id',
      let: { shop: '$shopId', item: '$itemId' },
      pipeline: [
        { $match: { status: statuses.submissions.CANCELLED, $expr: { $and: [
          { $eq: [objectId('$shopId'), '$$shop'] }, { $eq: [objectId('$orderItemId'), '$$item'] },
        ] } } },
        { $project: { _id: 1 } },
      ],
      as: 'cancelled',
    } },
    { $match: { 'cancelled.0': { $exists: false } } },
    { $project: { shipmentId: 1, submissionId: 1 } },
  );
  const sort = { $sort: { shipmentId: 1 } };
  const collection = mongoose.connection.collection(groupByOrder ? sources[0].collection : shipment.collection);
  if (!paginated) {
    const rows = await collection.aggregate([...pipeline, sort], { allowDiskUse: true }).toArray();
    return { rows, total: rows.length };
  }
  const [result] = await collection.aggregate([...pipeline, { $facet: {
    rows: [sort, { $skip: getPaginationOffset(query) }, { $limit: query.limit }],
    total: [{ $count: 'count' }],
  } }], { allowDiskUse: true }).toArray();
  return { rows: result?.rows || [], total: result?.total[0]?.count || 0 };
}

module.exports = { list, listPendingShipmentIds, snapshotSourceStages, searchRegex, objectId, nonemptyString,
  cancelledLookup, lastTrackingCheck, updatedAtRange };
