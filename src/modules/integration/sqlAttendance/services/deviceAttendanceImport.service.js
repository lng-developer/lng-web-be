const crypto = require('crypto');
const hrPublic = require('../../../hr/public');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');

async function importDevicePunches(punches, dependencies = {}) {
  const signature = punches.map(({ employeeCode, occurredAt }) => `${employeeCode}:${occurredAt}`).sort().join('|');
  // Let a resync recalculate persisted workdays under the revised office sessions.
  const sourceBatchId = `device-attendance:v4:${crypto.createHash('sha256').update(signature).digest('hex')}`;
  const hr = dependencies.hrPort || hrPublic;
  const result = await hr.importAttendancePunches({
    sourceBatchId,
    includeFailureDetails: true,
    punches: punches.map(({ employeeCode, occurredAt }) => ({ employeeCode, occurredAt, sourceId: `${employeeCode}:${occurredAt}` })),
  });
  const failures = result.failures || [];
  // Leave the underlying HR batch retryable so a later backfill can import these punches.
  if (result.failed && failures.length && failures.every(({ reason }) => reason === 'PROFILE_NOT_FOUND')) {
    return { ...result, failed: 0, skipped: result.failed };
  }
  if (result.failed) throw new AppError('Some attendance punches could not be imported', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR, { failures, summary: { inserted: result.inserted, updated: result.updated, unchanged: result.unchanged, failed: result.failed } });
  return result;
}

module.exports = { importDevicePunches };
