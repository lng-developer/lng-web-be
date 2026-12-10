const crypto = require('crypto');
const AttendanceImportBatch = require('../models/attendanceImportBatch.model');

const DEVICE_LEASE_MS = 15 * 60 * 1000;

async function findBySourceBatchId(sourceBatchId) {
  return AttendanceImportBatch.findOne({ sourceBatchId }).lean();
}

async function claim(sourceBatchId, punchCount) {
  const result = { inserted: 0, updated: 0, unchanged: 0, failed: 0 };
  const device = sourceBatchId.startsWith('device-attendance:');
  const now = new Date();
  const token = device ? crypto.randomUUID() : null;
  const lease = device ? { leaseToken: token, leaseExpiresAt: new Date(now.getTime() + DEVICE_LEASE_MS) } : {};
  const filter = device ? {
    sourceBatchId,
    $or: [
      { status: 'FAILED' },
      { status: 'PROCESSING', leaseExpiresAt: { $lte: now, $ne: null } },
      { status: 'PROCESSING', leaseExpiresAt: null, updatedAt: { $lte: new Date(now.getTime() - DEVICE_LEASE_MS) } },
    ],
  } : { sourceBatchId, status: 'FAILED' };
  const retried = await AttendanceImportBatch.findOneAndUpdate(
    filter,
    { $set: { status: 'PROCESSING', punchCount, result, ...lease } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (retried) return { acquired: true, batch: retried, ...(token ? { token } : {}) };
  try {
    const created = await AttendanceImportBatch.create({ sourceBatchId, status: 'PROCESSING', punchCount, result, ...lease });
    return { acquired: true, batch: created.toObject(), ...(token ? { token } : {}) };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return { acquired: false, batch: await findBySourceBatchId(sourceBatchId) };
  }
}

async function renew(sourceBatchId, token) {
  const now = new Date();
  const result = await AttendanceImportBatch.updateOne(
    { sourceBatchId, status: 'PROCESSING', leaseToken: token, leaseExpiresAt: { $gt: now } },
    { $set: { leaseExpiresAt: new Date(now.getTime() + DEVICE_LEASE_MS) } },
  );
  return result.matchedCount === 1;
}

async function setResult(sourceBatchId, status, result, token) {
  const filter = { sourceBatchId, ...(token ? { status: 'PROCESSING', leaseToken: token, leaseExpiresAt: { $gt: new Date() } } : {}) };
  return AttendanceImportBatch.findOneAndUpdate(
    filter,
    { $set: { status, result, ...(token ? { leaseToken: null, leaseExpiresAt: null } : {}) } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

module.exports = {
  complete: (sourceBatchId, result, token) => setResult(sourceBatchId, 'COMPLETED', result, token),
  claim,
  fail: (sourceBatchId, result, token) => setResult(sourceBatchId, 'FAILED', result, token),
  findBySourceBatchId,
  renew,
};
