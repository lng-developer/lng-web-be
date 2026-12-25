const mongoose = require('mongoose');
const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const authPublic = require('../../auth/public');
const departmentRepository = require('../repositories/department.repository');
const teamRepository = require('../repositories/team.repository');
const teamMembershipRepository = require('../repositories/teamMembership.repository');
const {
  organizationStatuses,
  teamMemberTypes,
} = require('../constants');
const {
  toDepartmentDto,
  toTeamDto,
  toTeamMemberDto,
  toAccountOrganizationDto,
  toPaginatedResponse,
} = require('../dtos/organization.dto');

function getHrPublic() {
  return require('../../hr/public');
}

function assertValidObjectId(value, fieldName) {
  if (!mongoose.isValidObjectId(value)) {
    throw new AppError(`${fieldName} is invalid`, httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  }
}

function isDuplicateKeyError(error) {
  return error && error.code === 11000;
}

function normalizeCode(code) {
  return String(code).trim().toUpperCase();
}

async function syncDepartmentScope(department, { session } = {}) {
  await authPublic.syncScopeRegistry({
    scopeType: 'department',
    scopeId: department._id || department.id,
    name: department.name,
    status: department.status,
  }, undefined, undefined, { session });
}

async function syncTeamScope(team, { session } = {}) {
  await authPublic.syncScopeRegistry({
    scopeType: 'team',
    scopeId: team._id || team.id,
    name: team.name,
    status: team.status,
  }, undefined, undefined, { session });
}

async function runScopeSourceMutation(mutate, syncScope) {
  const session = await mongoose.startSession();
  try {
    let entity;
    await session.withTransaction(async () => {
      entity = await mutate(session);
      await syncScope(entity, { session });
    });
    return entity;
  } finally {
    await session.endSession();
  }
}

async function assertActiveDepartment(departmentId) {
  assertValidObjectId(departmentId, 'departmentId');
  const department = await departmentRepository.findById(departmentId);

  if (!department || department.status !== organizationStatuses.ACTIVE) {
    throw new AppError('Department not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  return department;
}

async function assertActiveTeam(teamId) {
  assertValidObjectId(teamId, 'teamId');
  const team = await teamRepository.findById(teamId);

  if (!team || team.status !== organizationStatuses.ACTIVE) {
    throw new AppError('Team not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  return team;
}

async function findActiveAccount(accountId) {
  assertValidObjectId(accountId, 'accountId');

  try {
    return await authPublic.getCurrentAccount(accountId);
  } catch (error) {
    if (error?.code === errorCodes.AUTHENTICATION_ERROR) return null;
    throw error;
  }
}

async function assertActiveAccount(accountId) {
  const account = await findActiveAccount(accountId);
  if (!account) {
    throw new AppError('Account not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }
  return account;
}

async function resolveAccountId(payload) {
  return payload.accountId;
}

function assertTeamAction(auth, action, team) {
  if (!auth?.actionRbac) return;
  const allowed = (team.departmentId && authPublic.canAction(auth, action, { scopeType: 'department', scopeId: team.departmentId }))
    || (team._id && authPublic.canAction(auth, action, { scopeType: 'team', scopeId: team._id }));
  if (!allowed) throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function assertCanManageTeam(team, actorAuth, memberType) {
  if (!actorAuth || actorAuth.actionRbac) {
    return;
  }

  const canManageDepartment = authPublic.canAccessScope(
    actorAuth,
    'TEAMS:WRITE',
    { scopeType: 'department', scopeId: team.departmentId },
  );

  if (canManageDepartment) {
    return;
  }

  const canManageTeamStaff = memberType === teamMemberTypes.MEMBER && authPublic.canAccessScope(
    actorAuth,
    'TEAMS:WRITE',
    { scopeType: 'team', scopeId: team._id || team.id },
  );

  if (canManageTeamStaff) {
    return;
  }

  throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function hasGlobalPermission(actorAuth, permission) {
  return (actorAuth?.permissions || []).includes(permission);
}

function hasAnyGlobalPermission(actorAuth, permissions) {
  return permissions.some((permission) => hasGlobalPermission(actorAuth, permission));
}

function canAccessAnyScopePermission(actorAuth, permissions, scope) {
  return permissions.some((permission) => authPublic.canAccessScope(actorAuth, permission, scope));
}

function getScopeIds(actorAuth, scopeType, permissions) {
  if (!actorAuth) {
    return null;
  }

  if (hasAnyGlobalPermission(actorAuth, permissions)) {
    return null;
  }

  return (actorAuth?.scopes || [])
    .filter((scope) => (
      scope.scopeType === scopeType
      && permissions.some((permission) => (scope.permissions || []).includes(permission))
    ))
    .map((scope) => String(scope.scopeId))
    .filter(Boolean);
}

const ORGANIZATION_READ_PERMISSIONS = ['AUTH:READ', 'AUTH:WRITE', 'TEAMS:READ', 'TEAMS:WRITE'];
const TEAM_SCOPE_READ_PERMISSIONS = ['TEAMS:READ', 'TEAMS:WRITE'];

async function syncTeamAccessAssignment(
  accountId,
  teamId,
  memberType,
  { session, authContext, httpContext } = {},
) {
  const options = { session, authContext, httpContext };
  if (memberType === teamMemberTypes.LEADER) {
    await authPublic.ensureTeamLeaderAssignment(accountId, teamId, options);
    return;
  }

  await authPublic.ensureTeamMemberAssignment(accountId, teamId, options);
}

async function upsertTeamMembership({ accountId, teamId, memberType = teamMemberTypes.MEMBER }, { session, actorAuth } = {}) {
  assertValidObjectId(accountId, 'accountId');
  const team = await assertActiveTeam(teamId);
  if (!Object.values(teamMemberTypes).includes(memberType)) {
    throw new AppError('memberType is invalid', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  }

  const existingMembership = await teamMembershipRepository.findActiveByAccountId(accountId, { session });
  const previousTeamId = existingMembership ? String(existingMembership.teamId) : null;
  const moved = Boolean(previousTeamId && previousTeamId !== String(team._id));
  if (actorAuth?.actionRbac) {
    if (memberType === teamMemberTypes.LEADER) assertTeamAction(actorAuth, 'TEAM_MEMBERS:ASSIGN_LEADER', team);
    if (existingMembership) {
      const previous = moved ? await assertActiveTeam(previousTeamId) : team;
      if (moved) assertTeamAction(actorAuth, 'TEAM_MEMBERS:REMOVE', previous);
      if (existingMembership.memberType === teamMemberTypes.LEADER && (moved || memberType !== teamMemberTypes.LEADER)) {
        assertTeamAction(actorAuth, 'TEAM_MEMBERS:REVOKE_LEADER', previous);
      }
    }
  }
  if (moved) await teamMembershipRepository.deactivateActiveByAccountId(accountId, { session });

  const membership = await teamMembershipRepository.upsertActive({
    accountId,
    teamId: team._id,
    memberType,
  }, { session });
  return { membership, moved, previousTeamId, team };
}

async function syncTeamMembership(payload, options = {}) {
  if (options.actorAuth?.actionRbac) {
    assertTeamAction(options.actorAuth, 'TEAM_MEMBERS:ADD', await assertActiveTeam(payload.teamId));
  }
  const { membership, moved, team, previousTeamId } = await upsertTeamMembership(payload, options);
  if (moved && options.actorAuth?.actionRbac) {
    await authPublic.deactivateTeamRoleAssignments(payload.accountId, previousTeamId, {
      session: options.session, authContext: options.actorAuth,
    });
  }
  await getHrPublic().syncEmployeeProfileTeam(payload.accountId, membership.teamId, {
    departmentId: team.departmentId,
    session: options.session,
  });
  return { ...toTeamMemberDto(membership), moved };
}

async function deactivateTeamMembership(accountId, { session, actorAuth } = {}) {
  assertValidObjectId(accountId, 'accountId');
  if (actorAuth?.actionRbac) {
    const existing = await teamMembershipRepository.findActiveByAccountId(accountId, { session });
    if (existing) {
      const previous = await assertActiveTeam(existing.teamId);
      assertTeamAction(actorAuth, 'TEAM_MEMBERS:REMOVE', previous);
      if (existing.memberType === teamMemberTypes.LEADER) assertTeamAction(actorAuth, 'TEAM_MEMBERS:REVOKE_LEADER', previous);
      await authPublic.deactivateTeamRoleAssignments(accountId, existing.teamId, { session, authContext: actorAuth });
    }
  }
  const membership = await teamMembershipRepository.deactivateActiveByAccountId(accountId, { session });
  await getHrPublic().syncEmployeeProfileTeam(accountId, null, { session });
  return membership;
}

async function listDepartments(query = {}, { actorAuth } = {}) {
  const directDepartmentIds = getScopeIds(actorAuth, 'department', ORGANIZATION_READ_PERMISSIONS);
  const teamIds = getScopeIds(actorAuth, 'team', ORGANIZATION_READ_PERMISSIONS);
  let departmentIds = directDepartmentIds;
  const scopedTeamCounts = new Map();

  if (teamIds && teamIds.length > 0) {
    const scopedTeams = await teamRepository.list({ ids: teamIds, page: 1, limit: teamIds.length });
    const parentDepartmentIds = scopedTeams.items.map((team) => String(team.departmentId));
    departmentIds = [...new Set([...(departmentIds || []), ...parentDepartmentIds])];
    parentDepartmentIds.forEach((departmentId) => {
      scopedTeamCounts.set(departmentId, (scopedTeamCounts.get(departmentId) || 0) + 1);
    });
  }

  if (departmentIds && departmentIds.length === 0) {
    return toPaginatedResponse({
      items: [],
      pagination: { page: 1, limit: query.limit || 20, total: 0, totalPages: 0 },
    }, toDepartmentDto);
  }

  const result = await departmentRepository.list({
    ...query,
    ...(departmentIds ? { ids: departmentIds } : {}),
  });
  const fullCountDepartmentIds = directDepartmentIds === null
    ? result.items.map((department) => String(department._id || department.id))
    : directDepartmentIds;
  const teamCounts = fullCountDepartmentIds.length > 0
    ? await teamRepository.countActiveByDepartmentIds(fullCountDepartmentIds)
    : new Map();
  return toPaginatedResponse({
    ...result,
    items: result.items.map((department) => ({
      ...department,
      teamCount: teamCounts.get(String(department._id || department.id))
        || scopedTeamCounts.get(String(department._id || department.id))
        || 0,
    })),
  }, toDepartmentDto);
}

async function createDepartment(payload) {
  try {
    const department = await runScopeSourceMutation((session) => departmentRepository.create({
      name: payload.name,
      code: normalizeCode(payload.code),
      status: organizationStatuses.ACTIVE,
    }, { session }), syncDepartmentScope);
    return toDepartmentDto(department);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('Department code already exists', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
    }

    throw error;
  }
}

async function getDepartment(departmentId, { actorAuth } = {}) {
  assertValidObjectId(departmentId, 'departmentId');
  const department = await departmentRepository.findById(departmentId);

  if (!department) {
    throw new AppError('Department not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  const canRead = !actorAuth || hasAnyGlobalPermission(actorAuth, ORGANIZATION_READ_PERMISSIONS)
    || canAccessAnyScopePermission(actorAuth, TEAM_SCOPE_READ_PERMISSIONS, {
      scopeType: 'department',
      scopeId: department._id || department.id,
    });

  if (!canRead) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  return toDepartmentDto(department);
}

async function getTeamByCode(code) {
  const team = await teamRepository.findByCode(code);
  if (!team || team.status !== organizationStatuses.ACTIVE) return null;
  return toTeamDto(team);
}

async function updateDepartment(departmentId, payload) {
  assertValidObjectId(departmentId, 'departmentId');
  const update = { ...payload };

  if (update.code) {
    update.code = normalizeCode(update.code);
  }

  try {
    const department = await runScopeSourceMutation(async (session) => {
      const updated = await departmentRepository.update(departmentId, update, { session });
      if (!updated) {
        throw new AppError('Department not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
      }
      return updated;
    }, syncDepartmentScope);
    return toDepartmentDto(department);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('Department code already exists', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
    }

    throw error;
  }
}

async function listTeams(query = {}, { actorAuth } = {}) {
  if (query.departmentId) {
    assertValidObjectId(query.departmentId, 'departmentId');
  }

  const teamIds = getScopeIds(actorAuth, 'team', ORGANIZATION_READ_PERMISSIONS);
  const departmentIds = getScopeIds(actorAuth, 'department', ORGANIZATION_READ_PERMISSIONS);

  if (
    (teamIds && teamIds.length === 0)
    && (departmentIds && departmentIds.length === 0)
  ) {
    return toPaginatedResponse({
      items: [],
      pagination: { page: 1, limit: query.limit || 20, total: 0, totalPages: 0 },
    }, toTeamDto);
  }

  if (teamIds && teamIds.length > 0) {
    query.ids = teamIds;
  }

  if (departmentIds && departmentIds.length > 0) {
    query.departmentIds = departmentIds;
  }

  const result = await teamRepository.list({
    ...query,
  });
  const memberCounts = await teamMembershipRepository.countActiveByTeamIds(
    result.items.map((team) => String(team._id || team.id)),
  );
  return toPaginatedResponse({
    ...result,
    items: result.items.map((team) => ({
      ...team,
      memberCount: memberCounts.get(String(team._id || team.id)) || 0,
    })),
  }, toTeamDto);
}

async function listAccountOrganizationSummaries(accountIds = []) {
  const uniqueAccountIds = [...new Set(accountIds.map((accountId) => String(accountId)))];

  uniqueAccountIds.forEach((accountId) => {
    assertValidObjectId(accountId, 'accountId');
  });

  const organizations = await teamMembershipRepository.listActiveOrganizationByAccountIds(uniqueAccountIds);
  return organizations.map(toAccountOrganizationDto);
}

async function createTeam(payload, { actorAuth } = {}) {
  assertTeamAction(actorAuth, 'TEAMS:CREATE', { departmentId: payload.departmentId });
  await assertActiveDepartment(payload.departmentId);

  try {
    const team = await runScopeSourceMutation((session) => teamRepository.create({
      name: payload.name,
      code: normalizeCode(payload.code),
      departmentId: payload.departmentId,
      status: organizationStatuses.ACTIVE,
    }, { session }), syncTeamScope);
    return toTeamDto(team);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('Team code already exists', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
    }

    throw error;
  }
}

async function getTeam(teamId, { actorAuth } = {}) {
  assertValidObjectId(teamId, 'teamId');
  const team = await teamRepository.findById(teamId);

  if (!team) {
    throw new AppError('Team not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  const canRead = !actorAuth || hasAnyGlobalPermission(actorAuth, ORGANIZATION_READ_PERMISSIONS)
    || canAccessAnyScopePermission(actorAuth, TEAM_SCOPE_READ_PERMISSIONS, {
      scopeType: 'team',
      scopeId: team._id || team.id,
    })
    || canAccessAnyScopePermission(actorAuth, TEAM_SCOPE_READ_PERMISSIONS, {
      scopeType: 'department',
      scopeId: team.departmentId,
    });

  if (!canRead) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  return toTeamDto(team);
}

async function updateTeam(teamId, payload, { actorAuth } = {}) {
  assertValidObjectId(teamId, 'teamId');
  if (actorAuth?.actionRbac) {
    const current = await teamRepository.findById(teamId);
    if (!current) throw new AppError('Team not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
    assertTeamAction(actorAuth, 'TEAMS:UPDATE', current);
    if (payload.departmentId && String(payload.departmentId) !== String(current.departmentId)) {
      assertTeamAction(actorAuth, 'TEAMS:UPDATE', { departmentId: payload.departmentId });
    }
  }
  const update = { ...payload };

  if (update.departmentId) {
    await assertActiveDepartment(update.departmentId);
  }

  if (update.code) {
    update.code = normalizeCode(update.code);
  }

  try {
    const team = await runScopeSourceMutation(async (session) => {
      const updated = await teamRepository.update(teamId, update, { session });
      if (!updated) {
        throw new AppError('Team not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
      }
      return updated;
    }, syncTeamScope);
    return toTeamDto(team);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('Team code already exists', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
    }

    throw error;
  }
}

async function addTeamMember(teamId, payload, { actorAuth, httpContext } = {}) {
  const accountId = await resolveAccountId(payload);
  const [team, authModel] = await Promise.all([
    assertActiveTeam(teamId),
    assertActiveAccount(accountId),
  ]);
  assertCanManageTeam(team, actorAuth, payload.memberType);
  const session = await mongoose.startSession();

  try {
    let membership;
    let moved = false;

    await session.withTransaction(async () => {
      let previousTeamId;
      ({ membership, moved, previousTeamId } = await upsertTeamMembership({
        accountId,
        teamId: team._id,
        memberType: payload.memberType,
      }, { session, actorAuth }));
      await getHrPublic().syncEmployeeProfileTeam(accountId, membership.teamId, {
        departmentId: team.departmentId,
        session,
      });

      if (moved) {
        await authPublic.deactivateTeamRoleAssignments(accountId, previousTeamId, {
          session, authContext: actorAuth, httpContext,
        });
      }
      await syncTeamAccessAssignment(accountId, team._id, payload.memberType, {
        session, authContext: actorAuth, httpContext,
      });
    });

    return {
      ...toTeamMemberDto(membership, authModel),
      moved,
    };
  } finally {
    await session.endSession();
  }
}

async function removeTeamMember(teamId, accountId, { actorAuth, httpContext } = {}) {
  const team = await assertActiveTeam(teamId);
  assertValidObjectId(accountId, 'accountId');
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const existingMembership = await teamMembershipRepository.findActiveByTeamAndAccount(
        teamId, accountId, { session },
      );
      if (!existingMembership) {
        throw new AppError('Team membership not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
      }
      assertCanManageTeam(team, actorAuth, existingMembership.memberType);
      if (existingMembership.memberType === teamMemberTypes.LEADER) {
        assertTeamAction(actorAuth, 'TEAM_MEMBERS:REVOKE_LEADER', team);
      }

      const membership = await teamMembershipRepository.deactivate(teamId, accountId, { session });
      if (!membership) {
        throw new AppError('Team membership not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
      }
      await getHrPublic().syncEmployeeProfileTeam(accountId, null, { session });
      await authPublic.deactivateTeamRoleAssignments(accountId, teamId, {
        session, authContext: actorAuth, httpContext,
      });
    });
    return { removed: true };
  } finally {
    await session.endSession();
  }
}

async function listTeamMembers(teamId, { actorAuth } = {}) {
  const team = await assertActiveTeam(teamId);
  const canRead = !actorAuth || hasAnyGlobalPermission(actorAuth, ORGANIZATION_READ_PERMISSIONS)
    || canAccessAnyScopePermission(
      actorAuth,
      TEAM_SCOPE_READ_PERMISSIONS,
      { scopeType: 'team', scopeId: team._id || team.id },
    ) || canAccessAnyScopePermission(
      actorAuth,
      TEAM_SCOPE_READ_PERMISSIONS,
      { scopeType: 'department', scopeId: team.departmentId },
    );

  if (!canRead) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  const memberships = await teamMembershipRepository.listActiveByTeam(team._id);
  const accountIds = memberships.map((membership) => String(membership.accountId));
  const [authModels, profiles] = await Promise.all([
    Promise.all(memberships.map((membership) => findActiveAccount(membership.accountId))),
    getHrPublic().listEmployeeProfilesByAccountIds(accountIds),
  ]);
  const profilesByAccountId = new Map(profiles.map((profile) => [String(profile.accountId), profile]));
  // The directory must allow cleanup of orphaned memberships. Internal callers
  // use these lists for access and approvals, so only return active accounts there.
  const members = memberships.map((membership, index) => toTeamMemberDto(
    membership,
    authModels[index],
    profilesByAccountId.get(String(membership.accountId)),
  )).filter((member) => actorAuth || member.accountActive);

  return {
    team: toTeamDto(team),
    leaders: members.filter((member) => member.memberType === teamMemberTypes.LEADER),
    members: members.filter((member) => member.memberType === teamMemberTypes.MEMBER),
  };
}

async function listTeamMemberAccess(teamId) {
  const team = await assertActiveTeam(teamId);
  const memberships = await teamMembershipRepository.listActiveByTeam(team._id);

  return memberships.map((membership) => ({
    accountId: String(membership.accountId),
    memberType: membership.memberType,
  }));
}

async function listMemberCandidates(query = {}) {
  const items = await getHrPublic().listAssignableProfiles({ search: query.search, limit: query.limit || 100 });
  return { items, total: items.length };
}

async function listTeamsByDepartment(departmentId) {
  await assertActiveDepartment(departmentId);
  const result = await teamRepository.list({
    departmentId,
    status: organizationStatuses.ACTIVE,
    page: 1,
    limit: 100,
  });

  return result.items.map(toTeamDto);
}

async function listDesignTeams() {
  const result = await teamRepository.list({
    status: organizationStatuses.ACTIVE,
    page: 1,
    limit: 100,
  });

  return result.items
    .filter((team) => /(^DES|DESIGN)/i.test(String(team.code || ''))
      || /design/i.test(String(team.name || '')))
    .map(toTeamDto);
}

async function listRoleAssignmentSource({ includeInactive = false } = {}) {
  const status = includeInactive ? undefined : organizationStatuses.ACTIVE;
  const [departments, teams, memberships] = await Promise.all([
    departmentRepository.list({ status, page: 1, limit: 1000 }),
    teamRepository.list({ status, page: 1, limit: 1000 }),
    teamMembershipRepository.list({ status }),
  ]);

  return {
    departments: departments.items.map(toDepartmentDto),
    teams: teams.items.map(toTeamDto),
    memberships: memberships.map((membership) => ({
      accountId: String(membership.accountId),
      teamId: String(membership.teamId),
      memberType: membership.memberType,
      status: membership.status,
    })),
  };
}

async function listLeadersForAccountIds(accountIds = []) {
  const uniqueAccountIds = [...new Set((accountIds || []).map(String))].filter(Boolean);
  if (uniqueAccountIds.length === 0) return [];

  const orgSummaries = await teamMembershipRepository.listActiveOrganizationByAccountIds(uniqueAccountIds);
  const teamIds = [...new Set(
    orgSummaries
      .map((item) => item?.team?.id)
      .filter(Boolean)
      .map(String)
  )];

  if (teamIds.length === 0) return [];
  return teamMembershipRepository.listActiveLeadersByTeamIds(teamIds);
}

async function migrateLegacyDepartments(items, options) {
  const result = await departmentRepository.migrateLegacyDepartments(items, options);
  if (options?.apply) await Promise.all(items.map(syncDepartmentScope));
  return result;
}

async function resolveLegacyDepartments(items) {
  return departmentRepository.resolveLegacyDepartments(items);
}

async function migrateLegacyTeams(items, options) {
  const result = await teamRepository.migrateLegacyTeams(items, options);
  if (options?.apply) await Promise.all(items.map(syncTeamScope));
  return result;
}

async function resolveLegacyTeams(items) {
  return teamRepository.resolveLegacyTeams(items);
}

async function migrateLegacyMemberships(items, options) {
  return teamMembershipRepository.migrateLegacyMemberships(items, options);
}

module.exports = {
  listDepartments,
  createDepartment,
  getDepartment,
  getTeamByCode,
  updateDepartment,
  listTeams,
  syncTeamMembership,
  deactivateTeamMembership,
  listAccountOrganizationSummaries,
  createTeam,
  getTeam,
  updateTeam,
  addTeamMember,
  removeTeamMember,
  listTeamMembers,
  listTeamMemberAccess,
  listMemberCandidates,
  listTeamsByDepartment,
  listDesignTeams,
  listRoleAssignmentSource,
  listLeadersForAccountIds,
  migrateLegacyDepartments,
  resolveLegacyDepartments,
  migrateLegacyTeams,
  resolveLegacyTeams,
  migrateLegacyMemberships,
};
