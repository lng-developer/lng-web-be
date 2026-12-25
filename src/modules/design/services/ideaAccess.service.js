const { allowedActions } = require('./designWorkflow');
const authPublic = require('../../auth/public');
const organization = require('../../organization/public');
const { designPermissions: P } = require('../constants/design.constants');

const teamScope = id => ({ scopeType: 'team', scopeId: String(id) });
const has = (auth, permission, id) => authPublic.canAccessScope(auth, permission, teamScope(id));
const can = (auth, code, scope) => authPublic.canAction(auth, code, scope);
const canAnyScope = (auth, code) => authPublic.canAction(auth, code);

async function memberships(accountId) {
  const rows = await organization.listAccountOrganizationSummaries([String(accountId)]);
  return rows.filter(row => row.team?.status === 'active' && (!row.department || row.department.status === 'active'))
    .map(row => row.team);
}

function hasOwn(auth, permission) {
  return authPublic.canAccessScope(auth, permission, { scopeType: 'own', scopeId: String(auth.accountId) });
}

async function getIdeaOptions(auth) {
  if (!auth?.accountId) return { ownerTeams: [], designTeams: [], canCreate: false };
  const canRequest = auth.actionRbac
    ? canAnyScope(auth, 'DESIGN:CREATE')
    : hasOwn(auth, P.IDEA_REQUEST) || auth.scopes?.some(row =>
      row.scopeType === 'team' && row.scopeId && has(auth, P.IDEA_REQUEST, row.scopeId));
  if (!canRequest) return { ownerTeams: [], designTeams: [], canCreate: false };
  const [teams, design] = await Promise.all([memberships(auth.accountId), organization.listDesignTeams()]);
  const option = ({ id, name }) => ({ id: String(id), name });
  const ownerTeams = teams.filter(team => (auth.actionRbac
    ? can(auth, 'DESIGN:CREATE', { scopeType: 'global' }) || can(auth, 'DESIGN:CREATE', { scopeType: 'own' }) || can(auth, 'DESIGN:CREATE', teamScope(team.id))
    : hasOwn(auth, P.IDEA_REQUEST) || has(auth, P.IDEA_REQUEST, team.id))).map(option);
  const designTeams = design.filter(team => team.status === 'active').map(option);
  return { ownerTeams, designTeams, canCreate: Boolean(ownerTeams.length && designTeams.length) };
}

async function resolveIdeaScope(auth = {}) {
  const scope = { ownerTeamIds: [], designTeamIds: [], workerTeamIds: [] };
  if (!auth.accountId) return scope;
  const accountId = String(auth.accountId);
  if (auth.actionRbac) {
    const activeTeams = (await memberships(accountId)).map(team => String(team.id));
    if (canAnyScope(auth, 'DESIGN:CREATE') || canAnyScope(auth, 'DESIGN:UPDATE_IDEA')) {
      scope.requesterId = accountId;
    }
    scope.allDesign = authPublic.isSuperAdmin(auth) || can(auth, 'DESIGN:LIST', { scopeType: 'global' });
    for (const grant of authPublic.allowedScopes(auth, 'DESIGN:LIST')) {
      if (grant.scopeType === 'team' && grant.scopeId) {
        scope.designTeamIds.push(String(grant.scopeId));
        scope.ownerTeamIds.push(String(grant.scopeId));
      } else if (grant.scopeType === 'department' && grant.scopeId) {
        const deptTeams = await organization.listTeamsByDepartment(String(grant.scopeId));
        for (const t of deptTeams || []) {
          const tid = String(t._id || t.id);
          if (tid) {
            scope.designTeamIds.push(tid);
            scope.ownerTeamIds.push(tid);
          }
        }
      }
    }
    const canWorkAny = canAnyScope(auth, 'DESIGN:START') || canAnyScope(auth, 'DESIGN:SUBMIT');
    if (canWorkAny) {
      scope.workerId = accountId;
      scope.assignedOnlyWorker = true;
      scope.workerTeamIds = activeTeams.filter(id =>
        can(auth, 'DESIGN:START', { scopeType: 'own' }) || can(auth, 'DESIGN:SUBMIT', { scopeType: 'own' })
        || can(auth, 'DESIGN:START', teamScope(id)) || can(auth, 'DESIGN:SUBMIT', teamScope(id)));
    }
    return scope;
  }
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
  const requester = scope.requesterId === String(task.requestedByAccountId);
  if (auth.actionRbac) {
    const actions = [];
    const canWork = canWorkIdea(task, scope);
    const team = designTeamId ? teamScope(designTeamId) : { scopeType: 'global' };
    const ownerTeam = task.ownerTeamId ? teamScope(task.ownerTeamId) : null;
    const canReview = (code) => can(auth, code, team)
      || (ownerTeam && can(auth, code, ownerTeam))
      || (requester && can(auth, code, { scopeType: 'own' }));
    if (requester && status === 'REQUESTED' && (canAnyScope(auth, 'DESIGN:UPDATE_IDEA') || canAnyScope(auth, 'DESIGN:CREATE'))) actions.push('EDIT');
    if (can(auth, 'DESIGN:CANCEL', team) || (ownerTeam && can(auth, 'DESIGN:CANCEL', ownerTeam)) || (requester && status === 'REQUESTED' && canAnyScope(auth, 'DESIGN:CANCEL'))) actions.push('CANCEL');
    if (can(auth, 'DESIGN:ASSIGN', team) && ['REQUESTED', 'ASSIGNED'].includes(status)) actions.push('ASSIGN');
    if (canWork && status === 'ASSIGNED' && canAnyScope(auth, 'DESIGN:START')) actions.push('START');
    if (canWork && ['IN_PROGRESS', 'REJECTED'].includes(status) && canAnyScope(auth, 'DESIGN:SUBMIT')) actions.push('SUBMIT');
    if (status === 'SUBMITTED') {
      if (canReview('DESIGN:APPROVE')) actions.push('APPROVE');
      if (canReview('DESIGN:REJECT')) actions.push('REJECT');
    }
    return actions;
  }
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
  if (requester && status === 'REQUESTED') actions.unshift('EDIT');
  return actions;
}

module.exports = { getIdeaOptions, resolveIdeaScope, canReadIdea, canReadIdeaWork, allowedIdeaActions };
