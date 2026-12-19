function personalSellerAccountId(auth = {}) {
  if (auth.system || auth.worker || auth.import) return null;
  if (auth.actionRbac) {
    const grants = auth.actionGrants || auth;
    const global = grants.roles || [];
    if (['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN', 'SALES_LEADER'].some(role => global.includes(role))) return null;
    const seller = global.includes('SALES') || grants.scopes?.some(scope => scope.roles?.includes('SALES'));
    return seller && auth.accountId ? String(auth.accountId) : null;
  }
  const roles = new Set([...(auth.roles || []), ...(auth.scopes || []).flatMap(scope => scope.roles || [])]);
  if (!roles.has('SALES') || ['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN', 'SALES_LEADER'].some(role => roles.has(role))) return null;
  return auth.accountId ? String(auth.accountId) : null;
}

module.exports = { personalSellerAccountId };
