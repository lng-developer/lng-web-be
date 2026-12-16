const mongoose = require('mongoose');
const { escapeRegex } = require('../../../shared/utils/search');
const { getPaginationOffset } = require('../../../shared/utils/pagination');
const { snapshotSourceStages, searchRegex, objectId, nonemptyString, cancelledLookup, lastTrackingCheck } =
  require('./fulfillmentOrder.repository');

const COLLECTION = 'fulfillment_order_snapshots';
const STATE = 'state';
const VERSION = 1;
const REFRESH_TIMEOUT_MS = 45000;
const MAX_AGE_MS = 90000;

function snapshot() {
  return mongoose.connection.collection(COLLECTION);
}

function recordsOf(kind) {
  return { $filter: { input: '$records', cond: { $eq: ['$$this.kind', kind] } } };
}

function summarize(records, statuses) {
  const active = { $filter: { input: '$$records', cond: { $and: [
    { $eq: ['$$this.kind', 'shipments'] }, { $ne: ['$$this.status', statuses.shipments.CANCELLED] },
  ] } } };
  const hasStatus = (kind, accepted) => ({ $anyElementTrue: [{ $map: {
    input: '$$records',
    in: { $and: [{ $eq: ['$$this.kind', kind] }, { $in: ['$$this.status', accepted] }] },
  } }] });

  return { $let: { vars: { records }, in: {
    present: { $gt: [{ $size: '$$records' }, 0] },
    itemCount: { $size: { $setDifference: ['$$records.orderItemId', [null]] } },
    sourceOrderIds: { $setDifference: ['$$records.externalOrderId', [null, '']] },
    externalOrderId: { $max: '$$records.externalOrderId' },
    providers: { $setUnion: ['$$records.provider', []] },
    trackingNumbers: { $map: { input: active, in: '$$this.trackingNumber' } },
    updatedAt: { $max: '$$records.updatedAt' },
    lastSubmittedAt: { $max: '$$records.lastSubmittedAt' },
    lastShippedAt: { $max: '$$records.lastShippedAt' },
    submissionFailed: hasStatus('submissions', [statuses.submissions.FAILED, statuses.submissions.NEEDS_REVIEW]),
    trackingPending: hasStatus('shipments', [statuses.shipments.TRACKING_PENDING]),
    ready: hasStatus('submissions', [statuses.submissions.READY]),
    delivered: { $let: { vars: { active }, in: { $and: [
      { $gt: [{ $size: '$$active' }, 0] },
      { $allElementsTrue: [{ $map: { input: '$$active', in: { $eq: ['$$this.status', statuses.shipments.DELIVERED] } } }] },
    ] } } },
  } } };
}

async function rebuild(sources, identity, shopCollection, statuses) {
  const [first] = sources;
  const pipeline = [
    ...snapshotSourceStages(sources, identity),
    { $group: {
      _id: { orderId: '$orderId', shopId: '$shopId' },
      records: { $push: '$$ROOT' },
    } },
    { $lookup: {
      from: identity.orderCollection,
      localField: '_id.orderId',
      foreignField: '_id',
      pipeline: [{ $project: { shopId: objectId('$shopId'), externalOrderId: nonemptyString('$externalOrderId') } }],
      as: 'order',
    } },
    { $lookup: {
      from: shopCollection,
      localField: '_id.shopId',
      foreignField: '_id',
      pipeline: [{ $project: { _id: 0, name: 1 } }],
      as: 'shop',
    } },
    cancelledLookup(first.collection, 'records.cancellationLookupId', statuses.submissions.CANCELLED),
    { $project: {
      externalOrderId: { $cond: [
        { $eq: [{ $first: '$order.shopId' }, '$_id.shopId'] }, { $first: '$order.externalOrderId' }, null,
      ] },
      shopName: { $first: '$shop.name' },
      all: summarize('$records', statuses),
      submissions: summarize(recordsOf('submissions'), statuses),
      shipments: summarize(recordsOf('shipments'), statuses),
      submissionRecords: { $map: { input: recordsOf('submissions'), in: '$$this.child' } },
      shipmentRecords: { $map: { input: recordsOf('shipments'), in: '$$this.child' } },
      cancelled: 1,
    } },
  ];
  await mongoose.connection.db.aggregate([
    { $documents: [{ _id: STATE, version: VERSION }] },
    { $set: { builtAt: '$$NOW' } },
    { $unionWith: { coll: first.collection, pipeline } },
    { $out: COLLECTION },
  ], { allowDiskUse: true, maxTimeMS: REFRESH_TIMEOUT_MS }).toArray();
}

async function ensureIndexes() {
  await snapshot().createIndex({ '_id.shopId': 1 });
}

function shopScope(ids) {
  return ids === null ? true : { $in: ['$_id.shopId', ids] };
}

const progressFields = {
  SUBMISSION_FAILED: 'submissionFailed',
  TRACKING_PENDING: 'trackingPending',
  READY: 'ready',
  DELIVERED: 'delivered',
};

async function list(query, scopes, statuses) {
  const readSubmissions = shopScope(scopes.submissions);
  const readShipments = shopScope(scopes.shipments);
  const shopIds = query.shopId ? [new mongoose.Types.ObjectId(query.shopId)]
    : scopes.submissions === null || scopes.shipments === null ? null
      : [...scopes.submissions, ...scopes.shipments];
  const orderRegex = searchRegex(query.externalOrderId);
  const externalOrderId = { $ifNull: ['$externalOrderId', '$visible.externalOrderId', null] };
  const trackingRegex = query.trackingNumber && new RegExp(escapeRegex(query.trackingNumber), 'i');
  const progress = progressFields[query.progress];
  const match = {
    'visible.present': true,
    ...(progress && { [`visible.${progress}`]: true }),
    ...(query.provider && { 'visible.providers': query.provider }),
    ...(trackingRegex && { 'visible.trackingNumbers': trackingRegex }),
    ...(orderRegex && { $or: [{ externalOrderId: orderRegex }, { 'visible.sourceOrderIds': orderRegex }] }),
    ...(query.externalOrderIds && { $expr: { $in: [externalOrderId, { $literal: query.externalOrderIds }] } }),
    ...((query.dateFrom || query.dateTo) && { 'visible.updatedAt': {
      ...(query.dateFrom && { $gte: new Date(`${query.dateFrom}T00:00:00.000Z`) }),
      ...(query.dateTo && { $lte: new Date(`${query.dateTo}T23:59:59.999Z`) }),
    } }),
  };
  const sort = query.sort || '-updatedAt';
  const descending = sort.startsWith('-');
  const sortField = `visible.${descending ? sort.slice(1) : sort}`;
  const byCheck = sortField === 'visible.lastTrackingCheckedAt';
  const [result] = await snapshot().aggregate([
    ...(shopIds ? [{ $match: { $or: [{ _id: STATE }, { '_id.shopId': { $in: shopIds } }] } }] : []),
    { $set: {
      showSubmissions: readSubmissions,
      showShipments: readShipments,
      visible: { $switch: { branches: [
        { case: { $and: [readSubmissions, readShipments] }, then: '$all' },
        { case: readSubmissions, then: '$submissions' },
        { case: readShipments, then: '$shipments' },
      ], default: null } },
    } },
    { $facet: {
      state: [{ $match: { _id: STATE } }, { $project: { builtAt: 1, version: 1 } }],
      rows: [
        { $match: match },
        ...(byCheck ? [{ $set: { 'visible.lastTrackingCheckedAt': {
          $cond: ['$showShipments', lastTrackingCheck(statuses.shipments.CANCELLED), null],
        } } }] : []),
        { $set: { missingSortDate: { $eq: [{ $ifNull: [`$${sortField}`, null] }, null] } } },
        { $sort: { missingSortDate: 1, [sortField]: descending ? -1 : 1, ...(byCheck && { 'visible.updatedAt': -1 }),
          '_id.orderId': -1, '_id.shopId': -1 } },
        { $skip: getPaginationOffset(query) },
        { $limit: query.limit },
        { $project: {
          externalOrderId,
          shopName: 1,
          itemCount: '$visible.itemCount',
          updatedAt: '$visible.updatedAt',
          lastSubmittedAt: '$visible.lastSubmittedAt',
          lastShippedAt: '$visible.lastShippedAt',
          submissionRecords: { $cond: ['$showSubmissions', '$submissionRecords', []] },
          shipmentRecords: { $cond: ['$showShipments', '$shipmentRecords', []] },
          cancelled: { $cond: ['$showShipments', '$cancelled', []] },
        } },
      ],
      total: [{ $match: match }, { $count: 'count' }],
    } },
  ], { maxTimeMS: 1000 }).toArray();
  const state = result?.state[0];
  if (state?.version !== VERSION || !(Date.now() - state.builtAt?.getTime() < MAX_AGE_MS)) return null;
  return { rows: result.rows, total: result.total[0]?.count || 0 };
}

module.exports = { ensureIndexes, rebuild, list, REFRESH_TIMEOUT_MS };
