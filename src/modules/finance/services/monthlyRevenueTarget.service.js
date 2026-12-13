const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const authPublic = require('../../auth/public');
const repository = require('../repositories/monthlyRevenueTarget.repository');

function assertAccess(authContext, write = false) {
  const hasReportAccess = authContext?.permissions?.includes('REPORTS:READ')
    && !authPublic.personalSellerAccountId(authContext);
  if (!hasReportAccess || (write && !authPublic.isGlobalAdmin(authContext))) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
}

async function getTarget(month, authContext) {
  assertAccess(authContext);
  const target = await repository.findByMonth(month);
  return { target, canEdit: authPublic.isGlobalAdmin(authContext) };
}

async function saveTarget(month, targetAmount, authContext) {
  assertAccess(authContext, true);
  const target = await repository.upsert(month, targetAmount);
  return { target, canEdit: true };
}

module.exports = { getTarget, saveTarget };
