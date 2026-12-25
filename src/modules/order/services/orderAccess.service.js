const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const authPublic = require('../../auth/public');
const organizationPublic = require('../../organization/public');
const hrPublic = require('../../hr/public');
const orderItemRepository = require('../repositories/orderItem.repository');
const { parseEmployeeCodeFromSku } = require('./orderImport.helpers');

async function personalSellerCode(auth = {}) {
  const accountId = authPublic.personalSellerAccountId?.(auth);
  if (!accountId) return undefined;
  const profile = await hrPublic.getEmployeeProfileByAccountId(accountId);
  return String(profile?.employeeCode || '').trim().toUpperCase() || null;
}

async function personalSellerItemIds(auth = {}, permission) {
  if (!authPublic.personalSellerAccountId?.(auth)) return undefined;
  const useActionRbac = Boolean(auth.actionRbac && typeof authPublic.canAction === 'function');
  const permissions = [...(auth.permissions || []), ...(auth.scopes || []).flatMap(scope => scope.permissions || [])];
  const hasPermission = permissions.includes(permission) || (useActionRbac && authPublic.canAction(auth, permission));
  if (!hasPermission) return [];
  const code = await personalSellerCode(auth);
  if (!code) return [];
  if (auth.actionRbac && !(auth.permissions || []).includes(permission)
      && !(useActionRbac && authPublic.canAction(auth, permission, { scopeType: 'global' }))) {
    const scopes = auth.actionGrants?.scopes || auth.scopes || [];
    const grants = scopes.filter(s => s.permissions?.includes(permission)
      || (useActionRbac && authPublic.canAction(auth, permission, s)));
    if (!grants.some(s => ['own', 'team', 'department'].includes(s.scopeType))) {
      const shopIds = grants.filter(s => s.scopeType === 'shop' && s.scopeId).map(s => s.scopeId);
      return shopIds.length ? orderItemRepository.findIdsBySellerCode(code, shopIds) : [];
    }
  }
  return orderItemRepository.findIdsBySellerCode(code);
}

const ORDER_READ_PERMISSION = 'ORDERS:READ';
const ORDER_WRITE_PERMISSION = 'ORDERS:WRITE';
const SHOP_SCOPE_TYPE = 'shop';
const TEAM_SCOPE_TYPE = 'team';
const OWN_SCOPE_TYPE = 'own';

function hasGlobal(authContext = {}, permission) {
  const permissions = authContext.permissions || [];
  return permissions.includes(permission)
    || (permission === ORDER_READ_PERMISSION && permissions.includes(ORDER_WRITE_PERMISSION));
}

function canReadShop(shopId, authContext = {}) {
  return hasGlobal(authContext, ORDER_READ_PERMISSION)
    || authPublic.canAccessScope(authContext, ORDER_READ_PERMISSION, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId })
    || authPublic.canAccessScope(authContext, ORDER_WRITE_PERMISSION, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId });
}

function canWriteShop(shopId, authContext = {}) {
  return hasGlobal(authContext, ORDER_WRITE_PERMISSION)
    || authPublic.canAccessScope(authContext, ORDER_WRITE_PERMISSION, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId });
}

function scopeIncludesPermission(scope = {}, permission) {
  const permissions = scope.permissions || [];
  return permissions.includes(permission)
    || (permission === ORDER_READ_PERMISSION && permissions.includes(ORDER_WRITE_PERMISSION));
}

function hasSellerPermission(authContext, permission, shopId) {
  if (authContext.actionRbac && shopId) {
    return (permission === ORDER_WRITE_PERMISSION ? canWriteShop : canReadShop)(shopId, authContext)
      || hasOwnOrderPermission(authContext, permission)
      || getTeamScopeIds(authContext, permission).length > 0;
  }
  return hasGlobal(authContext, permission)
    || (authContext.scopes || []).some((scope) => scopeIncludesPermission(scope, permission));
}

function getTeamScopeIds(authContext = {}, permission) {
  return [...new Set((authContext.scopes || [])
    .filter((scope) => (
      scope.scopeType === TEAM_SCOPE_TYPE
      && scope.scopeId
      && scopeIncludesPermission(scope, permission)
    ))
    .map((scope) => String(scope.scopeId)))];
}

async function getTeamAssignedStaffIds(authContext = {}, permission) {
  if (!authContext.accountId) return [];

  if (authContext.actionRbac) {
    return authPublic.listTeamScopedAccountIds(authContext, permission);
  }

  const teamScopeIds = getTeamScopeIds(authContext, permission);
  if (!teamScopeIds.length) return [];

  const accountId = String(authContext.accountId);
  const assignedStaffIds = new Set();

  for (const teamId of teamScopeIds) {
    const members = await organizationPublic.listTeamMemberAccess(teamId);
    const actorMembership = members.find((member) => String(member.accountId) === accountId);

    if (!actorMembership) continue;

    if (String(actorMembership.memberType || '').toUpperCase() === 'LEADER') {
      members.forEach((member) => assignedStaffIds.add(String(member.accountId)));
    } else {
      assignedStaffIds.add(accountId);
    }
  }

  return [...assignedStaffIds];
}

async function canAccessAssignedOrder(order = {}, authContext = {}, permission) {
  const assignedStaffIds = await getTeamAssignedStaffIds(authContext, permission);
  if (assignedStaffIds.length) {
    return (order.assignedStaffIds || []).some((id) => assignedStaffIds.includes(String(id)));
  }

  return hasOwnOrderPermission(authContext, permission)
    && Boolean(authContext.accountId)
    && (order.assignedStaffIds || []).some((id) => String(id) === String(authContext.accountId));
}

async function canReadOrder(order = {}, authContext = {}, item) {
  const sellerCode = await personalSellerCode(authContext);
  if (sellerCode !== undefined && item && (!sellerCode || parseEmployeeCodeFromSku(item.sku) !== sellerCode)) return false;
  if (sellerCode !== undefined) return hasSellerPermission(authContext, ORDER_READ_PERMISSION, order.shopId)
    && orderItemRepository.hasSellerSku(order._id || order.id, sellerCode);
  if (canReadShop(order.shopId, authContext)) return true;
  return canAccessAssignedOrder(order, authContext, ORDER_READ_PERMISSION);
}

async function canWriteOrder(order = {}, authContext = {}) {
  const sellerCode = await personalSellerCode(authContext);
  if (sellerCode !== undefined) return hasSellerPermission(authContext, ORDER_WRITE_PERMISSION, order.shopId)
    && (authContext.actionRbac
      ? orderItemRepository.allItemsBelongToSeller(order._id || order.id, sellerCode)
      : orderItemRepository.hasSellerSku(order._id || order.id, sellerCode));
  if (canWriteShop(order.shopId, authContext)) return true;
  return canAccessAssignedOrder(order, authContext, ORDER_WRITE_PERMISSION);
}

// A seller may annotate their own item on a mixed order, never another seller's item.
async function assertCanWriteSellerNote(order, item, authContext = {}) {
  const code = await personalSellerCode(authContext);
  if (code === undefined) return assertCanWriteOrder(order, authContext);
  if (!code || !String(item.sku || '').toUpperCase().startsWith(code + '-')
    || !hasSellerPermission(authContext, ORDER_WRITE_PERMISSION, order.shopId)) throw forbidden();
}

function forbidden() {
  return new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function assertCanReadShop(shopId, authContext = {}) {
  if (!canReadShop(shopId, authContext)) throw forbidden();
}

async function assertCanReadOrder(order, authContext = {}, item) {
  if (!(await canReadOrder(order, authContext, item))) throw forbidden();
}

async function assertCanWriteOrder(order, authContext = {}) {
  if (!(await canWriteOrder(order, authContext))) throw forbidden();
}

function assertCanWriteShop(shopId, authContext = {}) {
  if (!canWriteShop(shopId, authContext)) throw forbidden();
}

function getReadableShopIds(authContext = {}) {
  if (hasGlobal(authContext, ORDER_READ_PERMISSION)) return null;
  return [...new Set((authContext.scopes || [])
    .filter((scope) => scope.scopeType === SHOP_SCOPE_TYPE && scope.scopeId
      && ((scope.permissions || []).includes(ORDER_READ_PERMISSION)
        || (scope.permissions || []).includes(ORDER_WRITE_PERMISSION)))
    .map((scope) => String(scope.scopeId)))];
}

function hasOwnOrderPermission(authContext = {}, permission) {
  return (authContext.scopes || []).some((scope) => (
    scope.scopeType === OWN_SCOPE_TYPE
    && ((scope.permissions || []).includes(permission)
      || (permission === ORDER_READ_PERMISSION && (scope.permissions || []).includes(ORDER_WRITE_PERMISSION)))
  ));
}

async function getOrderReadConstraint(authContext = {}) {
  const sellerCode = await personalSellerCode(authContext);
  if (sellerCode !== undefined) {
    const allowed = sellerCode && hasSellerPermission(authContext, ORDER_READ_PERMISSION);
    const shopIds = authContext.actionRbac && allowed ? getReadableShopIds(authContext) : [];
    const personal = !authContext.actionRbac || shopIds === null || shopIds.length
      || hasOwnOrderPermission(authContext, ORDER_READ_PERMISSION)
      || getTeamScopeIds(authContext, ORDER_READ_PERMISSION).length;
    return { shopIds, assignedStaffIds: [], sellerEmployeeCode: allowed && personal ? sellerCode : null };
  }
  const shopIds = getReadableShopIds(authContext);
  if (shopIds === null || shopIds.length) return { shopIds, assignedStaffIds: null };

  const teamAssignedStaffIds = await getTeamAssignedStaffIds(authContext, ORDER_READ_PERMISSION);
  if (teamAssignedStaffIds.length) {
    return { shopIds: [], assignedStaffIds: teamAssignedStaffIds };
  }

  return {
    shopIds: [],
    assignedStaffIds: hasOwnOrderPermission(authContext, ORDER_READ_PERMISSION) && authContext.accountId
      ? [String(authContext.accountId)]
      : [],
  };
}

module.exports = {
  personalSellerItemIds,
  personalSellerCode,
  canReadOrder,
  canWriteOrder,
  canReadShop,
  canWriteShop,
  assertCanReadOrder,
  assertCanWriteOrder,
  assertCanWriteSellerNote,
  assertCanReadShop,
  assertCanWriteShop,
  getReadableShopIds,
  getOrderReadConstraint,
};
