const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { financePermissions } = require('../constants/finance.constants');
const authPublic = require('../../auth/public');

function hasGlobal(auth = {}, permission) {
  if (auth.system || auth.worker || auth.import) return true;
  const permissions = auth.permissions || [];
  return permissions.includes(permission)
    || (permission === financePermissions.READ && (permissions.includes(financePermissions.WRITE) || permissions.includes('REPORTS:READ')));
}

function scopeHas(scope, permission) {
  const permissions = scope.permissions || [];
  return permissions.includes(permission)
    || (permission === financePermissions.READ && (permissions.includes(financePermissions.WRITE) || permissions.includes('REPORTS:READ')));
}

function accessConditions(auth = {}, permission = financePermissions.READ) {
  const sellerAccountId = authPublic.personalSellerAccountId?.(auth);
  if (sellerAccountId && !auth.actionRbac) {
    const allowed = (auth.permissions || []).includes(permission) || (auth.scopes || []).some(scope => scopeHas(scope, permission));
    return allowed ? [{ sellerAccountId }] : [];
  }
  if (hasGlobal(auth, permission)) return sellerAccountId ? [{ sellerAccountId }] : null;
  const conditions = (auth.scopes || []).filter((scope) => scopeHas(scope, permission)).flatMap((scope) => {
    if (scope.scopeType === 'shop' && scope.scopeId) return [{ shopId: String(scope.scopeId) }];
    if (scope.scopeType === 'department' && scope.scopeId) return [{ departmentId: String(scope.scopeId) }];
    if (scope.scopeType === 'team' && scope.scopeId) return [{ teamId: String(scope.scopeId) }];
    if (scope.scopeType === 'own' && auth.accountId) return [{ sellerAccountId: String(auth.accountId) }];
    return [];
  });
  const distinct = conditions.filter((condition, index, all) => (
    index === all.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(condition))
  ));
  return sellerAccountId ? distinct.map(condition => ({ ...condition, sellerAccountId })) : distinct;
}

function scopedQuery(query = {}, auth, permission = financePermissions.READ) {
  const conditions = accessConditions(auth, permission);
  return conditions === null ? query : { ...query, accessOr: conditions };
}

function settlementScopedQuery(query = {}, auth, permission = financePermissions.READ) {
  if (authPublic.personalSellerAccountId?.(auth)) return { ...query, shopIds: [] };
  if (hasGlobal(auth, permission)) return query;
  if (auth?.actionRbac && (auth.scopes || []).some(
    (scope) => ['own', 'team', 'department'].includes(scope.scopeType) && scopeHas(scope, permission),
  )) {
    return query;
  }
  const shopIds = (auth.scopes || [])
    .filter((scope) => scope.scopeType === 'shop' && scope.scopeId && scopeHas(scope, permission))
    .map((scope) => String(scope.scopeId));
  const allowed = [...new Set(shopIds)];
  return { ...query, shopIds: auth.actionRbac && query.shopId
    ? allowed.filter(id => id === String(query.shopId)) : allowed };
}

function accessibleShopIds(auth = {}, permission = financePermissions.READ) {
  if (authPublic.personalSellerAccountId?.(auth)) return [];
  if (hasGlobal(auth, permission)) return null;
  if (auth?.actionRbac && (auth.scopes || []).some(
    (scope) => ['own', 'team', 'department'].includes(scope.scopeType) && scopeHas(scope, permission),
  )) {
    return null;
  }
  return (auth.scopes || [])
    .filter((scope) => scope.scopeType === 'shop' && scopeHas(scope, permission) && scope.scopeId)
    .map((scope) => String(scope.scopeId));
}

function canReadAdsSpendInScope(shopId, auth) {
  const shopIds = accessibleShopIds(auth);
  return shopIds === null || Boolean(shopId && shopIds.includes(String(shopId)));
}

function canAccessSnapshot(snapshot, auth, permission = financePermissions.READ) {
  const conditions = accessConditions(auth, permission);
  if (conditions === null) return true;
  return conditions.some((condition) => Object.entries(condition).every(
    ([key, value]) => snapshot[key] && String(snapshot[key]) === value,
  ));
}

function assertSnapshotAccess(snapshot, auth, permission) {
  if (!canAccessSnapshot(snapshot, auth, permission)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
}

// An amount is visible only if every row feeding it has a matching field grant.
// Revenue is present in these DTOs, so profit also requires cost on the same scope.
function snapshotVisibility(auth, rows) {
  function matches(row, withProfit) {
    const scopes = [{ scopeType: 'global' }];
    for (const type of ['shop', 'team', 'department']) {
      const id = row[`${type}Id`] || row[type]?.id;
      if (id) scopes.push({ scopeType: type, scopeId: id });
    }
    if (auth.accountId && String(row.sellerAccountId || row.seller?.accountId) === String(auth.accountId)) {
      scopes.push({ scopeType: 'own' });
    }
    return scopes.some(scope => authPublic.canAction(auth, 'FINANCE_SNAPSHOTS:READ_COST', scope)
      && (!withProfit || authPublic.canAction(auth, 'FINANCE_SNAPSHOTS:READ_PROFIT', scope)));
  }
  const cost = rows.length > 0 && rows.every(row => matches(row, false));
  return { cost, profit: cost && rows.every(row => matches(row, true)) };
}

module.exports = { snapshotVisibility, accessConditions, accessibleShopIds, assertSnapshotAccess, canReadAdsSpendInScope, hasGlobal, scopedQuery, settlementScopedQuery };
