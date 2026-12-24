const { allowedActions } = require('./designWorkflow');
const authPublic = require('../../auth/public');
const organization = require('../../organization/public');
const { designPermissions: P } = require('../constants/design.constants');

const teamScope = id => ({ scopeType: 'team', scopeId: String(id) });
const has = (auth, permission, id) => authPublic.canAccessScope(auth, permission, teamScope(id));

async function memberships(accountId) {
  const rows = await organization.listAccountOrganizationSummaries([String(accountId)]);
  return rows.filter(row => row.team?.status === 'active' && (!row.department || row.department.status === 'active'))
    .map(row => row.team);
}

function hasOwn(auth, permission) {
  return authPublic.canAccessScope(auth, permission, { scopeType: 'own', scopeId: String(auth.accountId) });
}

async function getIdeaOptions(auth) {
  if (!auth?.accountId || (!hasOwn(auth, P.IDEA_REQUEST) && !auth.scopes?.some(row =>
    row.scopeType === 'team' && row.scopeId && has(auth, P.IDEA_REQUEST, row.scopeId)))) {
    return { ownerTeams: [], designTeams: [], canCreate: false };
  }
  const [teams, design] = await Promise.all([memberships(auth.accountId), organization.listDesignTeams()]);
  const option = ({ id, name }) => ({ id: String(id), name });
  const ownerTeams = teams.filter(team => hasOwn(auth, P.IDEA_REQUEST) || has(auth, P.IDEA_REQUEST, team.id)).map(option);
  const designTeams = design.filter(team => team.status === 'active').map(option);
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
    || permissions.includes(P.ASSIGN) || permissions.includes(P.CANCEL)
    || (permissions.includes(P.READ) && !permissions.includes(P.WORK));
  if (hasOwn(auth, P.IDEA_REQUEST) || hasTeam(P.IDEA_REQUEST)) scope.requesterId = accountId;
  scope.allDesign = authPublic.isSuperAdmin(auth) || readsQueue(auth.permissions);
  for (const row of teams) {
    if (row.permissions?.includes(P.IDEA_TEAM_READ)) scope.ownerTeamIds.push(String(row.scopeId));
    if (readsQueue(row.permissions)) scope.designTeamIds.push(String(row.scopeId));
  }
  const ownWork = hasOwn(auth, P.WORK);
  if (hasTeam(P.WORK) || ownWork) {
    scope.workerId = accountId;
    scope.workerTeamIds = (await memberships(accountId)).filter(team => ownWork || has(auth, P.WORK, team.id)).map(team => String(team.id));
  }
  return scope;
}

function canWorkIdea(task, scope) {
  return scope.workerId && scope.workerTeamIds.includes(String(task.designTeamId))
    && scope.workerId === String(task.assignedDesignerId);
}

function canReadIdeaWork(task, scope) {
  return scope.allDesign || scope.designTeamIds.includes(String(task.designTeamId)) || canWorkIdea(task, scope);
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
  const assign = has(auth, P.ASSIGN, designTeamId);
  const mayClaim = assign && !task.assignedDesignerId && scope.workerTeamIds.includes(String(designTeamId));
  const actions = allowedActions(task, {
    actorId: auth.accountId,
    assign,
    selfAssign: has(auth, P.SELF_ASSIGN, designTeamId) || hasOwn(auth, P.SELF_ASSIGN),
    work: mayClaim || canWorkIdea(task, scope),
    review: has(auth, P.REVIEW, designTeamId),
    cancel: has(auth, P.CANCEL, designTeamId),
  });
  if (scope.requesterId === String(task.requestedByAccountId) && status === 'REQUESTED') actions.unshift('EDIT');
  return actions;
}

module.exports = { getIdeaOptions, resolveIdeaScope, canReadIdea, canReadIdeaWork, allowedIdeaActions };
