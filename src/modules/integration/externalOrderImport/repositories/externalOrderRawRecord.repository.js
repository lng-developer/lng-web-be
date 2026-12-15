const mongoose = require('mongoose');
const { getPaginationOffset, toPaginatedResult } = require('../../../../shared/utils/pagination');
const ExternalOrderRawRecord = require('../models/externalOrderRawRecord.model');
const ExternalOrderImportJob = require('../models/externalOrderImportJob.model');

function buildFilter({ importJobId, externalOrderId, importStatus, normalizeStatus, postImportStatus } = {}) {
  const filter = {};
  if (importJobId) filter.importJobId = importJobId;
  if (externalOrderId) filter.externalOrderId = externalOrderId;
  if (importStatus) filter.importStatus = importStatus;
  if (normalizeStatus) filter.normalizeStatus = normalizeStatus;
  if (postImportStatus) filter.postImportStatus = postImportStatus;
  return filter;
}

async function create(payload) {
  const document = await ExternalOrderRawRecord.create(payload);
  return document.toObject();
}

async function createMany(payloads = []) {
  if (!payloads.length) return [];
  return ExternalOrderRawRecord.insertMany(payloads, { ordered: false });
}

async function findById(rawRecordId) {
  return ExternalOrderRawRecord.findById(rawRecordId).lean();
}

async function findImportedItem(importJobId, externalOrderId, externalItemId) {
  return ExternalOrderRawRecord.findOne({ importJobId, externalOrderId, externalItemId, importStatus: 'IMPORTED', orderItemId: { $ne: null } }).lean();
}

async function findByIds(rawRecordIds = []) {
  if (!rawRecordIds.length) return [];
  return ExternalOrderRawRecord.find({ _id: { $in: rawRecordIds } }).lean();
}

async function findByJobAndRow(importJobId, rowNumber) {
  return ExternalOrderRawRecord.findOne({ importJobId, rowNumber }).lean();
}

async function updateNormalizeResult(rawRecordId, patch) {
  return ExternalOrderRawRecord.findByIdAndUpdate(
    rawRecordId,
    { $set: patch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function updateImportResult(rawRecordId, patch) {
  return ExternalOrderRawRecord.findByIdAndUpdate(
    rawRecordId,
    { $set: patch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function markUnchangedOrdersSkipped(jobId, rows) {
  return ExternalOrderRawRecord.bulkWrite(rows.map(({ rawRecordId, orderId }) => ({
    updateOne: {
      filter: { _id: rawRecordId, importJobId: jobId, importStatus: { $in: ['PENDING', 'FAILED'] } },
      update: { $set: { importStatus: 'SKIPPED', postImportStatus: 'SKIPPED', orderId, errorCode: null, errorMessage: null } },
    },
  })), { ordered: false });
}

async function updatePostImportResult(rawRecordId, patch, { incrementAttempts = false } = {}) {
  const update = { $set: patch };
  if (incrementAttempts) update.$inc = { postImportAttempts: 1 };
  return ExternalOrderRawRecord.findByIdAndUpdate(
    rawRecordId,
    update,
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function markStepRecordsQueued(rawRecordIds, patch) {
  return ExternalOrderRawRecord.updateMany(
    { _id: { $in: rawRecordIds }, postImportStatus: { $in: ['PENDING', 'FAILED'] }, postImportLeaseToken: null },
    { $set: patch },
  );
}

async function claimPostImportRecords(rawRecordIds = [], leaseToken, { now = new Date(), leaseMs = 5 * 60 * 1000 } = {}) {
  const ids = [...new Set(rawRecordIds.filter(Boolean).map(String))];
  if (!ids.length) return false;

  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const filter = {
    _id: { $in: ids },
    $and: [
      {
        $or: [
          { postImportStatus: { $in: ['QUEUED', 'FAILED'] } },
          { postImportStatus: 'PENDING', postImportStep: { $ne: null } },
          { postImportStatus: 'PROCESSING', postImportLeaseExpiresAt: { $lte: now } },
        ],
      },
      {
        $or: [
          { postImportLeaseExpiresAt: null },
          { postImportLeaseExpiresAt: { $lte: now } },
        ],
      },
    ],
  };
  const update = {
    $set: {
      postImportStatus: 'PROCESSING',
      postImportStartedAt: now,
      postImportFinishedAt: null,
      postImportErrorCode: null,
      postImportErrorMessage: null,
      postImportLeaseToken: leaseToken,
      postImportLeaseExpiresAt: leaseExpiresAt,
    },
    $inc: { postImportAttempts: 1 },
  };
  const result = await ExternalOrderRawRecord.updateMany(filter, update);
  return result.modifiedCount === ids.length;
}

async function updatePostImportResultForLease(rawRecordId, leaseToken, patch) {
  return ExternalOrderRawRecord.findOneAndUpdate(
    { _id: rawRecordId, postImportLeaseToken: leaseToken },
    {
      $set: {
        ...patch,
        postImportLeaseToken: null,
        postImportLeaseExpiresAt: null,
      },
    },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function findPostImportStepRecords(importJobId, orderItemId) {
  return ExternalOrderRawRecord.find({ importJobId, orderItemId, importStatus: 'IMPORTED', postImportStep: { $ne: null } })
    .select('_id source postImportStep postImportStatus').lean();
}

async function checkpointPostImportStep(rawRecordIds, leaseToken, postImportStep) {
  const result = await ExternalOrderRawRecord.updateMany(
    { _id: { $in: rawRecordIds }, postImportLeaseToken: leaseToken },
    { $set: { postImportStep } },
  );
  if (result.matchedCount !== rawRecordIds.length) throw new Error('Post-import lease no longer held');
}

const mappingReview = {
  importStatus: 'IMPORTED',
  postImportStatus: 'FAILED',
  postImportStep: 'MAPPING',
  postImportErrorCode: 'MAPPING_REVIEW_REQUIRED',
  postImportLeaseToken: null,
  postImportLeaseExpiresAt: null,
};

function listMappingReviews({ afterId, limit = 50 } = {}) {
  return ExternalOrderRawRecord.find({
    ...mappingReview,
    orderItemId: { $ne: null },
    ...(afterId ? { _id: { $gt: afterId } } : {}),
  }).select('_id orderItemId').sort({ _id: 1 }).limit(limit).lean();
}

async function completeManualMapping(plan, taskId) {
  // Copy the old failure and clear it in the same conditional write, even for duplicate import rows.
  const result = await ExternalOrderRawRecord.updateMany({
    ...mappingReview,
    orderId: plan.orderId,
    orderItemId: plan.orderItemId,
    postImportFinishedAt: { $lte: plan.resolvedAt },
  }, [{ $set: {
    manualMappingResolution: {
      previousErrorCode: '$postImportErrorCode',
      previousErrorMessage: '$postImportErrorMessage',
      failedAt: '$postImportFinishedAt',
      fulfillmentPlanId: new mongoose.Types.ObjectId(plan.id),
      productionTaskId: new mongoose.Types.ObjectId(taskId),
      mappedAt: new Date(plan.resolvedAt),
      reconciledAt: '$$NOW',
    },
    postImportStatus: 'COMPLETED',
    postImportStep: 'PRODUCTION',
    postImportFinishedAt: '$$NOW',
    postImportErrorCode: null,
    postImportErrorMessage: null,
  } }], { updatePipeline: true });
  return result.modifiedCount;
}

async function listStalePostImportRecords({ cutoff, limit = 50 } = {}) {
  return ExternalOrderRawRecord.find({
    importStatus: 'IMPORTED',
    $or: [
      { postImportStatus: 'PENDING', postImportStep: { $ne: null }, updatedAt: { $lte: cutoff } },
      { postImportStatus: 'QUEUED', postImportQueuedAt: { $lte: cutoff } },
      { postImportStatus: 'PROCESSING', postImportLeaseExpiresAt: { $lte: cutoff } },
    ],
  })
    .sort({ postImportQueuedAt: 1, postImportStartedAt: 1, _id: 1 })
    .limit(limit)
    .lean();
}

async function listByJob(importJobId, { page = 1, limit = 20, ...filters } = {}) {
  const filter = buildFilter({ ...filters, importJobId });
  const [items, total] = await Promise.all([
    ExternalOrderRawRecord.find(filter)
      .sort({ rowNumber: 1, _id: 1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    ExternalOrderRawRecord.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listAllByJob(importJobId, filters = {}) {
  return ExternalOrderRawRecord.find(buildFilter({ ...filters, importJobId }))
    .sort({ rowNumber: 1, _id: 1 })
    .lean();
}

async function countStatusesByJob(importJobId) {
  const jobObjectId = mongoose.Types.ObjectId.isValid(importJobId)
    ? new mongoose.Types.ObjectId(importJobId)
    : importJobId;
  const rows = await ExternalOrderRawRecord.aggregate([
    { $match: { importJobId: jobObjectId } },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        normalizePending: { $sum: { $cond: [{ $eq: ['$normalizeStatus', 'PENDING'] }, 1, 0] } },
        normalized: { $sum: { $cond: [{ $eq: ['$normalizeStatus', 'NORMALIZED'] }, 1, 0] } },
        normalizeFailed: { $sum: { $cond: [{ $eq: ['$normalizeStatus', 'FAILED'] }, 1, 0] } },
        normalizeSkipped: { $sum: { $cond: [{ $eq: ['$normalizeStatus', 'SKIPPED'] }, 1, 0] } },
        importPending: { $sum: { $cond: [{ $eq: ['$importStatus', 'PENDING'] }, 1, 0] } },
        imported: { $sum: { $cond: [{ $eq: ['$importStatus', 'IMPORTED'] }, 1, 0] } },
        importFailed: { $sum: { $cond: [{ $eq: ['$importStatus', 'FAILED'] }, 1, 0] } },
        importSkipped: { $sum: { $cond: [{ $eq: ['$importStatus', 'SKIPPED'] }, 1, 0] } },
        postImportPending: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'PENDING'] }, 1, 0] } },
        postImportQueued: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'QUEUED'] }, 1, 0] } },
        postImportProcessing: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'PROCESSING'] }, 1, 0] } },
        postImportCompleted: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'COMPLETED'] }, 1, 0] } },
        postImportFailed: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'FAILED'] }, 1, 0] } },
        importedPostImportSkipped: { $sum: { $cond: [{ $and: [
          { $eq: ['$importStatus', 'IMPORTED'] }, { $eq: ['$postImportStatus', 'SKIPPED'] },
        ] }, 1, 0] } },
        postImportSkipped: { $sum: { $cond: [{ $eq: ['$postImportStatus', 'SKIPPED'] }, 1, 0] } },
      },
    },
  ]);

  return rows[0] || { total: 0 };
}

async function listByExternalOrderId(externalOrderId) {
  return ExternalOrderRawRecord.find({ externalOrderId })
    .sort({ rowNumber: 1, _id: 1 })
    .lean();
}

function skippedAmazonRowFilter(importJobId) {
  return { importJobId, source: 'AMAZON_EXTENSION_REPORT', importStatus: 'SKIPPED', postImportStatus: 'SKIPPED' };
}

function skippedAmazonPayloadFilter(importJobId) {
  return { ...skippedAmazonRowFilter(importJobId), rawRecord: { $exists: true } };
}

function streamSkippedAmazonRows(jobId) {
  return ExternalOrderRawRecord.find(skippedAmazonRowFilter(jobId)).select('-rawRecord')
    .sort({ rowNumber: 1, _id: 1 }).lean().cursor();
}

async function publishSkippedAmazonArchive(job, rows, sha256) {
  return ExternalOrderImportJob.db.transaction(async (session) => {
    const total = await ExternalOrderRawRecord.countDocuments({ importJobId: job._id }).session(session);
    if (total !== job.totalRecords) return false;
    const publication = await ExternalOrderImportJob.updateOne({
      _id: job._id,
      source: job.source,
      status: 'COMPLETED',
      updatedAt: job.updatedAt,
      parsedCount: job.parsedCount,
      totalRecords: job.totalRecords,
      importedCount: job.importedCount,
      skippedCount: rows.length,
      failedCount: 0,
      skippedArchiveSha256: { $exists: false },
    }, { $set: { skippedArchiveSha256: sha256 } }, { session, runValidators: true });
    if (!publication.modifiedCount) return false;

    const deletion = await ExternalOrderRawRecord.deleteMany({
      ...skippedAmazonRowFilter(job._id),
      _id: { $in: rows.map(({ _id }) => _id) },
    }, { session });
    if (deletion.deletedCount !== rows.length) throw new Error('Skipped import rows changed before archive publication');
    return true;
  });
}

function listSkippedAmazonPayloads(importJobId) {
  return ExternalOrderRawRecord.find(skippedAmazonPayloadFilter(importJobId))
    .select('_id rowNumber rawRecordHash').lean();
}

async function removeSkippedAmazonPayloads(importJobId, rows) {
  const filter = skippedAmazonPayloadFilter(importJobId);
  const result = await ExternalOrderRawRecord.bulkWrite(rows.map(({ _id, rowNumber, rawRecordHash }) => ({
    updateOne: {
      filter: { ...filter, _id, rowNumber, rawRecordHash },
      update: { $unset: { rawRecord: 1 } },
      timestamps: false,
    },
  })), { ordered: false });
  return result.modifiedCount;
}

module.exports = {
  streamSkippedAmazonRows,
  publishSkippedAmazonArchive,
  listSkippedAmazonPayloads,
  removeSkippedAmazonPayloads,
  async summarizeOutcomes(jobIds) {
    return ExternalOrderRawRecord.aggregate([
      { $match: { importJobId: { $in: jobIds.map(id => new mongoose.Types.ObjectId(id)) }, importStatus: 'IMPORTED' } },
      { $group: { _id: { job: '$importJobId', order: '$externalOrderId' }, outcomes: { $addToSet: { $ifNull: ['$orderImportOutcome', 'UNKNOWN'] } } } },
      { $group: { _id: '$_id.job',
        createdOrders: { $sum: { $cond: [{ $in: ['CREATED', '$outcomes'] }, 1, 0] } },
        updatedOrders: { $sum: { $cond: [{ $and: [{ $in: ['UPDATED', '$outcomes'] }, { $not: [{ $in: ['CREATED', '$outcomes'] }] }] }, 1, 0] } },
        unknownOrders: { $sum: { $cond: [{ $in: ['UNKNOWN', '$outcomes'] }, 1, 0] } },
      } },
    ]);
  },
  findImportedItem,
  create,
  createMany,
  findById,
  findByIds,
  findByJobAndRow,
  updateNormalizeResult,
  updateImportResult,
  markUnchangedOrdersSkipped,
  updatePostImportResult,
  markStepRecordsQueued,
  claimPostImportRecords,
  updatePostImportResultForLease,
  listStalePostImportRecords,
  listMappingReviews,
  completeManualMapping,
  findPostImportStepRecords,
  checkpointPostImportStep,
  listAllByJob,
  countStatusesByJob,
  listByJob,
  listByExternalOrderId,
};
