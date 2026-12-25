const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const { roleCodes } = require('../constants/auth.constants');
const { expandCapabilityCodes } = require('../constants/rbacCapabilities');

function normalizeValues(values) {
  return values.map((value) => String(value).toUpperCase());
}

function normalizePermission(permission) {
  return String(permission).toUpperCase();
}

function getGrantedPermissions(authContext) {
  if (!authContext) {
    return [];
  }

  const globalPermissions = authContext.permissions || [];
  const scopedPermissions = (authContext.scopes || [])
    .filter(isScopeActive)
    .flatMap((scope) => scope.permissions || []);

  return [...new Set([...globalPermissions, ...scopedPermissions])];
}

function getGrantedRoles(authContext) {
  if (!authContext) {
    return [];
  }

  const globalRoles = authContext.roles || [];
  const scopedRoles = (authContext.scopes || [])
    .filter(isScopeActive)
    .flatMap((scope) => scope.roles || []);

  return [...new Set([...globalRoles, ...scopedRoles])];
}

function isSuperAdmin(authContext) {
  return (authContext?.roles || []).some((role) => normalizePermission(role) === roleCodes.SUPER_ADMIN);
}

function isGlobalAdmin(authContext) {
  return isSuperAdmin(authContext)
    || (authContext?.roles || []).some((role) => normalizePermission(role) === roleCodes.ADMIN);
}

function normalizeScope(scope = {}) {
  return {
    scopeType: scope.scopeType,
    scopeId: scope.scopeId === undefined || scope.scopeId === null ? null : String(scope.scopeId),
  };
}

function isScopeActive(scope = {}) {
  const now = new Date();
  const validFrom = scope.validFrom ? new Date(scope.validFrom) : null;
  const validUntil = scope.validUntil ? new Date(scope.validUntil) : null;

  if (Number.isNaN(validFrom?.getTime?.()) || Number.isNaN(validUntil?.getTime?.())) {
    return false;
  }

  if (validFrom && validFrom > now) {
    return false;
  }

  return !(validUntil && validUntil <= now);
}

function scopeMatches(grantedScope, requiredScope) {
  if (!grantedScope || grantedScope.scopeType !== requiredScope.scopeType) {
    return false;
  }

  if (requiredScope.scopeType === 'own') {
    return grantedScope.scopeId === null || String(grantedScope.scopeId) === String(requiredScope.scopeId);
  }

  if (grantedScope.scopeId === undefined || grantedScope.scopeId === null) {
    return requiredScope.scopeId === null;
  }

  return String(grantedScope.scopeId) === String(requiredScope.scopeId);
}

function canAccessScope(authContext, permission, scope) {
  if (!authContext) {
    return false;
  }

  if (isSuperAdmin(authContext)) {
    return true;
  }

  const requiredPermission = normalizePermission(permission);
  const globalPermissions = expandCapabilityCodes(authContext.permissions || []);

  if (globalPermissions.includes(requiredPermission)) {
    return true;
  }

  const requiredScope = normalizeScope(scope);
  const requiredTypeLower = String(requiredScope.scopeType || '').toLowerCase();
  const allowOrgFallback = (Boolean(authContext.actionRbac) || process.env.ACTION_RBAC_ENABLED === 'true')
    && (requiredTypeLower === 'shop' || requiredTypeLower === 'vendor');
  const scopes = authContext.scopes || [];

  return scopes.some((grantedScope) => {
    if (!isScopeActive(grantedScope)) {
      return false;
    }

    const grantedPermissions = expandCapabilityCodes(grantedScope.permissions || []);
    if (!grantedPermissions.includes(requiredPermission)) {
      return false;
    }

    if (scopeMatches(grantedScope, requiredScope)) {
      return true;
    }

    return allowOrgFallback && ['own', 'team', 'department'].includes(String(grantedScope.scopeType || '').toLowerCase());
  });
}

function authorizePermissions(...requiredPermissions) {
  const normalizedPermissions = normalizeValues(requiredPermissions);

  const middleware = function authorizePermissionsMiddleware(req, res, next) {
    const scopedRoute = req.auth?.actionRbac && /^(EXTENSION_TOKENS:|TEAMS:(CREATE|UPDATE)$)/.test(req.auth.actionPolicy);
    const grantedPermissions = scopedRoute ? getGrantedPermissions(req.auth) : req.auth?.permissions || [];
    const hasAllPermissions = isSuperAdmin(req.auth)
      || normalizedPermissions.every((permission) => grantedPermissions.includes(permission));

    if (!hasAllPermissions) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    next();
  };
  middleware.authorization = { mode: 'ALL', permissions: normalizedPermissions };
  return middleware;
}

function authorizeScopedPermission(permission, scopeResolver) {
  const middleware = function authorizeScopedPermissionMiddleware(req, res, next) {
    const scope = typeof scopeResolver === 'function' ? scopeResolver(req) : scopeResolver;

    if (!scope || !scope.scopeType) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    if (!canAccessScope(req.auth, permission, scope)) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    next();
  };
  middleware.authorization = { mode: 'SCOPED', permissions: normalizeValues([permission]) };
  return middleware;
}

function authorizeAnyPermission(...candidatePermissions) {
  const normalizedPermissions = normalizeValues(candidatePermissions);

  const middleware = function authorizeAnyPermissionMiddleware(req, res, next) {
    const grantedPermissions = getGrantedPermissions(req.auth);
    const hasAnyPermission = isSuperAdmin(req.auth)
      || normalizedPermissions.some((permission) => grantedPermissions.includes(permission));

    if (!hasAnyPermission) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    next();
  };
  middleware.authorization = { mode: 'ANY', permissions: normalizedPermissions };
  return middleware;
}

function authorizeAnyGlobalPermission(...candidatePermissions) {
  const normalizedPermissions = normalizeValues(candidatePermissions);

  const middleware = function authorizeAnyGlobalPermissionMiddleware(req, res, next) {
    const grantedPermissions = [
      ...(req.auth?.permissions || []),
      ...((req.auth?.scopes || [])
        .filter((scope) => req.auth.actionRbac || String(scope.scopeType || '').toLowerCase() !== 'team')
        .filter(isScopeActive)
        .flatMap((scope) => scope.permissions || [])),
    ];
    const hasAnyPermission = isSuperAdmin(req.auth)
      || normalizedPermissions.some((permission) => grantedPermissions.includes(permission));

    if (!hasAnyPermission) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    next();
  };
  middleware.authorization = { mode: 'ANY_GLOBAL', permissions: normalizedPermissions };
  return middleware;
}

function authorizeRoles(...requiredRoles) {
  const normalizedRoles = normalizeValues(requiredRoles);

  const middleware = function authorizeRolesMiddleware(req, res, next) {
    const grantedRoles = getGrantedRoles(req.auth);
    const hasRole = isSuperAdmin(req.auth)
      || normalizedRoles.some((role) => grantedRoles.includes(role));

    if (!hasRole) {
      next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
      return;
    }

    next();
  };
  middleware.authorization = { mode: 'ROLE', roles: normalizedRoles };
  return middleware;
}

module.exports = {
  authorizePermissions,
  authorizeScopedPermission,
  canAccessScope,
  isScopeActive,
  isSuperAdmin,
  isGlobalAdmin,
  authorizeAnyPermission,
  authorizeAnyGlobalPermission,
  authorizeRoles,
};
