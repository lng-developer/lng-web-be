const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const authPublic = require('../../auth/public');
const catalog = require('../../catalog/public');
const hr = require('../../hr/public');
const media = require('../../media/public');
const organization = require('../../organization/public');
const repository = require('../repositories/designTask.repository');
const workScore = require('../../workScore/public');
const logger = require('../../../shared/utils/logger');
const { designScoreInput } = require('./designWorkScore.service');
const { notifyAccount } = require('./designNotification.service');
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
    ...task.submissions.filter(sub => canReadIdeaWork(task, scope) || sub.status === 'APPROVED'
      || (sub.status === 'SUBMITTED' && scope.requesterId === String(task.requestedByAccountId))).flatMap(sub => sub.assetIds),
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
  return { ...query, ideaScope: 'TEAM', ideaAccess };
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
    || task.submissions.some(submission => (submission.status === 'APPROVED' || canReadIdeaWork(task, scope)
      || (submission.status === 'SUBMITTED' && scope.requesterId === String(task.requestedByAccountId)))
      && submission.assetIds.map(String).includes(String(assetId))));
}

async function assertOutput(task, auth) {
  const scope = await resolveIdeaScope(auth);
  if (task.ideaScope !== 'TEAM' || !allowedIdeaActions(task, auth, scope).includes('SUBMIT')) throw forbidden();
}

async function assertReference(auth) {
  if (!(await resolveIdeaScope(auth)).requesterId) throw forbidden();
}

function titleFromBrief(brief) {
  return brief.replace(/\s+/g, ' ').slice(0, 160).replace(/[\uD800-\uDBFF]$/, '').trim();
}

async function content(payload, accountId, previous) {
  const fields = ['title', 'brief', 'referenceLink', 'referenceAssetIds', 'priority', 'difficulty', 'requestedOutputs', 'dueAt', 'productTypeGroupId'];
  const patch = Object.fromEntries(fields.filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]));
  if (patch.brief && !patch.title && (!previous || previous.title === titleFromBrief(previous.brief))) {
    patch.title = titleFromBrief(patch.brief);
  }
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
    salesChannelCode: payload.salesChannelCode,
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
  const updated = await save(task, auth, 'EDIT', await content(payload, scope.requesterId, task));
  return detail(updated, auth, scope);
}

async function eligibleDesigners(designTeamId, { search, accountId, auth } = {}) {
  const members = await organization.listTeamMemberAccess(designTeamId);
  const accountIds = members.map(member => member.accountId).filter(id => !accountId || accountId === id);
  if (!accountIds.length) return [];
  const profiles = await hr.listAssignableProfiles({ accountIds, search, limit: 100 });
  const required = auth?.actionRbac ? 'DESIGN:START' : P.WORK;
  const eligible = await authPublic.filterAssignableAccountIds(profiles.map(row => String(row.accountId)), required,
    { scopeType: 'team', scopeId: designTeamId, includeOwn: true });
  return profiles.filter(row => eligible.includes(String(row.accountId)) && accountIds.includes(String(row.accountId)));
}

async function assignees({ designTeamId, search }, auth) {
  const canList = auth?.actionRbac
    ? authPublic.canAction(auth, 'DESIGN:LIST_ASSIGNEES', { scopeType: 'team', scopeId: designTeamId })
      || authPublic.canAction(auth, 'DESIGN:ASSIGN', { scopeType: 'team', scopeId: designTeamId })
    : authPublic.canAccessScope(auth, P.ASSIGN, { scopeType: 'team', scopeId: designTeamId });
  if (!canList) throw forbidden();
  const query = await scopedQuery({ taskType: 'IDEA', ideaScope: 'TEAM', designTeamId }, auth);
  const [profiles, counts] = await Promise.all([eligibleDesigners(designTeamId, { search, auth }), repository.countActiveByDesigner(query)]);
  const totals = Object.fromEntries(counts.map(row => [row.assignedDesignerId, row.activeTaskCount]));
  return { items: profiles.map(row => ({
    id: String(row.accountId), fullName: row.fullName, avatarUrl: row.avatarUrl || null,
    activeTaskCount: totals[row.accountId] || 0,
  })) };
}

async function checkOutputs(task, outputs, uploader) {
  if (!outputs?.length) throw invalid('Provide at least one file');
  const kinds = new Set(outputs.map(file => file.kind));
  if (task.requestedOutputs?.length && (kinds.size !== task.requestedOutputs.length
    || !task.requestedOutputs.every(kind => kinds.has(kind)))) {
    throw invalid('Provide files for all requested output types');
  }
  if (new Set(outputs.map(file => String(file.assetId))).size !== outputs.length) throw invalid('Duplicate output asset');
  await Promise.all(outputs.map(file => media.assertIdeaAssetReady(toId(file.assetId), {
    purpose: 'IDEA_OUTPUT', accountId: String(uploader), taskId: toId(task), kind: file.kind,
  })));
}

async function transitionPatch(task, action, payload, actorId, auth) {
  const now = new Date();
  if (action === 'ASSIGN' || action === 'SELF_ASSIGN') {
    const assignedDesignerId = String(payload.assignedDesignerId);
    const designers = await eligibleDesigners(toId(task.designTeamId), { accountId: assignedDesignerId, auth });
    if (!designers.length) throw invalid('Designer is not eligible for this team');
    return { assignedDesignerId, assignedAt: now, status: 'ASSIGNED', ...(payload.difficulty ? { difficulty: payload.difficulty } : {}) };
  }
  if (action === 'START') return { status: 'IN_PROGRESS', startedAt: now };
  if (action === 'CANCEL') {
    if (!payload.cancelReason?.trim()) throw invalid('Cancellation reason is required');
    return { status: 'CANCELLED', cancelledAt: now, cancelledBy: actorId, cancelReason: payload.cancelReason };
  }
  const { submissions } = task;
  if (action === 'SUBMIT') {
    const { outputs, note } = payload;
    await checkOutputs(task, outputs, actorId);
    const assetIds = outputs.map(file => file.assetId);
    const fields = {
      submittedAt: now, submittedBy: actorId, note: note || null, status: 'SUBMITTED',
    };
    return {
      ...fields,
      submittedAssetIds: assetIds, rejectReason: null, rejectedBy: null, rejectedAt: null,
      submissions: [...submissions, { ...fields, assetIds, outputs, version: submissions.length + 1 }],
    };
  }
  const current = submissions.at(-1);
  if (current?.status !== 'SUBMITTED' || toId(current) !== payload.submissionId) throw stale();
  let review;
  if (action === 'APPROVE') {
    if (!current.assetIds.map(String).includes(payload.approvedAssetId)) throw invalid('Select an asset from the latest submission');
    await checkOutputs(task, current.outputs, current.submittedBy);
    review = { status: 'APPROVED', approvedBy: actorId, approvedAt: now, approvedAssetId: payload.approvedAssetId };
  } else {
    review = { status: 'REJECTED', rejectedBy: actorId, rejectedAt: now, rejectReason: payload.rejectReason };
  }
  return {
    ...review,
    ...(action === 'APPROVE' && payload.difficulty ? { difficulty: payload.difficulty } : {}),
    submissions: [...submissions.slice(0, -1), { ...current, ...review }],
  };
}

async function notifyTransition(task, previous, actorAccountId) {
  const notify = (recipientAccountId, event, title) => notifyAccount({
    recipientAccountId, actorAccountId, task, type: 'DESIGN_TASK_' + event,
    title, message: task.title, deduplicationScope: String(task.revision),
  });
  const recipients = [];
  if (task.status === 'ASSIGNED') {
    recipients.push(notify(task.assignedDesignerId, 'ASSIGNED', 'Idea assigned'));
    if (previous.assignedDesignerId && toId(task.assignedDesignerId) !== toId(previous.assignedDesignerId)) {
      recipients.push(notify(previous.assignedDesignerId, 'REASSIGNED', 'Idea reassigned'));
    }
  }
  if (task.status === 'SUBMITTED') recipients.push(notify(task.requestedByAccountId, 'SUBMITTED', 'Idea ready for review'));
  if (task.status === 'REJECTED') recipients.push(notify(task.assignedDesignerId, 'REJECTED', 'Idea needs revisions'));
  if (task.status === 'APPROVED') {
    for (const recipient of unique([task.requestedByAccountId, task.assignedDesignerId])) {
      recipients.push(notify(recipient, 'APPROVED', 'Idea completed'));
    }
  }
  if (task.status === 'CANCELLED') {
    for (const recipient of unique([task.assignedDesignerId, task.requestedByAccountId])) {
      recipients.push(notify(recipient, 'CANCELLED', 'Idea cancelled'));
    }
  }
  await Promise.all(recipients).catch(error => logger.warn('Idea notification failed', { taskId: toId(task), error }));
}

async function transition(task, action, payload, auth) {
  if (!auth?.actionRbac && action === 'ASSIGN' && String(payload.assignedDesignerId).toLowerCase() === String(auth.accountId).toLowerCase()) action = 'SELF_ASSIGN';
  const scope = await assertAction(task, auth, action, payload.revision);
  const patch = await transitionPatch(task, action, payload, auth.accountId, auth);
  const updated = await save(task, auth, action, patch, payload.rejectReason || payload.cancelReason);
  const warnings = [];
  if (updated.status === 'APPROVED') {
    try {
      await workScore.recordDesignSubmissionScore({
        ...designScoreInput(updated, updated.submissions.at(-1)), scoredBy: toId(updated.approvedBy),
      });
    } catch (error) {
      logger.error('design_work_score_creation_failed', { taskId: toId(updated), error });
      warnings.push({ code: 'SCORE_CREATION_FAILED' });
    }
  }
  await notifyTransition(updated, task, auth.accountId);
  const dto = await detail(updated, auth, scope);
  if (warnings.length) dto.warnings = warnings;
  return dto;
}

module.exports = { transition, canReadIdeaAsset, assertOutput, assertReference, filterOptions, getIdeaOptions, scopedQuery, list, detail, create, edit, assignees };
