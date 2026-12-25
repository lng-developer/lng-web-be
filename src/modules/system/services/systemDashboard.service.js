const authPublic = require('../../auth/public');
const auditPublic = require('../../audit/public');
const systemHealth = require('./systemHealth.service');

function hasGlobalPermission(authContext, permission) {
  return authPublic.isSuperAdmin(authContext) || (authContext.permissions || []).includes(permission);
}

async function getDashboard(authContext) {
  const global = { scopeType: 'global' };
  const canReadAccounts = authContext.actionRbac
    ? authPublic.canAction(authContext, 'SYSTEM:READ_ACCOUNT_COUNTS', global)
    : hasGlobalPermission(authContext, 'AUTH:READ');
  const canReadAudit = authContext.actionRbac
    ? authPublic.canAction(authContext, 'AUDIT:READ')
    : hasGlobalPermission(authContext, 'AUDIT:READ');
  const canReadHealth = authContext.actionRbac
    ? authPublic.canAction(authContext, 'SYSTEM:READ_HEALTH', global)
    : canReadAudit;
  const [accounts, health, recentAudit] = await Promise.all([
    canReadAccounts ? authPublic.getAccountStatusCounts() : null,
    canReadHealth ? systemHealth.getHealth() : null,
    canReadAudit ? auditPublic.listEvents({ limit: 5 }, authContext) : null,
  ]);
  return {
    ...(accounts ? { accounts } : {}),
    ...(health ? { health } : {}),
    ...(recentAudit ? { recentAudit } : {}),
  };
}

module.exports = { getDashboard };
