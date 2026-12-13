const mongoose = require('mongoose');
const Job = require('../models/listingImageSyncJob.model');
const Schedule = require('../models/listingImageSyncSchedule.model');

async function createJob({ shopId, agentId, candidates, autoAssign = false }) {
  return (await Job.create({ shopId, agentId, autoAssign, activeShopKey: String(shopId), items: candidates.map((row) => ({ listingId: row._id, asin: row.asin, marketplaceCode: row.marketplaceCode })) })).toObject();
}
function findJob(id, { itemId, ownershipOnly = false } = {}) {
  const query = Job.findById(id);
  if (ownershipOnly || itemId !== undefined) {
    const projection = { shopId: 1, agentId: 1 };
    if (mongoose.isObjectIdOrHexString(itemId)) {
      projection.items = { $elemMatch: { _id: new mongoose.Types.ObjectId(itemId) } };
    }
    query.select(projection);
  }
  return query.lean();
}
function findActiveJobByShop(shopId) { return Job.findOne({ activeShopKey: String(shopId) }).lean(); }
function listJobShopIds() { return Job.distinct('shopId'); }
function appendCandidates(job, candidates) {
  return Job.findOneAndUpdate(
    // Concurrent appends must re-read the items before deduplicating.
    { _id: job._id, status: { $in: ['QUEUED', 'RUNNING', 'PAUSED'] }, items: { $size: job.items.length } },
    { $push: { items: { $each: candidates.map((row) => ({ listingId: row._id, asin: row.asin, marketplaceCode: row.marketplaceCode })) } } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}
async function listJobs({ shopIds, shopId, page = 1, limit = 20 }) {
  const filter = { shopId: shopId ? { $in: shopIds.filter((id) => String(id) === String(shopId)) } : { $in: shopIds } };
  const [items, total] = await Promise.all([Job.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), Job.countDocuments(filter)]);
  return { items, total, page, limit };
}
function listActiveJobs() { return Job.find({ status: { $in: ['QUEUED', 'RUNNING'] } }).sort({ createdAt: 1, _id: 1 }).lean(); }
function acquireDispatch(id, token, now) {
  return Job.findOneAndUpdate({ _id: id, status: { $in: ['QUEUED', 'RUNNING'] }, $or: [{ dispatchUntil: null }, { dispatchUntil: { $lte: now } }] },
    { $set: { dispatchToken: token, dispatchUntil: new Date(now.getTime() + 60000) } }, { returnDocument: 'after' }).lean();
}
function releaseDispatch(id, token) { return Job.updateOne({ _id: id, dispatchToken: token }, { $set: { dispatchUntil: null }, $unset: { dispatchToken: 1 } }); }
function reserveBatch(job, token, itemIds, agentId) {
  const commandId = new mongoose.Types.ObjectId();
  return Job.findOneAndUpdate({ _id: job._id, dispatchToken: token, batchCommandId: null, status: { $in: ['QUEUED', 'RUNNING'] } },
    { $set: { agentId, batchCommandId: commandId, status: 'RUNNING', 'items.$[item].commandId': commandId }, $unset: { 'items.$[item].startedAt': 1 } },
    { arrayFilters: [{ 'item._id': { $in: itemIds }, 'item.status': 'PENDING' }], returnDocument: 'after' }).lean();
}
function clearBatch(job, token) {
  return Job.findOneAndUpdate({ _id: job._id, batchCommandId: job.batchCommandId, dispatchToken: token, status: { $in: ['QUEUED', 'RUNNING'] } },
    { $set: { status: 'QUEUED', batchCommandId: null, 'items.$[item].commandId': null, 'items.$[item].resultUntil': null, 'items.$[item].resultToken': null }, $unset: { 'items.$[item].startedAt': 1 } },
    { arrayFilters: [{ 'item.commandId': job.batchCommandId, 'item.status': 'PENDING' }], returnDocument: 'after' }).lean();
}
function finishJob(id) {
  return Job.findOneAndUpdate({ _id: id, status: { $in: ['QUEUED', 'RUNNING'] }, items: { $not: { $elemMatch: { status: 'PENDING' } } } }, [
    { $set: { status: { $cond: [{ $in: ['FAILED', '$items.status'] }, 'COMPLETED_WITH_ERRORS', 'COMPLETED'] }, activeShopKey: '$$REMOVE', updatedAt: '$$NOW' } },
  ], { returnDocument: 'after', updatePipeline: true }).lean();
}
async function markItemStarted({ _id: commandId, imageSyncJobId, shopId, agentId, leaseExpiresAt }, itemId) {
  const filter = {
    _id: imageSyncJobId, shopId, agentId, status: 'RUNNING', batchCommandId: commandId,
    $expr: { $lt: ['$$NOW', leaseExpiresAt] },
    items: { $elemMatch: { _id: itemId, commandId, status: 'PENDING', startedAt: null } },
  };
  const result = await Job.updateOne(filter, { $currentDate: { 'items.$.startedAt': true } });
  if (result.matchedCount === 1) return true;
  filter.items.$elemMatch.startedAt = { $type: 'date' };
  return Boolean(await Job.exists(filter));
}
async function acquireItem(jobId, itemId, commandId, token, until) {
  const result = await Job.updateOne({ _id: jobId, items: { $elemMatch: { _id: itemId, commandId, status: 'PENDING', $or: [{ resultUntil: null }, { resultUntil: { $lte: new Date() } }] } } },
    { $set: { 'items.$.resultToken': token, 'items.$.resultUntil': until } });
  return result.modifiedCount === 1;
}
function releaseItem(jobId, itemId, token) {
  return Job.updateOne({ _id: jobId, items: { $elemMatch: { _id: itemId, resultToken: token } } }, { $set: { 'items.$.resultToken': null, 'items.$.resultUntil': null } });
}
async function acknowledge(jobId, itemId, commandId, result, token) {
  const patch = { ...result, completedAt: new Date(), resultToken: null, resultUntil: null };
  const updated = await Job.updateOne(
    { _id: jobId, items: { $elemMatch: { _id: itemId, commandId, status: 'PENDING', resultToken: token } } },
    { $set: Object.fromEntries(Object.entries(patch).map(([key, value]) => [`items.$.${key}`, value])) },
    { runValidators: true },
  );
  return updated.matchedCount === 1;
}
function changeJob(job, action, errorMessage = null) {
  const filter = { _id: job._id, status: job.status };
  if (action === 'pause') return Job.findOneAndUpdate(filter, { $set: { status: 'PAUSED', errorMessage } }, { returnDocument: 'after' }).lean();
  const patch = { status: 'QUEUED', activeShopKey: String(job.shopId), errorMessage: null };
  if (action === 'retry') {
    filter.items = { $elemMatch: { status: 'FAILED' } };
    return Job.findOneAndUpdate(filter, { $set: { ...patch, 'items.$[item].status': 'PENDING', 'items.$[item].commandId': null, 'items.$[item].errorCode': null, 'items.$[item].errorMessage': null, 'items.$[item].completedAt': null }, $unset: { 'items.$[item].startedAt': 1 } },
      { arrayFilters: [{ 'item.status': 'FAILED' }], returnDocument: 'after' }).lean();
  }
  return Job.findOneAndUpdate(filter, { $set: patch }, { returnDocument: 'after' }).lean();
}
function listSchedules(shopIds) { return Schedule.find({ shopId: { $in: shopIds } }).sort({ createdAt: 1 }).lean(); }
function upsertSchedule(agent, enabled, now) { return Schedule.findOneAndUpdate({ agentId: agent._id }, { $set: { shopId: agent.shopId, enabled, nextRunAt: now, lastError: null } }, { upsert: true, returnDocument: 'after' }).lean(); }
function dueSchedules(now) { return Schedule.find({ enabled: true, nextRunAt: { $lte: now } }).lean(); }
function claimSchedule(id, now) { return Schedule.findOneAndUpdate({ _id: id, enabled: true, nextRunAt: { $lte: now } }, { $set: { nextRunAt: new Date(now.getTime() + 86400000), lastError: null } }, { returnDocument: 'after' }).lean(); }
function scheduleError(id, message) { return Schedule.updateOne({ _id: id }, { $set: { lastError: message } }); }
module.exports = { acquireItem, releaseItem, createJob, findJob, findActiveJobByShop, appendCandidates, listJobShopIds, listJobs, listActiveJobs, acquireDispatch, releaseDispatch, reserveBatch, clearBatch, finishJob, markItemStarted, acknowledge, changeJob, listSchedules, upsertSchedule, dueSchedules, claimSchedule, scheduleError };
