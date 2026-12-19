const { isSuperAdmin } = require('../middlewares/authorization');
const { canAction, forbidden } = require('./actionAccess.service');
const roles = require('../repositories/role.repository');
const permissions = require('../repositories/permission.repository');
const scopedRules = require('../repositories/scopedRolePermission.repository');
const assignments = require('../repositories/accessAssignment.repository');
const accounts = require('../repositories/account.repository');

function restricted(actor) {
  return actor?.actionRbac && !isSuperAdmin(actor);
}

function permissionDelegationCheck(actor, scope) {
  if (!restricted(actor)) return () => true;
  const allowed = new Set((process.env.ACTION_RBAC_DELEGABLE || '').split(',').map(code => code.trim()).filter(Boolean));
  return code => allowed.has(code)
    && !/^(ACCESS_ASSIGNMENTS|SCOPED_ROLES|ACCOUNTS|ROLES|PERMISSIONS|SCOPES|EXTENSION_TOKENS):/.test(code)
    && canAction(actor, code, scope);
}

async function assertDelegablePermissions(actor, ids, scope, session) {
  if (!restricted(actor)) return;
  const canDelegate = permissionDelegationCheck(actor, scope);
  const unique = [...new Set(ids.map(String))];
  const docs = await permissions.findByIds(unique, { session });
  if (docs.length !== unique.length || docs.some(({ code }) => !canDelegate(code))) forbidden();
}

async function assertDelegableAssignments(actor, grants, session) {
  if (!restricted(actor)) return;
  for (const grant of grants) {
    const scope = { scopeType: grant.scopeType, scopeId: grant.scopeId };
    const role = await roles.findById(grant.roleId, { session });
    if (!role || ['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN'].includes(role.code)
      || String(grant.accountId) === String(actor.accountId)) forbidden();
    const rule = grant.scopeId && await scopedRules.findByScopeRole(
      grant.scopeType, grant.scopeId, grant.roleId, { session },
    );
    await assertDelegablePermissions(actor, [
      ...(rule?.permissions ?? role.permissions ?? []),
      ...(grant.customPermissions ?? grant.customPermissionIds ?? []),
      ...(grant.overridePermissions ?? grant.overridePermissionIds ?? []),
    ], scope, session);
  }
}

async function assertGlobalReplacement(actor, ids, roleIds, customPermissions, session) {
  if (!restricted(actor)) return;
  if (ids.some(id => String(id) === String(actor.accountId))) forbidden();
  const previous = await assignments.listActiveGlobal(ids, { session });
  const next = roleIds.map(roleId => ({ roleId, scopeType: 'global', customPermissions }));
  await assertDelegableAssignments(actor, [...previous, ...next], session);
}

async function assertManageableAccount(actor, id) {
  if (!restricted(actor)) return;
  if (String(id) === String(actor.accountId)) forbidden();
  const target = await accounts.findAuthAccountById(id);
  if (!target) return;
  if (target.permissions?.some(code => !canAction(actor, code, { scopeType: 'global' }))) forbidden();
  if (target.roles?.some(role => ['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN'].includes(role))) forbidden();
  for (const scope of target.scopes || []) {
    if (scope.permissions.some(code => !canAction(actor, code, scope))) forbidden();
  }
}

async function assertAdminRequest(req) {
  const actor = req.auth;
  if (!actor.actionRbac || req.method === 'GET' || req.method === 'HEAD') return;
  const { roleId, accountId, permissionId, assignmentId } = req.params;
  const body = req.body || {};
  for (const id of [roleId, accountId, permissionId, assignmentId, body.accountId, body.roleId,
    ...[body.accountIds, body.roleIds, body.permissionIds].filter(Array.isArray).flat()]) {
    if (id != null && !/^[a-f0-9]{24}$/i.test(String(id))) forbidden();
  }
  const policy = actor.actionPolicy || '';
  if (roleId && body.code !== undefined) {
    const before = await roles.findById(roleId);
    if (before && before.code !== String(body.code).trim().toUpperCase()) forbidden();
  }
  if (permissionId && body.code !== undefined) {
    const before = await permissions.findById(permissionId);
    if (before && before.code !== String(body.code).trim().toUpperCase()) forbidden();
  }
  if (!restricted(actor)) return;
  if (body.code && ['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN'].includes(String(body.code).trim().toUpperCase())) forbidden();
  if (accountId) await assertManageableAccount(actor, accountId);
  if (Array.isArray(body.accountIds)) {
    for (const id of body.accountIds) await assertManageableAccount(actor, id);
  }
  if (assignmentId) {
    const before = await assignments.findById(assignmentId);
    if (before) await assertManageableAccount(actor, before.accountId);
  }
  if (policy === 'ACCESS_ASSIGNMENTS:GRANT') await assertManageableAccount(actor, body.accountId);
  if (policy.startsWith('ROLES:') || policy.startsWith('SCOPED_ROLES:')) {
    const id = roleId || body.roleId;
    if (id) {
      const owners = await assignments.findAccountIdsByRole(id);
      if (owners.some(owner => String(owner.accountId ?? owner) === String(actor.accountId))) forbidden();
      const role = await roles.findById(id);
      if (['SUPER_ADMIN', 'ADMIN', 'SYSTEM_ADMIN'].includes(role?.code)) forbidden();
      await assertDelegablePermissions(actor, role?.permissions || [], { scopeType: 'global' });
    }
    const ids = body.permissionIds ?? (body.permissionId ? [body.permissionId] : []);
    if (!Array.isArray(ids)) forbidden();
    await assertDelegablePermissions(actor, ids, { scopeType: body.scopeType || 'global', scopeId: body.scopeId });
  }
}

module.exports = { assertAdminRequest, assertDelegableAssignments, assertGlobalReplacement, permissionDelegationCheck };
