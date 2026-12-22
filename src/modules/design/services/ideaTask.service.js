const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const authPublic = require('../../auth/public');
const catalog = require('../../catalog/public');
const hr = require('../../hr/public');
const media = require('../../media/public');
const organization = require('../../organization/public');
const repository = require('../repositories/designTask.repository');
const { designPermissions: P } = require('../constants/design.constants');
const { toId, toIdeaDto } = require('../dtos/designTask.dto');
const { recordDesignOperation } = require('./designOperationAudit.service');
const { allowedIdeaActions, canReadIdea, canReadIdeaWork, getIdeaOptions, resolveIdeaScope } = require('./ideaAccess.service');

const invalid = message => new AppError(message, httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
const forbidden = () => new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
const stale = () => new AppError('Idea changed. Refresh and try again.', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
const unique = values => [...new Set(values.filter(Boolean).map(String))];

async function formatIdeas(tasks, auth, scope, detail = false) {
  if (!tasks.length) return [];
  if (tasks.some(task => !canReadIdea(task, scope))) throw forbidden();
  const accountIds = unique(tasks.flatMap(task => [task.requestedByAccountId, task.assignedDesignerId]));
  const teamIds = unique(tasks.flatMap(task => [task.ownerTeamId, task.designTeamId]));
  const assetIds = unique(tasks.flatMap(task => [
    ...(detail ? task.referenceAssetIds : task.referenceAssetIds.slice(0, 1)),
    ...task.submissions.filter(sub => canReadIdeaWork(task, scope) || sub.status === 'APPROVED').flatMap(sub => sub.assetIds),
  ]));
  const [people, groups, files] = await Promise.all([
    hr.listEmployeeProfilesByAccountIds(accountIds), organization.listTeamsByIds(teamIds),
    assetIds.length ? media.getAssetsByIds(assetIds) : [],
  ]);
  const profiles = Object.fromEntries(people.map(person => [person.accountId, person]));
  const teams = Object.fromEntries(groups.map(team => [toId(team), team]));
  const assets = Object.fromEntries(files.map(file => [toId(file), file]));
  return tasks.map(task => toIdeaDto(task, {
    profiles, teams, assets, detail, readWork: canReadIdeaWork(task, scope),
    allowedActions: allowedIdeaActions(task, auth, scope),
  }));
}

async function detail(task, auth, scope) {
  return (await formatIdeas([task], auth, scope || await resolveIdeaScope(auth), true))[0];
}

async function scopedQuery(query, auth) {
  if (query.taskType !== 'IDEA' || query.batchSearch) throw invalid('Invalid Idea filter');
  const ideaAccess = await resolveIdeaScope(auth);
  if (!ideaAccess.allDesign && !ideaAccess.requesterId && !ideaAccess.ownerTeamIds.length
    && !ideaAccess.designTeamIds.length && !ideaAccess.workerTeamIds.length) throw forbidden();
  return { ...query, ideaAccess };
}

async function filterOptions({ ownerTeams = [], designTeams = [], sellers = [], designers = [] }) {
  const teamIds = unique([...ownerTeams, ...designTeams]);
  const peopleIds = unique([...sellers, ...designers]);
  const [teams, profiles] = await Promise.all([
    teamIds.length ? organization.listTeamsByIds(teamIds) : [],
    peopleIds.length ? hr.listEmployeeProfilesByAccountIds(peopleIds) : [],
  ]);
  const names = new Map([...teams.map(team => [toId(team), team.name]), ...profiles.map(row => [String(row.accountId), row.fullName])]);
  const options = ids => unique(ids).map(id => ({ id, name: names.get(id) || id }));
  return { ownerTeams: options(ownerTeams), designTeams: options(designTeams), sellers: options(sellers), designers: options(designers) };
}

async function list(query, auth) {
  const result = await repository.list(query);
  const { total, page, limit } = result;
  return { items: await formatIdeas(result.items, auth, query.ideaAccess), pagination: { total, page, limit } };
}

function selectTeam(id, options) {
  if (!id && options.length === 1) return options[0].id;
  if (!options.some(option => option.id === id)) throw invalid('Select an active, eligible team');
  return id;
}

async function canReadIdeaAsset(assetId, auth) {
  const scope = await resolveIdeaScope(auth);
  const tasks = await repository.findIdeaAssetLinks(assetId, scope);
  return tasks.some(task => task.referenceAssetIds.map(String).includes(String(assetId))
    || task.submissions.some(submission => (submission.status === 'APPROVED' || canReadIdeaWork(task, scope))
      && submission.assetIds.map(String).includes(String(assetId))));
}

async function assertOutput(task, auth) {
  const scope = await resolveIdeaScope(auth);
  if (task.ideaScope !== 'TEAM' || !allowedIdeaActions(task, auth, scope).includes('SUBMIT')) throw forbidden();
}

async function assertReference(auth) {
  if (!(await resolveIdeaScope(auth)).requesterId) throw forbidden();
}

async function content(payload, accountId) {
  const fields = ['title', 'brief', 'referenceLink', 'referenceAssetIds', 'priority', 'requestedOutputs', 'dueAt', 'productTypeGroupId'];
  const patch = Object.fromEntries(fields.filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]));
  if (patch.productTypeGroupId) {
    const group = await catalog.getProductTypeGroupById(patch.productTypeGroupId);
    if (group?.status !== 'ACTIVE') throw invalid('Product type group is not active');
    patch.productTypeName = group.name;
  }
  if (patch.referenceAssetIds?.length) {
    await Promise.all(patch.referenceAssetIds.map(id => media.assertIdeaAssetReady(id, { purpose: 'IDEA_REFERENCE', accountId })));
  }
  return patch;
}

async function audit(task, authContext, action, previous) {
  await recordDesignOperation({
    action: 'DESIGN_IDEA_' + action, entityId: toId(task), ownerTeamId: task.ownerTeamId, authContext,
    changes: { status: { from: previous?.status || null, to: task.status } },
    metadata: { revision: task.revision, designTeamId: toId(task.designTeamId), ownerTeamId: toId(task.ownerTeamId) },
    operationId: String(task.revision),
  });
}

async function create(payload, auth) {
  const scope = await resolveIdeaScope(auth);
  if (!scope.requesterId) throw forbidden();
  const options = await getIdeaOptions(auth);
  const task = await repository.create({
    taskType: 'IDEA', ideaScope: 'TEAM', requestedByAccountId: scope.requesterId,
    ownerTeamId: selectTeam(payload.ownerTeamId, options.ownerTeams),
    designTeamId: selectTeam(payload.designTeamId, options.designTeams),
    ...await content(payload, scope.requesterId),
    history: [{ action: 'CREATE', actorId: auth.accountId, at: new Date(), revision: 0 }],
  });
  await audit(task, auth, 'CREATE');
  return detail(task, auth, scope);
}

async function assertAction(task, auth, action, revision) {
  const scope = await resolveIdeaScope(auth);
  if (task.ideaScope !== 'TEAM' || !canReadIdea(task, scope)) throw forbidden();
  if (!Number.isInteger(revision)) throw invalid('Revision is required');
  if (revision !== task.revision) throw stale();
  if (!allowedIdeaActions(task, auth, scope).includes(action)) throw forbidden();
  return scope;
}

async function save(task, auth, action, patch, reason) {
  const entry = { action, actorId: auth.accountId, at: new Date(), revision: task.revision + 1, reason,
    assignedDesignerId: patch.assignedDesignerId || task.assignedDesignerId };
  const updated = await repository.updateById(toId(task), { ...patch, history: [...task.history, entry] }, {
    ideaScope: 'TEAM', revision: task.revision, status: task.status, assignedDesignerId: task.assignedDesignerId || null,
  });
  if (!updated) throw stale();
  await audit(updated, auth, action, task);
  return updated;
}

async function edit(task, payload, auth) {
  const scope = await assertAction(task, auth, 'EDIT', payload.revision);
  const updated = await save(task, auth, 'EDIT', await content(payload, scope.requesterId));
  return detail(updated, auth, scope);
}

async function eligibleDesigners(designTeamId, { search, accountId } = {}) {
  const members = await organization.listTeamMemberAccess(designTeamId);
  const accountIds = members.map(member => member.accountId).filter(id => !accountId || accountId === id);
  if (!accountIds.length) return [];
  const profiles = await hr.listAssignableProfiles({ accountIds, search, limit: 100 });
  const eligible = await authPublic.filterAssignableAccountIds(profiles.map(row => String(row.accountId)), P.WORK,
    { scopeType: 'team', scopeId: designTeamId });
  return profiles.filter(row => eligible.includes(String(row.accountId)) && accountIds.includes(String(row.accountId)));
}

async function assignees({ designTeamId, search }, auth) {
  if (!authPublic.canAccessScope(auth, P.WRITE, { scopeType: 'team', scopeId: designTeamId })) throw forbidden();
  const query = await scopedQuery({ taskType: 'IDEA', ideaScope: 'TEAM', designTeamId }, auth);
  const [profiles, counts] = await Promise.all([eligibleDesigners(designTeamId, { search }), repository.countActiveByDesigner(query)]);
  const totals = Object.fromEntries(counts.map(row => [row.assignedDesignerId, row.activeTaskCount]));
  return { items: profiles.map(row => ({
    id: String(row.accountId), fullName: row.fullName, avatarUrl: row.avatarUrl || null,
    activeTaskCount: totals[row.accountId] || 0,
  })) };
}

module.exports = { canReadIdeaAsset, assertOutput, assertReference, filterOptions, getIdeaOptions, scopedQuery, list, detail, create, edit, assignees };
