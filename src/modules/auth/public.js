const authenticate = require('./middlewares/authenticate');
const { personalSellerAccountId } = require('./services/sellerAccess.service');
const {
  authorizePermissions,
  authorizeScopedPermission,
  canAccessScope,
  isScopeActive,
  isSuperAdmin,
  isGlobalAdmin,
  authorizeAnyPermission,
  authorizeAnyGlobalPermission,
  authorizeRoles,
} = require('./middlewares/authorization');
const authManager = require('./services/authManager.service');
const authAdmin = require('./services/authAdmin.service');
const authMigration = require('./services/authMigration.service');
const extensionToken = require('./services/extensionToken.service');

const { canAction, allowedScopes, projectAction, actionRbacEnabled } = require('./services/actionAccess.service');
const { extensionAllows } = require('./middlewares/actionPolicy');

const publicPort = {
  canAction, allowedScopes, projectAction, actionRbacEnabled, extensionAllows,
  assertDelegableAssignments: require('./services/delegation.service').assertDelegableAssignments,
  personalSellerAccountId,
  authenticate,
  authorizePermissions,
  authorizeScopedPermission,
  canAccessScope,
  isScopeActive,
  isSuperAdmin,
  isGlobalAdmin,
  authorizeAnyPermission,
  authorizeAnyGlobalPermission,
  authorizeRoles,
  getCurrentAccount: authManager.getCurrentAccount,
  verifyAccessToken: authManager.verifyAccessToken,
  buildAuthContext: authManager.buildAuthContext,
  invalidatePermissionCache: authManager.invalidatePermissionCache,
  filterAssignableAccountIds: authManager.filterAssignableAccountIds,
  listChatDirectory: authManager.listChatDirectory,
  listOperatingCostAccounts: authManager.listOperatingCostAccounts,
  listAccountIdsByScopes: authManager.listAccountIdsByScopes,
  listTeamScopedAccountIds: authManager.listTeamScopedAccountIds,
  resolveScopedMembers: authManager.resolveScopedMembers,
  hasTeamQueueScope: authManager.hasTeamQueueScope,
  listMigrationAccounts: authManager.listMigrationAccounts,
  migrateLegacyIdentities: authMigration.migrateLegacyIdentities,
  hasPermissionCodes: authManager.hasPermissionCodes,
  listScopes: authAdmin.listScopes,
  getAccountStatusCounts: authAdmin.getAccountStatusCounts,
  listAssignableRoles: authAdmin.listAssignableRoles,
  syncScopeRegistry: authAdmin.syncScopeRegistry,
  createProvisionedAccount: authAdmin.createProvisionedAccount,
  ensureTeamLeaderAssignment: authAdmin.ensureTeamLeaderAssignment,
  ensureTeamMemberAssignment: authAdmin.ensureTeamMemberAssignment,
  deactivateTeamRoleAssignments: authAdmin.deactivateTeamRoleAssignments,
  getExtensionTokenMetadataByIds: extensionToken.getMetadataByIds,
  findAccountByMicrosoftId: authManager.findAccountByMicrosoftId,
  findAccountByEmail: authManager.findAccountByEmail,
  linkMicrosoftAccount: authManager.linkMicrosoftAccount,
  ensureTeamsAccount: authManager.ensureTeamsAccount,
};

module.exports = publicPort;
