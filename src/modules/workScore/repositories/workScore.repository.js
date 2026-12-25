const mongoose = require('mongoose');
const WorkScore = require('../models/workScore.model');
const { workScoreSourceTypes, workScoreStatuses } = require('../constants/workScore.constants');
const { getPaginationOffset, normalizePagination } = require('../../../shared/utils/pagination');
const { buildCaseInsensitiveContainsRegex } = require('../../../shared/utils/search');

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function endOfDay(value) {
  const date = new Date(value);
  date.setUTCHours(23, 59, 59, 999);
  return date;
}

function scoreField(batchSearch) {
  return batchSearch.field === 'sku' ? 'contextSnapshot.sku' : 'contextSnapshot.externalOrderId';
}

function buildMatch(query = {}) {
  const match = query.scoreStatus === 'ALL'
    ? {}
    : { status: query.scoreStatus || workScoreStatuses.ACTIVE };
  if (query.shopId) match.shopId = toObjectId(query.shopId);
  if (query.shopIds) match.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.scoreTeams) {
    // Idea scores belong to the original design team even when the worker transfers.
    const scopes = [
      { shopId: { $ne: null }, workerId: { $in: query.workerIds.map(toObjectId) } },
      { shopId: null, 'contextSnapshot.ideaScope': 'TEAM', 'contextSnapshot.designTeamId': { $in: query.scoreTeams } },
    ];
    if (query.managerShopIds) scopes.push({ shopId: { $in: query.managerShopIds.map(toObjectId) } });
    if (query.selfId) scopes.push({
      workerId: toObjectId(query.selfId),
      ...(query.selfShopIds ? { shopId: { $in: query.selfShopIds.map(toObjectId) } } : {}),
    });
    match.$and = [{ $or: scopes }];
  } else if (query.workerIds) match.workerId = { $in: query.workerIds.map(toObjectId) };
  for (const field of ['workerId', 'sourceTaskId', 'sourceType', 'scoreLevel']) {
    if (query[field]) match[field] = ['workerId', 'sourceTaskId'].includes(field) ? toObjectId(query[field]) : query[field];
  }
  if (query.taskType) match['contextSnapshot.taskType'] = query.taskType;
  if (query.scaleDifficultyLevel) {
    (match.$and ??= []).push({
      $or: [
        { 'contextSnapshot.scaleDifficultyLevel': query.scaleDifficultyLevel },
        { 'contextSnapshot.difficulty': query.scaleDifficultyLevel },
      ],
    });
  }
  if (query.batchSearch) match[scoreField(query.batchSearch)] = { $in: query.batchSearch.values };
  const search = buildCaseInsensitiveContainsRegex(query.search);
  if (search) {
    match.$or = [
      { workerName: search },
      { 'contextSnapshot.sku': search },
      { 'contextSnapshot.title': search },
      { 'contextSnapshot.externalOrderId': search },
      { 'contextSnapshot.slotLabel': search },
    ];
  }
  if (query.dateFrom || query.dateTo) {
    match.scoredAt = {
      ...(query.dateFrom ? { $gte: new Date(query.dateFrom) } : {}),
      ...(query.dateTo ? { $lte: endOfDay(query.dateTo) } : {}),
    };
  }
  return match;
}

async function upsertSourceScore(payload) {
  const key = {
    sourceType: payload.sourceType,
    sourceTaskId: payload.sourceTaskId,
    sourceUnitId: payload.sourceUnitId,
    assetId: payload.assetId,
  };
  try {
    return await WorkScore.findOneAndUpdate(
      key,
      { $setOnInsert: payload },
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, runValidators: true },
    ).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return WorkScore.findOne(key).lean();
  }
}

function findById(id) {
  return WorkScore.findOne({ _id: id }).lean();
}

function findBySourceKey(key) {
  return WorkScore.findOne(key).lean();
}

async function list(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const match = buildMatch(query);
  const sortBy = ['scoredAt', 'finalPoints', 'updatedAt'].includes(query.sortBy)
    ? query.sortBy
    : 'scoredAt';
  const direction = query.sortOrder === 'asc' ? 1 : -1;
  const [items, total, batchMatched] = await Promise.all([
    WorkScore.find(match)
      .sort({ [sortBy]: direction, _id: direction })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    WorkScore.countDocuments(match),
    query.batchSearch ? WorkScore.distinct(scoreField(query.batchSearch), match) : null,
  ]);
  return { items, total, page, limit, ...(batchMatched && { batchMatched }) };
}

async function summarize(query = {}) {
  const [summary = {}] = await WorkScore.aggregate([
    { $match: buildMatch(query) },
    {
      $facet: {
        totals: [{ $group: { _id: null, totalPoints: { $sum: '$finalPoints' }, totalFiles: { $sum: 1 } } }],
        bySourceType: [{ $group: { _id: '$sourceType', totalPoints: { $sum: '$finalPoints' }, totalFiles: { $sum: 1 } } }],
        byWorker: [
          { $group: { _id: '$workerId', workerName: { $first: '$workerName' }, totalPoints: { $sum: '$finalPoints' }, totalFiles: { $sum: 1 } } },
          { $sort: { totalPoints: -1, totalFiles: -1, workerName: 1 } },
          { $limit: 20 },
        ],
        byTaskType: [{ $group: { _id: '$contextSnapshot.taskType', totalPoints: { $sum: '$finalPoints' }, totalFiles: { $sum: 1 } } }],
        byDifficulty: [{ $group: { _id: '$contextSnapshot.scaleDifficultyLevel', totalPoints: { $sum: '$finalPoints' }, totalFiles: { $sum: 1 } } }],
      },
    },
  ]);
  const totals = summary.totals?.[0] || {};
  return {
    totalPoints: totals.totalPoints || 0,
    totalFiles: totals.totalFiles || 0,
    bySourceType: summary.bySourceType || [],
    byWorker: summary.byWorker || [],
    byTaskType: summary.byTaskType || [],
    byDifficulty: summary.byDifficulty || [],
  };
}

function adjust(id, expectedVersion, patch) {
  return WorkScore.findOneAndUpdate(
    { _id: id, __v: expectedVersion },
    { $set: patch, $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

// Match the complete unique source key. Expose only the current values needed by Design.
function designScoreLookup() {
  return {
    $lookup: {
      from: WorkScore.collection.name,
      let: { task: '$taskId', unit: '$submissionId', asset: '$assetId' },
      pipeline: [
        { $match: {
          sourceType: workScoreSourceTypes.DESIGN_SUBMISSION,
          $expr: { $and: [
            { $eq: ['$sourceTaskId', '$$task'] },
            { $eq: ['$sourceUnitId', '$$unit'] },
            { $eq: ['$assetId', '$$asset'] },
          ] },
        } },
        { $project: {
          _id: 0, finalPoints: 1, scoreLevel: 1, status: 1, updatedAt: 1,
          lastChange: { $last: '$adjustments' },
          lastOverride: { $last: { $filter: {
            input: '$adjustments', as: 'a', cond: { $eq: ['$$a.type', 'OVERRIDE'] },
          } } },
        } },
      ],
      as: 'currentScore',
    },
  };
}

module.exports = { adjust, designScoreLookup, findById, findBySourceKey, list, summarize, upsertSourceScore };
