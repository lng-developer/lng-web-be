const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const routes = require('../constants/actionRoutes');
const {
  CAPABILITY_CODES,
  expandCapabilityCodes,
  isCapabilityCode,
  isCapabilityGlobalOnly,
  isCapabilityOwnOnly,
} = require('../constants/rbacCapabilities');
const { isSuperAdmin, isScopeActive } = require('../middlewares/authorization');

const additionalActions = [
  'ORDERS:READ_PII', 'CUSTOMERS:READ_PII', 'CUSTOMERS:READ_FINANCIALS', 'CUSTOMIZATIONS:READ_RAW',
  'MEDIA:PUBLISH', 'ACCOUNTS:READ_OPERATING_COST', 'AUDIT:READ_PERSONAL_DATA',
  'FINANCE_SNAPSHOTS:READ_COST', 'FINANCE_SNAPSHOTS:READ_PROFIT', 'REPORTS:READ_PROFIT',
  'HR_IDENTITY:READ', 'HR_IDENTITY:UPDATE', 'HR_BANK:READ', 'HR_BANK:UPDATE',
  'HR_COMPENSATION:READ', 'HR_COMPENSATION:UPDATE', 'HR_EMPLOYEES:LIST_DELETED',
  'HR_ANNOUNCEMENTS:PUBLISH', 'HR_ANNOUNCEMENTS:READ_SELF',
  'TEAM_MEMBERS:ASSIGN_LEADER', 'TEAM_MEMBERS:REVOKE_LEADER', 'CHAT:READ_PRESENCE',
  'SYSTEM:READ_HEALTH',
];
const actions = new Set([...additionalActions, ...Object.values(routes)
  .flatMap(([expression]) => expression.split(/[+|]/)).filter(code => !code.startsWith('@'))]);
const globalResources = new Set([
  'ACCOUNTS', 'ROLES', 'PERMISSIONS', 'SCOPES', 'SCOPED_ROLES', 'ACCESS_ASSIGNMENTS',
  'SYSTEM', 'WORK_SCORE_RULES', 'HR_PAYROLL_SETTINGS', 'HR_PAYROLL_ADJUSTMENTS',
  'HR_DASHBOARD', 'HR_LOCATIONS', 'HR_SHIFTS', 'ATTENDANCE_SYNC', 'ATTENDANCE_DEVICES',
  'VENDORS', 'VENDOR_PRODUCTS', 'VENDOR_INTEGRATIONS', 'VENDOR_MIGRATION',
  'VENDOR_COST_CENTERS', 'PRODUCT_GROUPS', 'INTERNAL_TEMPLATES', 'CATALOG_ASSETS', 'REVENUE_TARGETS',
]);
const globalActions = new Set([
  'SHIPMENTS:READ_SYNC_CONFIG', 'SHIPMENTS:UPDATE_SYNC_CONFIG', 'SHIPMENTS:RUN_SYNC',
  'HR_PAYROLL:LIST_RUNS', 'HR_PAYROLL:READ_RUN', 'HR_PAYROLL:RUN', 'HR_PAYROLL:FINALIZE',
  'HR_PAYROLL:PAY', 'HR_PAYROLL:EMAIL', 'DEPARTMENTS:CREATE', 'DEPARTMENTS:UPDATE',
  'TEAM_MEMBERS:LIST_CANDIDATES',
  'TEAMS:READ_STATUS', 'TEAMS:ENSURE_SUBSCRIPTION', 'MEDIA:LIST', 'SHOPS:CREATE',
]);

const expandedCache = new WeakMap();

function expandedSet(list) {
  if (!Array.isArray(list) || !list.length) return null;
  let cached = expandedCache.get(list);
  if (!cached || cached.len !== list.length) {
    cached = { len: list.length, set: new Set(expandCapabilityCodes(list)) };
    expandedCache.set(list, cached);
  }
  return cached.set;
}

function ownOnly(code) {
  if (isCapabilityCode(code)) return isCapabilityOwnOnly(code);
  return code.endsWith('_SELF') || code === 'TEAMS:LINK_ACCOUNT';
}

function globalOnly(code) {
  if (isCapabilityCode(code)) return isCapabilityGlobalOnly(code);
  return globalActions.has(code) || globalResources.has(code.split(':')[0])
    || (code.startsWith('HR_ANNOUNCEMENTS:') && code !== 'HR_ANNOUNCEMENTS:READ_SELF');
}

function actionRbacEnabled() {
  return process.env.ACTION_RBAC_ENABLED === 'true';
}

function forbidden() {
  throw new AppError('Forbidden', 403, true, errorCodes.AUTHORIZATION_ERROR);
}

function sourceOf(auth) {
  return auth?.actionGrants || auth || {};
}

const ORG_SCOPES = new Set(['own', 'team', 'department']);

function sameScope(required, grant) {
  if (required.scopeType === grant.scopeType && String(required.scopeId ?? '') === String(grant.scopeId ?? '')) {
    return true;
  }
  return (required.scopeType === 'shop' || required.scopeType === 'vendor') && ORG_SCOPES.has(grant.scopeType);
}

function activeScopes(auth) {
  return (auth.scopes || []).filter(scope => isScopeActive(scope)
    && (scope.scopeType === 'own' ? !scope.scopeId
      : ['shop', 'vendor', 'team', 'department'].includes(scope.scopeType) && scope.scopeId));
}

function isKnownCode(code) {
  return actions.has(code) || isCapabilityCode(code);
}

function canAction(context, code, scope) {
  const auth = sourceOf(context);
  if (!isKnownCode(code) || auth.tokenType === 'EXTENSION') return false;
  if (isSuperAdmin(auth) || expandedSet(auth.permissions)?.has(code)) return true;
  if (globalOnly(code)) return false;
  return activeScopes(auth).some(grant => (!scope || sameScope(scope, grant))
    && (!ownOnly(code) || grant.scopeType === 'own') && expandedSet(grant.permissions)?.has(code));
}

function visibleSession(session) {
  if (!actionRbacEnabled()) return session;
  // Old module permissions may coexist in the database during the pilot.
  // Expand canonical capability codes into underlying action codes so FE guards work seamlessly.
  return {
    ...session,
    actionRbac: true,
    permissions: expandCapabilityCodes(session.permissions).filter(isKnownCode),
    scopes: activeScopes(session).map(scope => ({
      ...scope,
      permissions: expandCapabilityCodes(scope.permissions).filter(code => isKnownCode(code) && !globalOnly(code)
        && (!ownOnly(code) || scope.scopeType === 'own')),
    })),
  };
}

function allowedScopes(context, code) {
  if (canAction(context, code, { scopeType: 'global' })) return [{ scopeType: 'global', scopeId: null }];
  if (!canAction(context, code)) return [];
  return activeScopes(sourceOf(context)).filter(s => canAction(context, code, s))
    .map(({ scopeType, scopeId }) => ({ scopeType, scopeId }));
}

// AND is evaluated within one scope (plus global), never on a flattened union.
// Legacy service aliases are ephemeral, never added to a session or nested authorization decision.
function projectAction(context, expression, legacy = []) {
  if (!actionRbacEnabled() && !context.actionRbac) return context;
  const auth = sourceOf(context);
  if (auth.tokenType === 'EXTENSION') forbidden();
  const alternatives = expression.split('|').map(branch => branch.split('+'));
  const matches = (scope) => alternatives.filter(branch => branch.every(code => canAction(auth, code, scope)));
  function project(branches) {
    return [...new Set(branches.flatMap(branch => [...branch,
      ...(typeof legacy === 'function' ? legacy(branch) : legacy)]))];
  }
  const globalMatches = matches({ scopeType: 'global' });
  const permissions = project(globalMatches);
  const scopes = [];
  for (const scope of activeScopes(auth)) {
    const local = matches(scope).filter(branch => !globalMatches.includes(branch));
    if (local.length) scopes.push({ ...scope, permissions: project(local) });
  }
  if (!permissions.length && !scopes.length) forbidden();
  return { ...auth, permissions, scopes, actionRbac: true, actionGrants: auth, actionPolicy: expression };
}

module.exports = {
  actionCodes: Object.freeze([...actions].sort()),
  capabilityCodes: CAPABILITY_CODES,
  globalOnly, ownOnly, actionRbacEnabled,
  canAction, allowedScopes, projectAction, visibleSession, forbidden,
};
