const { Types } = require('mongoose');
const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const OrderCase = require('../models/orderCase.model');

function toRegex(value) {
  if (!value) return null;
  return { $regex: String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
}

function buildFilter({
  orderId,
  orderItemId,
  shopId,
  shopIds,
  visibleOrderIds, sellerItemIds, inferredVendorCaseIds,
  status,
  caseType,
  severity, source, reasonCode, blocking, vendorId, minAgeHours, overdueIds, shipByOverdue,
  q,
} = {}) {
  const filter = {};
  if (orderId) filter.orderId = orderId;
  if (orderItemId) filter.orderItemId = orderItemId;
  if (shopId) filter.shopId = shopId;
  if (shopIds && shopIds.length) filter.shopId = { $in: shopIds };
  if (status) filter.status = status;
  if (caseType) filter.caseType = caseType;
  if (severity) filter.severity = severity;
  if (source) filter.source = source === 'LEGACY' ? {$in:['LEGACY',null]} : source;
  if (reasonCode) filter.reasonCode=reasonCode;
  if (blocking !== undefined) filter.blocking = blocking ? {$ne:false} : false;
  if (minAgeHours != null) {
    const cutoff = new Date(Date.now() - minAgeHours * 3600000);
    filter.$and=[{$or:[{firstDetectedAt:{$lte:cutoff}},{firstDetectedAt:null,createdAt:{$lte:cutoff}}]}];
  }
  if (visibleOrderIds) (filter.$and ||= []).push({ orderId: { $in: visibleOrderIds } });
  if (sellerItemIds) (filter.$and ||= []).push({ orderItemId: { $in: [null, ...sellerItemIds] } });
  if (vendorId && inferredVendorCaseIds?.length) {
    (filter.$and ||= []).push({ $or: [
      { vendorId },
      { vendorId: null, _id: { $in: inferredVendorCaseIds } },
    ] });
  } else if (vendorId) filter.vendorId = vendorId;
  if (overdueIds) (filter.$and ||= []).push({ orderId: shipByOverdue ? {$in:overdueIds} : {$nin:overdueIds} });
  const qRegex = toRegex(q);
  if (qRegex) filter.$or = [{ title: qRegex }, { description: qRegex }, { caseType: qRegex }];
  return filter;
}

async function create(payload, { session } = {}) {
  if (!session) {
    const doc = await OrderCase.create(payload);
    return doc.toObject();
  }
  const [doc] = await OrderCase.create([payload], { session });
  return doc.toObject();
}

async function findById(caseId) {
  return OrderCase.findById(caseId).lean();
}

async function findOpenByOrderAndType(orderId, caseType, orderItemId) {
  // Compatibility writers can reuse an unclassified blocker, never a warning or a staff case.
  return OrderCase.findOne({
    orderId, caseType, orderItemId: orderItemId || null, status: 'OPEN',
    source: { $in: ['SYSTEM', 'LEGACY', null] }, reasonCode: null, blocking: { $ne: false },
  }).sort({ source: -1 }).lean();
}

async function listOpenByOrder(orderId, { session } = {}) {
  const query = OrderCase.find({orderId,status:'OPEN'});
  if(session) query.session(session);
  return query.sort({createdAt:1,_id:1}).lean();
}

async function list({ page = 1, limit = 20, ...filters } = {}) {
  const filter = buildFilter(filters);
  const [items, total] = await Promise.all([
    OrderCase.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    OrderCase.countDocuments(filter),
  ]);
  return toPaginatedResult({ items, total, page, limit });
}

async function update(caseId, patch, { session, expectedStatus } = {}) {
  return OrderCase.findOneAndUpdate(
    { _id: caseId, ...(expectedStatus ? { status: expectedStatus } : {}) },
    { $set: patch },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function addComment(caseId, comment, { session } = {}) {
  return OrderCase.findByIdAndUpdate(
    caseId,
    { $push: { comments: comment } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
}

async function countOpenByOrder(orderId, { session } = {}) {
  return OrderCase.countDocuments({ orderId, status: 'OPEN' }).session(session || null);
}

async function listLatestOpenByOrderIds(orderIds = [], { session } = {}) {
  if (!orderIds.length) return [];
  const query = OrderCase.aggregate([
    { $match: { orderId: { $in: orderIds.map(id=>new Types.ObjectId(String(id))) }, status: 'OPEN' } },
    { $set: { blocking: { $ifNull: ['$blocking',true] } } },
    { $sort: { orderId: 1, blocking:-1, createdAt: -1, _id: -1 } },
    { $group: { _id: '$orderId', case: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$case' } },
  ]);
  return session ? query.session(session) : query;
}

module.exports = {
  missingVendorCases(filters, after, limit) {
    return OrderCase.find({ ...buildFilter(filters), vendorId: null, ...(after && { _id: { $gt: after } }) })
      .select('orderId orderItemId shopId vendorSubmissionId').sort({ _id: 1 }).limit(limit).lean();
  },
  candidateOrders: filters => OrderCase.distinct('orderId',buildFilter(filters)),
  async latestSystemCase(deduplicationKey, session) {
    return OrderCase.findOne({deduplicationKey,source:'SYSTEM'}).sort({evidenceAt:-1,_id:-1}).session(session || null).lean();
  },
  async evidence(key,session) {
    return require('../models/orderCaseEvidence.model').findById(key).session(session||null).lean();
  },
  async remember(key, signal, session) {
    await require('../models/orderCaseEvidence.model').updateOne({_id:key},{$set:{evidenceAt:signal.evidenceAt,eventId:signal.eventId||null}}, {session,upsert:true});
  },
  create,
  findById,
  findOpenByOrderAndType,
  listOpenByOrder,
  list,
  update,
  addComment,
  countOpenByOrder,
  listLatestOpenByOrderIds,
  buildFilter,
};
