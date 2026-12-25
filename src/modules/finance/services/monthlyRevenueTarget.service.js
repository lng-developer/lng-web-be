const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const authPublic = require('../../auth/public');
const repository = require('../repositories/monthlyRevenueTarget.repository');

function canAccess(authContext, write) {
  if (authPublic.personalSellerAccountId(authContext)) return false;
  if (authContext?.actionRbac) {
    return authPublic.canAction(authContext, write ? 'REVENUE_TARGETS:UPDATE' : 'REVENUE_TARGETS:READ', { scopeType: 'global' });
  }
  return authContext?.permissions?.includes('REPORTS:READ') && (!write || authPublic.isGlobalAdmin(authContext));
}

function assertAccess(authContext, write = false) {
  if (!canAccess(authContext, write)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
}

async function getTarget(month, authContext) {
  assertAccess(authContext);
  const target = await repository.findByMonth(month);
  return { target, canEdit: canAccess(authContext, true) };
}

async function saveTarget(month, targetAmount, authContext) {
  assertAccess(authContext, true);
  const target = await repository.upsert(month, targetAmount);
  return { target, canEdit: true };
}

module.exports = { getTarget, saveTarget };
