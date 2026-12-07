const { getPaginationOffset, toPaginatedResult } = require('../../../../shared/utils/pagination');
const ExternalOrderImportJob = require('../models/externalOrderImportJob.model');
const {
  externalOrderImportJobStatuses,
} = require('../constants/externalOrderImportStatuses');

function toUpperDate(value) {
  return new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value);
}

function buildFilter({ source, sourceType, shopId, shopIds, status, dateFrom, dateTo } = {}) {
  const filter = {};
  if (source) filter.source = source;
  if (sourceType) filter.sourceType = sourceType;
  if (shopId) filter.shopId = shopId;
  if (shopIds && shopIds.length > 0) filter.shopId = { $in: shopIds };
  if (status) filter.status = status;
  if (dateFrom || dateTo) {
    filter.createdAt = {
      ...(dateFrom && { $gte: new Date(dateFrom) }),
      ...(dateTo && { $lte: toUpperDate(dateTo) }),
    };
  }
  return filter;
}

async function create(payload) {
  const document = await ExternalOrderImportJob.create(payload);
  return document.toObject();
}

async function findById(jobId) {
  return ExternalOrderImportJob.findById(jobId).lean();
}

async function findByIdempotency({ shopId, source, idempotencyKey }) {
  return ExternalOrderImportJob.findOne({ shopId, source, idempotencyKey }).lean();
}

async function findIds(filters = {}) {
  return ExternalOrderImportJob.distinct('_id', buildFilter(filters));
}

async function findShopIdsByIds(jobIds = []) {
  if (jobIds.length === 0) return [];
  return ExternalOrderImportJob.find({ _id: { $in: jobIds } })
    .select({ _id: 1, shopId: 1 })
    .lean();
}

async function updateStatus(jobId, status, patch = {}) {
  // A cleanup transaction may have archived the job after the worker loaded it.
  return ExternalOrderImportJob.findOneAndUpdate(
    { _id: jobId, skippedArchiveSha256: { $exists: false } },
    { $set: { status, ...patch } },
    { returnDocument: 'after', runValidators: true },
  ).lean().orFail();
}

async function updateCounters(jobId, countersPatch) {
  return ExternalOrderImportJob.findByIdAndUpdate(
    jobId,
    { $set: countersPatch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function list({ page = 1, limit = 20, ...filters } = {}) {
  const filter = buildFilter(filters);
  const [items, total] = await Promise.all([
    ExternalOrderImportJob.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    ExternalOrderImportJob.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listStaleActive({ cutoff, limit = 50 } = {}) {
  return ExternalOrderImportJob.find({
    status: {
      $in: [
        externalOrderImportJobStatuses.PARSING,
        externalOrderImportJobStatuses.IMPORTING,
      ],
    },
    updatedAt: { $lte: cutoff },
  })
    .sort({ updatedAt: 1, _id: 1 })
    .limit(limit)
    .lean();
}

module.exports = {
  async attachSourceIfMissing(jobId, sourceFileId) {
    const updated = await ExternalOrderImportJob.findOneAndUpdate({ _id: jobId, sourceFileId: null }, { $set: { sourceFileId } }, { returnDocument: 'after', runValidators: true }).lean();
    return updated || findById(jobId);
  },
  create,
  findById,
  findByIdempotency,
  findIds,
  findShopIdsByIds,
  updateStatus,
  updateCounters,
  list,
  listStaleActive,
};
