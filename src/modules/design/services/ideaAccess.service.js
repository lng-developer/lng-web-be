const authPublic = require('../../auth/public');
const organization = require('../../organization/public');
const { designPermissions: P } = require('../constants/design.constants');

const teamScope = id => ({ scopeType: 'team', scopeId: String(id) });
const has = (auth, permission, id) => authPublic.canAccessScope(auth, permission, teamScope(id));

async function memberships(accountId) {
  const rows = await organization.listAccountOrganizationSummaries([String(accountId)]);
  return rows.filter(row => row.team?.status === 'ACTIVE' && (!row.department || row.department.status === 'ACTIVE'))
    .map(row => row.team);
}

function hasOwnRequest(auth) {
  return authPublic.canAccessScope(auth, P.IDEA_REQUEST, { scopeType: 'own', scopeId: String(auth.accountId) });
}

async function getIdeaOptions(auth) {
  if (!auth?.accountId) return { ownerTeams: [], designTeams: [], canCreate: false };
  const [teams, design] = await Promise.all([memberships(auth.accountId), organization.listDesignTeams()]);
  const option = ({ id, name }) => ({ id: String(id), name });
  const ownerTeams = teams.filter(team => hasOwnRequest(auth) || has(auth, P.IDEA_REQUEST, team.id)).map(option);
  const designTeams = design.filter(team => team.status === 'ACTIVE').map(option);
  return { ownerTeams, designTeams, canCreate: Boolean(ownerTeams.length && designTeams.length) };
}

async function resolveIdeaScope(auth = {}) {
  const scope = { ownerTeamIds: [], designTeamIds: [], workerTeamIds: [] };
  if (!auth.accountId) return scope;
  const accountId = String(auth.accountId);
  const teams = (auth.scopes || []).filter(row => row.scopeType === 'team' && row.scopeId && authPublic.isScopeActive(row));
  const hasTeam = permission => teams.some(row => row.permissions?.includes(permission));
  // DESIGNER bundles READ with WORK. It must not grant a team-wide queue to every worker.
  const readsQueue = (permissions = []) => permissions.includes(P.WRITE) || permissions.includes(P.REVIEW)
    || (permissions.includes(P.READ) && !permissions.includes(P.WORK));
  if (hasOwnRequest(auth) || hasTeam(P.IDEA_REQUEST)) scope.requesterId = accountId;
  scope.allDesign = authPublic.isSuperAdmin(auth) || readsQueue(auth.permissions);
  for (const row of teams) {
    if (row.permissions?.includes(P.IDEA_TEAM_READ)) scope.ownerTeamIds.push(String(row.scopeId));
    if (readsQueue(row.permissions)) scope.designTeamIds.push(String(row.scopeId));
  }
  if (hasTeam(P.WORK) || auth.permissions?.includes(P.WORK) || authPublic.isSuperAdmin(auth)) {
    scope.workerId = accountId;
    scope.workerTeamIds = (await memberships(accountId)).filter(team => has(auth, P.WORK, team.id)).map(team => String(team.id));
  }
  return scope;
}

function canReadIdeaWork(task, scope) {
  return scope.allDesign || scope.designTeamIds.includes(String(task.designTeamId))
    || (scope.workerId && scope.workerId === String(task.assignedDesignerId)
      && scope.workerTeamIds.includes(String(task.designTeamId)));
}

function canReadIdea(task, scope) {
  return Boolean(canReadIdeaWork(task, scope) || scope.ownerTeamIds.includes(String(task.ownerTeamId))
    || (scope.requesterId && scope.requesterId === String(task.requestedByAccountId)));
}

function allowedIdeaActions(task, auth, scope) {
  if (!canReadIdea(task, scope)) return [];
  const { status, designTeamId } = task;
  if (status === 'APPROVED') return ['DOWNLOAD_APPROVED'];
  if (status === 'CANCELLED') return [];
  const actions = [];
  const requester = scope.requesterId === String(task.requestedByAccountId);
  const writer = has(auth, P.WRITE, designTeamId);
  const assigned = scope.workerId === String(task.assignedDesignerId) && scope.workerTeamIds.includes(String(designTeamId));
  if (requester && status === 'REQUESTED') actions.push('EDIT');
  if (writer || (requester && status === 'REQUESTED')) actions.push('CANCEL');
  if (writer && ['REQUESTED', 'ASSIGNED'].includes(status)) actions.push('ASSIGN');
  if (assigned && status === 'ASSIGNED') actions.push('START');
  if (assigned && ['IN_PROGRESS', 'REJECTED'].includes(status)) actions.push('SUBMIT');
  if (status === 'SUBMITTED' && (writer || has(auth, P.REVIEW, designTeamId))
    && String(task.submittedBy) !== String(auth.accountId)) actions.push('APPROVE', 'REJECT');
  return actions;
}

module.exports = { getIdeaOptions, resolveIdeaScope, canReadIdea, canReadIdeaWork, allowedIdeaActions };
