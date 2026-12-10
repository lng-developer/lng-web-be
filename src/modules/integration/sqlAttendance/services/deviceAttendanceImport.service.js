const crypto = require('crypto');
const hrPublic = require('../../../hr/public');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');

async function importDevicePunches(punches, dependencies = {}) {
  const signature = punches.map(({ employeeCode, occurredAt }) => `${employeeCode}:${occurredAt}`).sort().join('|');
  const sourceBatchId = `device-attendance:${crypto.createHash('sha256').update(signature).digest('hex')}`;
  const hr = dependencies.hrPort || hrPublic;
  const result = await hr.importAttendancePunches({
    sourceBatchId,
    includeFailureDetails: true,
    punches: punches.map(({ employeeCode, occurredAt }) => ({ employeeCode, occurredAt, sourceId: `${employeeCode}:${occurredAt}` })),
  });
  if (result.failed) throw new AppError('Some attendance punches could not be imported', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR, { failures: result.failures || [], summary: { inserted: result.inserted, updated: result.updated, unchanged: result.unchanged, failed: result.failed } });
  return result;
}

module.exports = { importDevicePunches };
