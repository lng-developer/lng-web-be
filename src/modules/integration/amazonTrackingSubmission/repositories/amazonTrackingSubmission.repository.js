const AmazonTrackingSubmission = require('../models/amazonTrackingSubmission.model');
const { getPaginationOffset, toPaginatedResult } = require('../../../../shared/utils/pagination');

async function create(payload) {
  const doc = await AmazonTrackingSubmission.create(payload);
  return doc.toObject();
}

async function findById(id) {
  return AmazonTrackingSubmission.findById(id).lean();
}

async function findShipDatesByIds(shopId, submissionIds) {
  return AmazonTrackingSubmission.find({ shopId, _id: { $in: submissionIds } })
    .select('rows.shipmentId rows.shipDate').lean();
}

async function findDraftByChecksum(shopId, checksum) {
  return AmazonTrackingSubmission.findOne({ shopId, checksum, status: 'DRAFT', explicitTrackingData: true }).lean();
}

async function findByCommandId(commandId) {
  return AmazonTrackingSubmission.findOne({ commandId }).lean();
}

function withTransaction(operation) {
  return AmazonTrackingSubmission.db.transaction(operation);
}

async function updateById(id, patch, { expectedStatus, session } = {}) {
  return AmazonTrackingSubmission.findOneAndUpdate(
    { _id: id, ...(expectedStatus && { status: expectedStatus }) },
    { $set: patch },
    { returnDocument: 'after', runValidators: true, ...(session && { session }) },
  ).lean();
}

async function updateManualStatus(id, updatedAt, manualStatus) {
  return AmazonTrackingSubmission.findOneAndUpdate({ _id: id, updatedAt }, { $set: { manualStatus } },
    { returnDocument: 'after', runValidators: true }).lean();
}

async function listSubmissions({ shopIds, page, limit }) {
  const filter = { ...(shopIds ? { shopId: { $in: shopIds } } : {}) };
  const [items, total] = await Promise.all([
    AmazonTrackingSubmission.find(filter)
      .select('-rows -tsv')
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    AmazonTrackingSubmission.countDocuments(filter),
  ]);
  return toPaginatedResult({ items, total, page, limit });
}

module.exports = {
  withTransaction,
  create,
  findById,
  findShipDatesByIds,
  findDraftByChecksum,
  findByCommandId,
  updateById,
  updateManualStatus,
  listSubmissions,
};
