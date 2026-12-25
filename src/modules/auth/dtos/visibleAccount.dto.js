const { canAction } = require('../services/actionAccess.service');

function toVisibleAccount(result, reader) {
  if (!reader?.actionRbac || !result) return result;
  const costs = canAction(reader, 'ACCOUNTS:READ_OPERATING_COST');
  const access = canAction(reader, 'ACCESS_ASSIGNMENTS:READ');
  function project(value) {
    if (Array.isArray(value)) return value.map(project);
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
    const visible = { ...value };
    if (!costs) {
      delete visible.operatingCostAmount;
      delete visible.operatingCostStartedAt;
    }
    if (!access) {
      for (const key of ['roles', 'permissions', 'effectiveRoles', 'effectivePermissions', 'scopes', 'roleAssignments']) {
        if (key in visible) visible[key] = [];
      }
      delete visible.access;
    }
    for (const key of ['account', 'items', 'accounts', 'results', 'succeeded']) {
      if (visible[key]) visible[key] = project(visible[key]);
    }
    return visible;
  }
  return project(result);
}

module.exports = { toVisibleAccount };
