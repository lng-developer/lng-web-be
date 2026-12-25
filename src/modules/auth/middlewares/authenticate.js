const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const shareInFlight = require('../../../shared/utils/shareInFlight');
const authManager = require('../services/authManager.service');
const extensionTokenService = require('../services/extensionToken.service');
const requireAccountSetupComplete = require('./requireAccountSetupComplete');

const { applyActionPolicy } = require('./actionPolicy');

const pendingAccounts = new Map();
const pendingProfiles = new Map();

function extractBearerToken(req) {
  const authorization = req.get('authorization');

  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return null;
  }

  return authorization.slice('Bearer '.length).trim();
}

function isJwtValidationError(error) {
  return ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name);
}

async function measureAuthStage(timings, stage, operation) {
  const startedAt = Date.now();
  try {
    return await operation();
  } finally {
    timings[stage] = Date.now() - startedAt;
  }
}

async function authenticate(req, res, next) {
  try {
    const token = extractBearerToken(req);

    if (!token) {
      throw new AppError('Authentication required', httpStatus.UNAUTHORIZED, true, errorCodes.AUTHENTICATION_ERROR);
    }

    const extensionAuth = await extensionTokenService.authenticate(token);
    if (extensionAuth) {
      req.auth = extensionAuth;
      applyActionPolicy(req);
      next();
      return;
    }

    const payload = authManager.verifyAccessToken(token);
    const authTimings = {};
    const tokenVersion = payload.tokenVersion ?? 0;
    const isRead = req.method === 'GET';
    const key = isRead ? JSON.stringify([payload.sub, tokenVersion]) : null;
    const readAccount = () => authManager.getCurrentAccount(payload.sub, tokenVersion);
    // Verify each JWT before sharing a pending read of its account and token version.
    const authModel = await measureAuthStage(authTimings, 'authAccount', () => (
      isRead ? shareInFlight(pendingAccounts, key, readAccount) : readAccount()
    ));

    const authContext = authManager.buildAuthContext(authModel);
    req.auth = isRead ? structuredClone(authContext) : authContext;
    const readProfile = () => require('../../hr/public').getEmployeeProfileByAccountId(req.auth.accountId);
    const profile = await measureAuthStage(authTimings, 'employeeProfile', () => (
      isRead ? shareInFlight(pendingProfiles, key, readProfile) : readProfile()
    ));
    req.auth.profileSetupRequired = !profile || !profile.isProfileUpdated;
    req.authTimings = authTimings;
    const setupError = requireAccountSetupComplete(req, res, error => error);
    if (setupError) return next(setupError);
    applyActionPolicy(req);
    if (req.auth.actionRbac && req.baseUrl === '/api/auth') {
      await require('../services/delegation.service').assertAdminRequest(req);
    }
    next();
  } catch (error) {
    if (error instanceof AppError) {
      next(error);
      return;
    }

    if (isJwtValidationError(error)) {
      next(new AppError('Authentication required', httpStatus.UNAUTHORIZED, true, errorCodes.AUTHENTICATION_ERROR));
      return;
    }

    next(error);
  }
}

module.exports = authenticate;
