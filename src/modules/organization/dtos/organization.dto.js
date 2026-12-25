function toDepartmentDto(department) {
  if (!department) {
    return null;
  }

  return {
    id: String(department._id || department.id),
    name: department.name,
    code: department.code,
    status: department.status,
    createdAt: department.createdAt,
    updatedAt: department.updatedAt,
    ...(department.teamCount !== undefined ? { teamCount: department.teamCount } : {}),
  };
}

function toTeamDto(team) {
  if (!team) {
    return null;
  }

  return {
    id: String(team._id || team.id),
    name: team.name,
    code: team.code,
    departmentId: String(team.departmentId),
    status: team.status,
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
    ...(team.memberCount !== undefined ? { memberCount: team.memberCount } : {}),
  };
}

function toTeamMemberDto(membership, authModel, profile = {}) {
  return {
    accountId: String(membership.accountId),
    accountActive: Boolean(authModel?.account),
    profileId: profile.id || null,
    avatarUrl: authModel?.account && profile.avatarUrl === `/api/hr/employee-profiles/${profile.id}/avatar`
      ? profile.avatarUrl : null,
    employeeCode: profile.employeeCode || null,
    fullName: profile.fullName || null,
    email: authModel?.account?.email || null,
    memberType: membership.memberType,
    roles: authModel?.roles || [],
    permissions: authModel?.permissions || [],
  };
}

function toAccountOrganizationDto(organization = {}) {
  const team = organization.team || null;
  const department = organization.department || null;

  return {
    accountId: String(organization.accountId),
    memberType: organization.memberType || null,
    team: team && team.id ? {
      id: String(team.id),
      name: team.name,
      code: team.code,
      status: team.status,
    } : null,
    department: department && department.id ? {
      id: String(department.id),
      name: department.name,
      code: department.code,
      status: department.status,
    } : null,
  };
}

function toPaginatedResponse(result, mapper) {
  const { page, limit, total } = result;
  return {
    items: result.items.map(mapper),
    pagination: result.pagination ?? { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

module.exports = {
  toDepartmentDto,
  toTeamDto,
  toTeamMemberDto,
  toAccountOrganizationDto,
  toPaginatedResponse,
};
