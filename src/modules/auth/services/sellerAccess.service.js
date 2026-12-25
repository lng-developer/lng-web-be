const { canAction } = require('./actionAccess.service');
const { isSuperAdmin } = require('../middlewares/authorization');

function personalSellerAccountId(auth = {}) {
  if (auth.system || auth.worker || auth.import) return null;
  const roles = new Set([...(auth.roles || []), ...(auth.scopes || []).flatMap(scope => scope.roles || [])]);
  if (['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN', 'SALES_LEADER'].some(role => roles.has(role))) return null;
  if (auth.actionRbac) {
    const grants = auth.actionGrants || auth;
    if (isSuperAdmin(grants)) return null;
    if (canAction(grants, 'ORDERS:LIST', { scopeType: 'global' })) return null;
    const hasTeamOrDeptOrder = (grants.scopes || []).some(
      scope => ['team', 'department'].includes(scope.scopeType) && canAction(grants, 'ORDERS:LIST', scope),
    );
    if (hasTeamOrDeptOrder) return null;
    const hasOwnOrder = canAction(grants, 'ORDERS:LIST', { scopeType: 'own', scopeId: null });
    if (hasOwnOrder) return auth.accountId ? String(auth.accountId) : null;
  }
  if (!roles.has('SALES')) return null;
  return auth.accountId ? String(auth.accountId) : null;
}

module.exports = { personalSellerAccountId };
