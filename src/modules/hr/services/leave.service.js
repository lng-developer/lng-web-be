const mongoose = require('mongoose');
const crypto = require('crypto');
const { Readable } = require('stream');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { getPaginationOffset, normalizePagination } = require('../../../shared/utils/pagination');
const authPublic = require('../../auth/public');
const auditPublic = require('../../audit/public');
const notificationPublic = require('../../notification/public');
const logger = require('../../../shared/utils/logger');
const organizationPublic = require('../../organization/public');
const {
  editableLeaveRequestStatuses,
  hrAttendanceStatuses,
  hrEmployeeStatuses,
  hrLeaveRequestStatuses,
  hrLeaveReviewStatuses,
  hrLeaveTypes,
  hrRequestStatuses,
  hrTimePermissions,
  leaveAttachmentMaxBytes,
} = require('../constants/hr.constants');
const {
  toLeaveBalanceDto,
  toLeaveRequestDto,
  toPaginatedLeaveRequestsDto,
} = require('../dtos/leave.dto');
const profileRepository = require('../repositories/employeeProfile.repository');
const repository = require('../repositories/leave.repository');
const payrollRepository = require('../repositories/payroll.repository');
const attendanceService = require('./attendance.service');
const {
  approvedWorkingDates, loadLeaveReviews, localDateKey, reviewedResult,
} = require('./leaveReview.service');
const { loadApprovalProfiles } = require('./requestApprovalProfiles.service');
const scheduleResolver = require('./scheduleResolver.service');

function appError(message, statusCode, code) {
  return new AppError(message, statusCode, true, code);
}

function conflict(message) {
  return appError(message, httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function invalid(message) {
  return appError(message, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

function toId(value) {
  return value ? String(value._id || value.id || value) : null;
}

function addDateKey(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateRange(startDateKey, endDateKey) {
  if (endDateKey < startDateKey) throw invalid('endDateKey must not be before startDateKey');
  if (startDateKey.slice(0, 4) !== endDateKey.slice(0, 4)) {
    throw invalid('A leave request must stay within one balance year');
  }
  const dates = [];
  for (let dateKey = startDateKey; dateKey <= endDateKey; dateKey = addDateKey(dateKey, 1)) {
    dates.push(dateKey);
    if (dates.length > 366) throw invalid('Leave request range is too large');
  }
  return dates;
}

function utcDateKey(value) {
  return value ? new Date(value).toISOString().slice(0, 10) : null;
}

function attendanceStatusForLeaveType(leaveType) {
  return ['UNPAID', 'PERSONAL_UNPAID'].includes(leaveType)
    ? hrAttendanceStatuses.UNPAID_LEAVE
    : hrAttendanceStatuses.PAID_LEAVE;
}

function scheduleSnapshot(context, profile) {
  return {
    assignmentId: toId(context.assignment),
    departmentId: toId(profile.departmentId),
    teamId: toId(profile.teamId),
    timezone: context.workLocation.timezone,
    calendarStatus: context.status,
    workLocation: {
      id: toId(context.workLocation),
      code: context.workLocation.code || null,
      name: context.workLocation.name || null,
    },
    shift: {
      id: toId(context.shift),
      code: context.shift.code || null,
      name: context.shift.name || null,
      startTime: context.shift.startTime,
      endTime: context.shift.endTime,
      breakMinutes: context.shift.breakMinutes ?? 0,
      graceMinutes: context.shift.graceMinutes ?? 0,
      durationMinutes: context.shift.durationMinutes,
      isOvernight: Boolean(context.shift.isOvernight),
    },
    calendarOverride: context.calendarOverride ? {
      id: toId(context.calendarOverride),
      kind: context.calendarOverride.kind || null,
      name: context.calendarOverride.name || null,
    } : null,
  };
}

async function getRequiredSelfProfile(authContext = {}) {
  if (!authContext.accountId) throw forbidden();
  const profile = await profileRepository.findByAccountId(authContext.accountId);
  if (
    !profile
    || profile.isDeleted
    || [hrEmployeeStatuses.RESIGNED, hrEmployeeStatuses.SUSPENDED].includes(profile.status)
  ) {
    throw notFound('Employee profile not found');
  }
  return profile;
}

async function actorSnapshot(authContext, reason = null) {
  if (authContext?.system) {
    return {
      actorId: null,
      actorName: 'SYSTEM',
      reason,
      occurredAt: new Date(),
    };
  }
  if (!authContext?.accountId) throw forbidden();
  const profile = await profileRepository.findByAccountId(authContext.accountId);
  let actorName = toId(profile?.accountId) === String(authContext.accountId) ? profile.fullName : null;
  if (!actorName) {
    const account = await authPublic.getCurrentAccount(authContext.accountId);
    actorName = account?.account?.email || null;
  }
  return {
    actorId: authContext.accountId,
    actorName,
    reason,
    occurredAt: new Date(),
  };
}

function hasGlobalPermission(authContext, permissions) {
  return permissions.some((permission) => (authContext.permissions || []).includes(permission));
}

function canAccessSnapshot(authContext, permission, snapshot) {
  if (authContext?.system) return true;
  if (hasGlobalPermission(authContext, [permission])) return true;
  return authPublic.canAccessScope(authContext, permission, {
    scopeType: 'team',
    scopeId: toId(snapshot?.teamId),
  }) || authPublic.canAccessScope(authContext, permission, {
    scopeType: 'department',
    scopeId: toId(snapshot?.departmentId),
  });
}

function assertCanApprove(request, authContext) {
  if (!canApproveRequest(request, authContext)) throw forbidden();
}

function assertCanCancel(request, authContext) {
  if (!canCancelRequestAccess(request, authContext)) throw forbidden();
}

function isRequester(request, authContext) {
  return String(request.requesterSnapshot?.accountId) === String(authContext.accountId);
}

function canApproveRequest(request, authContext) {
  return !isRequester(request, authContext)
    && canAccessSnapshot(authContext, hrTimePermissions.LEAVE_APPROVE, request.requesterSnapshot);
}

function canCancelRequestAccess(request, authContext) {
  return isRequester(request, authContext) || canApproveRequest(request, authContext);
}

function requestCapabilities(request, authContext, review) {
  const editable = editableLeaveRequestStatuses.includes(request.status);
  const decide = (action) => {
    if (!authContext.actionRbac) return canApproveRequest(request, authContext);
    const snapshot = request.requesterSnapshot;
    return !isRequester(request, authContext) && Boolean(authPublic.canAction(authContext, action, { scopeType: 'global' })
      || (snapshot?.teamId && authPublic.canAction(authContext, action, { scopeType: 'team', scopeId: snapshot.teamId }))
      || (snapshot?.departmentId && authPublic.canAction(authContext, action, { scopeType: 'department', scopeId: snapshot.departmentId })));
  };
  const canDecide = (action) => {
    if (request.status !== hrRequestStatuses.PENDING && review?.status !== hrLeaveReviewStatuses.OVERDUE) return false;
    if (!authContext.actionRbac) return canActOnCurrentApprovalStep(request, authContext);
    if (!decide(action)) return false;
    const step = currentApprovalStep(request);
    return !step?.approverAccountId
      || String(step.approverAccountId) === String(authContext.accountId)
      || authPublic.canAction(authContext, action, { scopeType: 'global' });
  };
  const self = (action) => editable && isRequester(request, authContext)
    && (!authContext.actionRbac || authPublic.canAction(authContext, action, { scopeType: 'own' }));
  const canEdit = !review && self('HR_LEAVE:UPDATE_SELF');
  let canCancel = review?.status !== hrLeaveReviewStatuses.VOID && self('HR_LEAVE:CANCEL_SELF');
  const activeWorkingDates = (request.workingDateSnapshots || [])
    .filter(({ dateKey }) => !(request.refundedDateKeys || []).includes(dateKey));
  if (request.status === hrRequestStatuses.APPROVED && decide('HR_LEAVE:CANCEL') && decide('HR_LEAVE:REFUND')) {
    const firstDate = request.workingDateSnapshots?.[0];
    canCancel = Boolean(firstDate?.scheduleSnapshot?.timezone)
      && localDateKey(new Date(), firstDate.scheduleSnapshot.timezone) < firstDate.dateKey;
  }
  return {
    view: true,
    edit: canEdit,
    approve: canDecide('HR_LEAVE:APPROVE') && (review?.canApprove ?? true),
    reject: canDecide('HR_LEAVE:REJECT') && review?.status !== hrLeaveReviewStatuses.VOID,
    cancel: canCancel,
    attach: !review && self('HR_LEAVE:ATTACH_SELF') && (authContext.actionRbac || hasGlobalPermission(authContext, [hrTimePermissions.LEAVE_WRITE])),
    refund: request.status === hrRequestStatuses.APPROVED
      && request.leaveType === hrLeaveTypes.ANNUAL
      && decide('HR_LEAVE:REFUND')
      && activeWorkingDates.length > 1,
  };
}

function conflictKeysFor(workingDateKeys, portion) {
  const portions = portion === 'FULL_DAY' ? ['MORNING', 'AFTERNOON'] : [portion];
  return workingDateKeys.flatMap((dateKey) => portions.map((part) => `${dateKey}:${part}`));
}

function isDuplicateKey(error) {
  return error?.code === 11000;
}

async function buildApprovalChain(profile) {
  if (!profile.teamId || typeof organizationPublic.listTeamMembers !== 'function') return [];
  const { leaders = [] } = await organizationPublic.listTeamMembers(toId(profile.teamId));
  const approver = leaders
    .filter((leader) => leader.accountId && String(leader.accountId) !== String(profile.accountId))
    .sort((left, right) => String(left.accountId).localeCompare(String(right.accountId)))[0];
  return approver ? [{ level: 1, approverAccountId: approver.accountId, status: 'PENDING' }] : [];
}

async function prepareRequest(payload, authContext = {}, excludeRequestId = null) {
  const profile = await getRequiredSelfProfile(authContext);
  if (payload.portion !== 'FULL_DAY' && payload.startDateKey !== payload.endDateKey) {
    throw invalid('A half-day request must use one work date');
  }

  const employmentStartDateKey = utcDateKey(profile.startDate);
  const employmentEndDateKey = utcDateKey(profile.endDate);
  if ((employmentStartDateKey && payload.startDateKey < employmentStartDateKey)
    || (employmentEndDateKey && payload.endDateKey > employmentEndDateKey)) {
    throw invalid('Leave request must stay within the employment period');
  }

  const allDateKeys = dateRange(payload.startDateKey, payload.endDateKey);
  const contexts = await Promise.all(allDateKeys.map(async (workDateKey) => ({
    workDateKey,
    context: await scheduleResolver.resolveWorkContext({ profileId: toId(profile), workDateKey }),
  })));
  const now = new Date();
  const pastPeriods = [...new Set(
    contexts
      .filter(({ workDateKey, context }) => workDateKey < localDateKey(now, context?.workLocation?.timezone))
      .map(({ workDateKey }) => workDateKey.slice(0, 7)),
  )];
  if (pastPeriods.length) {
    await assertPayrollOpenForPeriods(pastPeriods);
  }
  const workingDateSnapshots = [];
  for (const { workDateKey, context } of contexts) {
    if (context?.status === 'SCHEDULE_UNRESOLVED') {
      throw conflict(`Effective work schedule is unavailable for ${workDateKey}`);
    }
    if (!context?.isWorkingDay || context.status !== 'WORKING_DAY') continue;
    workingDateSnapshots.push({
      dateKey: workDateKey,
      units: payload.portion === 'FULL_DAY' ? 2 : 1,
      scheduleSnapshot: scheduleSnapshot(context, profile),
    });
  }
  if (!workingDateSnapshots.length) throw conflict('Leave range contains no working date');

  const workingDateKeys = workingDateSnapshots.map(({ dateKey }) => dateKey);
  const conflictKeys = conflictKeysFor(workingDateKeys, payload.portion);
  const overlaps = excludeRequestId
    ? await repository.findOverlappingRequests(toId(profile), conflictKeys, { excludeRequestId })
    : await repository.findOverlappingRequests(toId(profile), conflictKeys);
  const requestedUnits = workingDateSnapshots.reduce((total, entry) => total + entry.units, 0);
  return {
    profile,
    overlaps,
    draft: {
      profileId: toId(profile),
      accountId: authContext.accountId,
      year: Number(payload.startDateKey.slice(0, 4)),
      leaveType: payload.leaveType,
      attendanceStatus: attendanceStatusForLeaveType(payload.leaveType),
      portion: payload.portion,
      startDateKey: payload.startDateKey,
      endDateKey: payload.endDateKey,
      workingDateKeys,
      conflictKeys,
      workingDateSnapshots,
      requestedUnits,
      requesterSnapshot: {
        accountId: authContext.accountId,
        profileId: toId(profile),
        employeeCode: profile.employeeCode || null,
        fullName: profile.fullName,
        departmentId: toId(profile.departmentId),
        teamId: toId(profile.teamId),
      },
      reason: payload.reason,
      attachments: payload.attachments || [],
      status: hrRequestStatuses.PENDING,
    },
  };
}

async function previewRequest(payload, authContext = {}) {
  const { draft, overlaps } = await prepareRequest(payload, authContext);
  const balance = draft.leaveType === 'ANNUAL'
    ? await repository.findBalance(draft.profileId, draft.year, draft.leaveType)
    : null;
  const availableUnits = balance
    ? (balance.entitledUnits || 0) + (balance.carriedOverUnits || 0)
      + (balance.adjustmentUnits || 0) - (balance.usedUnits || 0)
    : null;
  return {
    requestedUnits: draft.requestedUnits,
    workingDateKeys: draft.workingDateKeys,
    conflictCount: overlaps.length,
    availableUnits,
    isPossible: !overlaps.length && (availableUnits === null || availableUnits >= draft.requestedUnits),
  };
}

async function notifyLeaveAction(request, action = request.status, reviewerId = null) {
  const requestId = toId(request);
  const needsChanges = action === hrLeaveRequestStatuses.CHANGES_REQUESTED;
  const resubmitted = action === 'RESUBMITTED';
  const awaitingApproval = action === hrRequestStatuses.PENDING || resubmitted;
  const next = awaitingApproval ? currentApprovalStep(request) : null;
  const recipientAccountId = awaitingApproval
    ? toId(next?.approverAccountId) || reviewerId
    : toId(request.requesterSnapshot?.accountId || request.accountId);
  if (!recipientAccountId) return;
  const revisionDate = needsChanges ? request.decision?.occurredAt : request.resubmittedAt;
  const revision = revisionDate ? `:${new Date(revisionDate).toISOString()}` : '';
  await notificationPublic.notify({
    recipientAccountId,
    type: `LEAVE_${action}`,
    title: needsChanges ? 'Leave request needs changes'
      : awaitingApproval ? 'Leave request awaiting approval' : `Leave request ${action.toLowerCase()}`,
    message: needsChanges && request.decision?.reason
      ? request.decision.reason : `Leave request ${requestId} is ${action.toLowerCase()}.`,
    relatedResource: { type: 'leaveRequest', id: requestId },
    deduplicationKey: `leave:${requestId}:${action}:${recipientAccountId}${revision}`,
  });
}

async function notifyLeave(request) {
  return notifyLeaveAction(request, request.status);
}

function leaveAuditScope(value = {}) {
  const snapshot = value.requesterSnapshot || value;
  if (snapshot.teamId) return { scopeType: 'TEAM', scopeId: toId(snapshot.teamId) };
  if (snapshot.departmentId) return { scopeType: 'DEPARTMENT', scopeId: toId(snapshot.departmentId) };
  return { scopeType: null, scopeId: null };
}

function leaveMutationIdentity(value = {}) {
  const history = (value.history || []).at(-1);
  const timestamp = history?.occurredAt || value.updatedAt || value.createdAt;
  return timestamp
    ? `${value.history?.length ? `history:${value.history.length}:` : 'time:'}${new Date(timestamp).toISOString()}`
    : 'persisted';
}

async function recordLeaveAudit(
  request,
  actorId,
  action = request.status,
  operationKey = null,
  { session = null, metadata = null } = {},
) {
  if (action === hrRequestStatuses.PENDING) return;
  const entityId = toId(request);
  try {
    await auditPublic.record({
      actorType: actorId ? 'ACCOUNT' : 'SYSTEM',
      actorAccountId: actorId || null,
      actorSnapshot: {},
      action,
      entityType: 'HR_LEAVE_REQUEST',
      entityId,
      ...leaveAuditScope(request),
      outcome: 'SUCCEEDED',
      source: 'HTTP',
      changes: null,
      metadata: metadata || { profileId: toId(request.profileId), leaveType: request.leaveType },
      deduplicationKey: `leave:${entityId}:${action}${operationKey ? `:${operationKey}` : ''}`,
    }, session ? { session } : {});
  } catch (error) {
    if (session) throw error;
    logger.warn('hr_leave_audit_write_failed', { action, entityId, error });
  }
}

async function recordLeaveBalanceAudit(action, balance, profile, actorId) {
  const entityId = toId(balance) || `${toId(profile)}:${balance.year}:${balance.leaveType}`;
  try {
    await auditPublic.record({
      actorType: actorId ? 'ACCOUNT' : 'SYSTEM',
      actorAccountId: actorId || null,
      actorSnapshot: {},
      action,
      entityType: 'HR_LEAVE_BALANCE',
      entityId,
      ...leaveAuditScope(profile),
      outcome: 'SUCCEEDED',
      source: 'HTTP',
      changes: null,
      metadata: {
        profileId: toId(profile),
        year: balance.year,
        leaveType: balance.leaveType,
      },
      deduplicationKey: `hr:${action.toLowerCase()}:${entityId}:${leaveMutationIdentity(balance)}`,
    }, {});
  } catch (error) {
    logger.warn('hr_leave_balance_audit_write_failed', { action, entityId, error });
  }
}

async function createRequest(payload, authContext = {}) {
  const { draft, overlaps, profile } = await prepareRequest(payload, authContext);
  if (overlaps.length) throw conflict('Leave request overlaps an existing request');
  draft.approvalChain = await buildApprovalChain(profile);
  try {
    const created = await repository.createRequest(draft);
    await recordLeaveAudit(created, authContext.accountId, 'HR_LEAVE_REQUEST_CREATED', null, {
      metadata: {
        profileId: toId(created.profileId),
        leaveType: created.leaveType,
        requestedUnits: created.requestedUnits,
      },
    });
    await notifyLeave(created);
    return toLeaveRequestDto(created);
  } catch (error) {
    if (isDuplicateKey(error)) throw conflict('Leave request overlaps an existing request');
    throw error;
  }
}

async function updateRequest(requestId, payload, authContext = {}) {
  const current = await getRequestOrThrow(requestId);
  if (!isRequester(current, authContext)) throw forbidden();
  if (!editableLeaveRequestStatuses.includes(current.status)) {
    throw conflict('Only pending or returned leave requests can be updated');
  }
  if (await reviewRequest(current)) throw conflict('Overdue leave requests can no longer be edited');
  const { draft, overlaps, profile } = await prepareRequest(payload, authContext, requestId);
  if (overlaps.length) throw conflict('Leave request overlaps an existing request');
  const { attachments: _attachments, status: _status, ...patch } = draft;

  try {
    if (current.status === hrLeaveRequestStatuses.CHANGES_REQUESTED) {
      const originalScope = leaveAuditScope(current);
      const newScope = leaveAuditScope(patch);
      const sameScope = originalScope.scopeType === newScope.scopeType && originalScope.scopeId === newScope.scopeId;
      const approvalChain = sameScope && current.approvalChain?.length
        ? current.approvalChain.map(({ level, approverAccountId }) => (
          { level, approverAccountId, status: hrRequestStatuses.PENDING }
        ))
        : await buildApprovalChain(profile);
      const firstLevel = Math.min(...approvalChain.map(({ level }) => level));
      const updated = await runTransaction(async (session) => {
        const submitted = await repository.transitionRequest(requestId, current.status, {
          ...patch,
          status: hrRequestStatuses.PENDING,
          approvalChain,
          currentApprovalLevel: Number.isFinite(firstLevel) ? firstLevel : 1,
          decision: null,
          resubmittedAt: new Date(),
        }, { session, expectedUpdatedAt: current.updatedAt });
        if (!submitted) throw conflict('Leave request changed before update');
        await recordLeaveAudit(
          submitted, authContext.accountId, 'HR_LEAVE_REQUEST_RESUBMITTED', leaveMutationIdentity(submitted), { session },
        );
        return submitted;
      });
      await notifyLeaveAction(updated, 'RESUBMITTED', sameScope ? toId(current.decision?.actorId) : null);
      return toLeaveRequestDto(updated);
    }

    const updated = await repository.updatePendingRequest(requestId, authContext.accountId, patch);
    if (!updated) throw conflict('Leave request changed before update');
    await recordLeaveAudit(updated, authContext.accountId, 'HR_LEAVE_REQUEST_UPDATED');
    return toLeaveRequestDto(updated);
  } catch (error) {
    if (isDuplicateKey(error)) throw conflict('Leave request overlaps an existing request');
    throw error;
  }
}

function leaveScopeFilters(authContext, permissions, { snapshot = false } = {}) {
  const prefix = snapshot ? 'requesterSnapshot.' : '';
  return (authContext.scopes || []).flatMap((scope) => {
    if (!permissions.some((permission) => (scope.permissions || []).includes(permission))) return [];
    if (scope.scopeType === 'team' && scope.scopeId) {
      return [{ [`${prefix}teamId`]: String(scope.scopeId) }];
    }
    if (scope.scopeType === 'department' && scope.scopeId) {
      return [{ [`${prefix}departmentId`]: String(scope.scopeId) }];
    }
    return [];
  });
}

async function requestPage(result, authContext, reviews = null) {
  const snapshots = (result.items || []).map((request) => request.requesterSnapshot || {});
  const departmentIds = [...new Set(snapshots.map((snapshot) => toId(snapshot.departmentId)).filter(Boolean))];
  const teamIds = [...new Set(snapshots.map((snapshot) => toId(snapshot.teamId)).filter(Boolean))];
  const [departments, teams, approvalProfiles, activeReviews] = await Promise.all([
    organizationPublic.listDepartmentsByIds(departmentIds),
    organizationPublic.listTeamsByIds(teamIds),
    loadApprovalProfiles(result.items),
    reviews || loadLeaveReviews(result.items || []),
  ]);
  const departmentsById = new Map(departments.map((department) => [toId(department), department]));
  const teamsById = new Map(teams.map((team) => [toId(team), team]));
  const page = toPaginatedLeaveRequestsDto(result, (request) => ({
    capabilities: requestCapabilities(request, authContext, activeReviews.get(toId(request))),
    review: activeReviews.get(toId(request)) || reviewedResult(request),
    approvalProfiles,
    requesterOrganization: {
      department: departmentsById.get(toId(request.requesterSnapshot?.departmentId)) || null,
      team: teamsById.get(toId(request.requesterSnapshot?.teamId)) || null,
    },
  }));
  return result.summary ? { ...page, summary: result.summary } : page;
}

async function readRequestPage(query, authContext) {
  const { status } = query;
  if ([...editableLeaveRequestStatuses, hrLeaveReviewStatuses.OVERDUE, hrLeaveReviewStatuses.VOID].includes(status)) {
    const statuses = editableLeaveRequestStatuses.includes(status) ? [status] : editableLeaveRequestStatuses;
    const candidates = await repository.listReviewCandidates(query, statuses);
    const reviews = await loadLeaveReviews(candidates);
    const matches = candidates.filter((item) => (reviews.get(toId(item))?.status || item.status) === status);
    const { page, limit } = normalizePagination(query);
    const offset = getPaginationOffset({ page, limit });
    return requestPage({
      items: matches.slice(offset, offset + limit),
      pagination: { page, limit, total: matches.length },
      summary: { total: matches.length, statusCounts: { [status]: matches.length } },
    }, authContext, reviews);
  }
  return requestPage(await repository.listRequests(query), authContext);
}

async function listRequests(query = {}, authContext = {}) {
  if (query.own) {
    const profile = await getRequiredSelfProfile(authContext);
    const { own: _own, ...safeQuery } = query;
    return readRequestPage({
      ...safeQuery,
      profileId: toId(profile),
    }, authContext);
  }

  const permissions = [hrTimePermissions.LEAVE_READ, hrTimePermissions.LEAVE_APPROVE];
  if (hasGlobalPermission(authContext, permissions)) {
    return readRequestPage(query, authContext);
  }
  const scopeFilters = leaveScopeFilters(authContext, permissions, { snapshot: true });
  if (!scopeFilters.length) throw forbidden();
  return readRequestPage({ ...query, scopeFilters }, authContext);
}

async function getMyBalances(year, authContext = {}) {
  const profile = await getRequiredSelfProfile(authContext);
  const balances = await repository.listBalances({ profileId: toId(profile), year });
  return balances.map(toLeaveBalanceDto);
}

async function listBalances(query = {}, authContext = {}) {
  const permissions = [hrTimePermissions.LEAVE_READ, hrTimePermissions.LEAVE_APPROVE];
  const isGlobal = hasGlobalPermission(authContext, permissions);
  const scopeFilters = isGlobal ? [] : leaveScopeFilters(authContext, permissions);
  if (!isGlobal && !scopeFilters.length) throw forbidden();
  const filter = { year: Number(query.year || new Date().getFullYear()) };
  if (query.profileId) filter.profileId = toId(query.profileId);
  if (query.leaveType) filter.leaveType = query.leaveType;
  if (query.teamId || !isGlobal) {
    const profiles = await profileRepository.listIds({
      teamId: query.teamId,
      scopeFilters,
      profileIds: filter.profileId ? [filter.profileId] : undefined,
    });
    filter.profileIds = profiles.map(toId);
    delete filter.profileId;
  }
  const balances = await repository.listBalances(filter);
  return balances.map(toLeaveBalanceDto);
}

function canReadProfile(authContext, profile) {
  const permissions = [hrTimePermissions.LEAVE_READ, hrTimePermissions.LEAVE_APPROVE];
  if (hasGlobalPermission(authContext, permissions)) return true;
  return permissions.some((permission) => canAccessSnapshot(authContext, permission, profile));
}

async function getBalance(profileId, year, leaveType, authContext = {}) {
  const profile = await profileRepository.findById(profileId);
  if (!profile || profile.isDeleted) throw notFound('Employee profile not found');
  if (!canReadProfile(authContext, profile)) throw forbidden();
  return toLeaveBalanceDto(await repository.findBalance(profileId, year, leaveType));
}

async function upsertBalance(profileId, year, leaveType, payload, authContext = {}) {
  const profile = await profileRepository.findById(profileId);
  if (!profile || profile.isDeleted) throw notFound('Employee profile not found');
  if (!canAccessSnapshot(authContext, hrTimePermissions.LEAVE_APPROVE, profile)) throw forbidden();
  const actor = await actorSnapshot(authContext, payload.reason);
  const balance = await repository.upsertBalance(
    profileId,
    year,
    leaveType,
    { entitledUnits: payload.entitledUnits, adjustmentUnits: payload.adjustmentUnits },
    {
      ...actor,
      action: 'SET',
      units: 0,
      entitledUnits: payload.entitledUnits,
      adjustmentUnits: payload.adjustmentUnits,
    },
  );
  await recordLeaveBalanceAudit('HR_LEAVE_BALANCE_SET', balance, profile, authContext.accountId);
  return toLeaveBalanceDto(balance);
}

async function runTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    await session.endSession();
  }
}

async function getRequestOrThrow(requestId, options) {
  const request = await repository.findRequestById(requestId, options);
  if (!request) throw notFound('Leave request not found');
  return request;
}

async function assertCanManageBalance(profileId, authContext) {
  const profile = await profileRepository.findById(profileId);
  if (!profile || profile.isDeleted) throw notFound('Employee profile not found');
  if (!canAccessSnapshot(authContext, hrTimePermissions.LEAVE_APPROVE, profile)) throw forbidden();
  return profile;
}

async function adjustBalance(profileId, year, leaveType, payload, authContext = {}) {
  const profile = await assertCanManageBalance(profileId, authContext);
  const actor = await actorSnapshot(authContext, payload.reason);
  await repository.ensureBalance(profileId, year, leaveType);
  const balance = await repository.adjustBalance(profileId, year, leaveType, payload.units, {
    ...actor,
    action: 'ADJUST',
    units: Math.abs(payload.units),
  });
  if (!balance) throw conflict('Leave balance adjustment would make available units negative');
  await recordLeaveBalanceAudit('HR_LEAVE_BALANCE_ADJUSTED', balance, profile, authContext.accountId);
  return toLeaveBalanceDto(balance);
}

async function targetProfileIds(profileIds = [], authContext) {
  const ids = profileIds.length
    ? [...new Set(profileIds.map(String))]
    : (await profileRepository.listIds({ status: hrEmployeeStatuses.ACTIVE })).map(toId);
  if (authContext.actionRbac) {
    // Validate the entire selection before mutating the first balance.
    for (const id of ids) await assertCanManageBalance(id, authContext);
  }
  return ids;
}

async function accrueBalances(payload, authContext = {}) {
  const profileIds = await targetProfileIds(payload.profileIds, authContext);
  const items = [];
  for (const profileId of profileIds) {
    const profile = await assertCanManageBalance(profileId, authContext);
    const actor = await actorSnapshot(authContext, payload.reason);
    await repository.ensureBalance(profileId, payload.year, 'ANNUAL');
    const updated = await repository.accrueBalance(
      profileId,
      payload.year,
      'ANNUAL',
      payload.month,
      payload.units,
      { ...actor, action: 'ACCRUE', units: payload.units },
    );
    if (updated) {
      await recordLeaveBalanceAudit('HR_LEAVE_BALANCE_ACCRUED', updated, profile, authContext.accountId);
      items.push(toLeaveBalanceDto(updated));
    }
  }
  return { items, processed: profileIds.length, changed: items.length };
}

async function resetBalances(payload, authContext = {}) {
  const profileIds = await targetProfileIds(payload.profileIds, authContext);
  const items = [];
  for (const profileId of profileIds) {
    const profile = await assertCanManageBalance(profileId, authContext);
    const actor = await actorSnapshot(authContext, payload.reason);
    const balance = await repository.resetBalance(
      profileId,
      payload.year,
      payload.leaveType,
      payload.entitledUnits,
      { ...actor, action: 'RESET', units: payload.entitledUnits },
    );
    await recordLeaveBalanceAudit('HR_LEAVE_BALANCE_RESET', balance, profile, authContext.accountId);
    items.push(toLeaveBalanceDto(balance));
  }
  return { items, processed: items.length };
}

async function carryOverBalances(payload, authContext = {}) {
  if (payload.toYear !== payload.fromYear + 1) throw invalid('toYear must follow fromYear');
  const profileIds = await targetProfileIds(payload.profileIds, authContext);
  const items = [];
  for (const profileId of profileIds) {
    const profile = await assertCanManageBalance(profileId, authContext);
    const previous = await repository.findBalance(profileId, payload.fromYear, payload.leaveType);
    if (!previous) continue;
    const available = Math.max(0, (previous.entitledUnits || 0) + (previous.carriedOverUnits || 0)
      + (previous.adjustmentUnits || 0) - (previous.usedUnits || 0));
    const units = Math.min(available, payload.maxUnits);
    const current = await repository.findBalance(profileId, payload.toYear, payload.leaveType);
    if (current?.carriedOverUnits === units) {
      items.push(toLeaveBalanceDto(current));
      continue;
    }
    const actor = await actorSnapshot(authContext, payload.reason);
    const balance = await repository.setCarryOver(
      profileId,
      payload.toYear,
      payload.leaveType,
      units,
      { ...actor, action: 'CARRY_OVER', units },
    );
    await recordLeaveBalanceAudit('HR_LEAVE_BALANCE_CARRIED_OVER', balance, profile, authContext.accountId);
    items.push(toLeaveBalanceDto(balance));
  }
  return { items, processed: items.length };
}

async function attachReferences(requestId, payload, authContext = {}) {
  return runTransaction(async (session) => {
    let request = await getRequestOrThrow(requestId, { session });
    if (!isRequester(request, authContext)) throw forbidden();
    let attachments = payload.attachments;
    while (attachments.length) {
      const knownMediaIds = new Set((request.attachments || []).map(({ mediaId }) => String(mediaId)));
      attachments = attachments.filter(({ mediaId }) => {
        const key = String(mediaId);
        if (knownMediaIds.has(key)) return false;
        knownMediaIds.add(key);
        return true;
      });
      if (!attachments.length) return toLeaveRequestDto(request);
      const updated = await repository.appendAttachments(
        requestId, authContext.accountId, attachments, { session },
      );
      if (!updated) {
        const refreshed = await getRequestOrThrow(requestId, { session });
        if (!isRequester(refreshed, authContext)) throw forbidden();
        if (!editableLeaveRequestStatuses.includes(refreshed.status)) {
          throw conflict('Attachments can only be added to a pending or returned request');
        }
        const previousCount = attachments.length;
        const persistedMediaIds = new Set(
          (refreshed.attachments || []).map(({ mediaId }) => String(mediaId)),
        );
        attachments = attachments.filter(({ mediaId }) => !persistedMediaIds.has(String(mediaId)));
        if (attachments.length === previousCount) throw conflict('Attachments changed concurrently');
        request = refreshed;
        continue;
      }
      const addedMediaIds = attachments.map(({ mediaId }) => String(mediaId));
      const operationKey = crypto.createHash('sha256')
        .update(addedMediaIds.sort().join(','))
        .digest('hex')
        .slice(0, 32);
      await recordLeaveAudit(updated, authContext.accountId, 'HR_LEAVE_ATTACHMENTS_ADDED', operationKey, {
        session,
        metadata: { profileId: toId(updated.profileId), attachmentCount: addedMediaIds.length },
      });
      return toLeaveRequestDto(updated);
    }
    return toLeaveRequestDto(request);
  });
}

async function uploadAttachment(requestId, file, authContext = {}) {
  const request = await getRequestOrThrow(requestId);
  if (!isRequester(request, authContext)) throw forbidden();
  if (!editableLeaveRequestStatuses.includes(request.status)) {
    throw conflict('Attachments can only be added to a pending or returned request');
  }
  if (!Buffer.isBuffer(file?.buffer) || !file.buffer.length || file.buffer.length > leaveAttachmentMaxBytes) {
    throw invalid('Select a non-empty attachment up to 10 MB');
  }

  const mediaPublic = require('../../media/public');
  const ownerId = toId(request);
  const metadata = { source: 'HR_LEAVE_ATTACHMENT', requestId: ownerId, privateStorage: true };
  const asset = await mediaPublic.storeAsset({
    stream: Readable.from(file.buffer),
    filename: file.originalname,
    mimeType: file.mimetype?.slice(0, 100) || null,
    ownerType: 'HR_LEAVE_REQUEST',
    ownerId,
    metadata,
    maxBytes: leaveAttachmentMaxBytes,
    storageProvider: mediaPublic.getStorageProvider() === 'wasabi' ? 'wasabi' : 'local',
  });
  const mediaId = toId(asset);

  try {
    return await attachReferences(ownerId, { attachments: [{
      mediaId,
      filename: asset.originalFilename,
      mimeType: asset.mimeType,
      uploadedAt: new Date(),
    }] }, authContext);
  } catch (error) {
    try {
      const saved = await repository.findRequestById(ownerId);
      if (saved?.attachments?.some((attachment) => attachment.mediaId === mediaId)) {
        return toLeaveRequestDto(saved);
      }
      await mediaPublic.discardUnattachedAsset(mediaId, metadata, 'HR_LEAVE_ATTACHMENT_NOT_LINKED');
    } catch (cleanupError) {
      logger.warn('hr_leave_attachment_cleanup_failed', { requestId: ownerId, mediaId, error: cleanupError });
    }
    throw error;
  }
}

async function withAttachment(requestId, mediaId, authContext, readFile) {
  const request = await getRequestOrThrow(requestId);
  if (!isRequester(request, authContext)
    && !canAccessSnapshot(authContext, hrTimePermissions.LEAVE_READ, request.requesterSnapshot)
    && !canApproveRequest(request, authContext)) throw forbidden();

  const attachment = (request.attachments || []).find((entry) => entry.mediaId === mediaId && entry.uploadedAt);
  if (!attachment) throw notFound('Leave attachment not found');

  const mediaPublic = require('../../media/public');
  const asset = await mediaPublic.getAsset(mediaId);
  if (asset.ownerType !== 'HR_LEAVE_REQUEST' || toId(asset.ownerId) !== toId(request)) {
    throw notFound('Leave attachment not found');
  }
  return mediaPublic.withAssetLocalReadFile(mediaId, readFile);
}

function currentApprovalStep(request) {
  return (request.approvalChain || [])
    .filter((step) => step.status === 'PENDING')
    .sort((left, right) => left.level - right.level)[0] || null;
}

function isGlobalApprover(authContext) {
  return hasGlobalPermission(authContext, [hrTimePermissions.LEAVE_APPROVE]);
}

function canActOnCurrentApprovalStep(request, authContext) {
  if (!canApproveRequest(request, authContext)) return false;
  const step = currentApprovalStep(request);
  return !step?.approverAccountId
    || String(step.approverAccountId) === String(authContext.accountId)
    || isGlobalApprover(authContext);
}

function assertCurrentApprover(request, authContext) {
  if (!canActOnCurrentApprovalStep(request, authContext)) throw forbidden();
}

function actedStepRetry(request, authContext) {
  return request.status === hrRequestStatuses.PENDING
    && (request.approvalChain || []).some((step) => (
      step.status === 'APPROVED' && String(step.actedByAccountId) === String(authContext.accountId)
    ));
}

async function reviewRequest(request, options) {
  return (await loadLeaveReviews([request], options)).get(toId(request));
}

async function assertPayrollOpenForPeriods(periods, session = null) {
  for (const period of periods) {
    const [year, month] = period.split('-').map(Number);
    const run = await payrollRepository.findRunByPeriod(month, year, session ? { session } : {});
    if (run && ['FINALIZED', 'PAID'].includes(run.status)) {
      throw conflict(`Payroll is closed for late leave in ${period}`);
    }
  }
}

async function assertPayrollOpenForLateLeave(review, session) {
  const periods = [...new Set(review.parts
    .filter(({ status }) => status === hrLeaveReviewStatuses.OVERDUE)
    .map(({ dateKey }) => dateKey.slice(0, 7)))];
  await assertPayrollOpenForPeriods(periods, session);
}

async function approveRequest(requestId, authContext = {}, payload = {}) {
  const request = await getRequestOrThrow(requestId);
  assertCanApprove(request, authContext);
  if (actedStepRetry(request, authContext)) {
    await notifyLeave(request);
    return toLeaveRequestDto(request);
  }
  assertCurrentApprover(request, authContext);
  if (![...editableLeaveRequestStatuses, hrRequestStatuses.APPROVED].includes(request.status)) {
    throw conflict('Leave request is already decided');
  }
  const decision = editableLeaveRequestStatuses.includes(request.status)
    ? await actorSnapshot(authContext, payload.reason?.trim() || null)
    : null;

  const approved = await runTransaction(async (session) => {
    const current = await getRequestOrThrow(requestId, { session });
    assertCanApprove(current, authContext);
    if (actedStepRetry(current, authContext)) return current;
    assertCurrentApprover(current, authContext);
    if (current.status === hrRequestStatuses.APPROVED) {
      await attendanceService.reconcileApprovedLeave(current, { session });
      await recordLeaveAudit(current, authContext.accountId, hrRequestStatuses.APPROVED, null, { session });
      return current;
    }
    const review = await reviewRequest(current, { session });
    if (current.status !== hrRequestStatuses.PENDING
      && !(current.status === hrLeaveRequestStatuses.CHANGES_REQUESTED && review?.status === hrLeaveReviewStatuses.OVERDUE)) {
      throw conflict('Leave request is already decided');
    }
    if (review) {
      if (!review.canApprove) throw conflict(review.status === hrLeaveReviewStatuses.VOID
        ? 'Leave request is void because the requested sessions were worked'
        : 'Attendance must be reconciled before late leave can be approved');
      if (review.requiresReason && !decision.reason) throw invalid('A reason is required for late leave approval');
      if (payload.approvalKey !== review.approvalKey) {
        throw conflict('Leave review changed; refresh the request before approval');
      }
    }

    const step = currentApprovalStep(current);
    const approvalChain = (current.approvalChain || []).map((candidate) => (
      !step || candidate.level !== step.level ? candidate : {
        ...candidate,
        status: 'APPROVED',
        actedByAccountId: authContext.accountId,
        actedAt: new Date(),
        ...(review?.requiresReason ? { comment: decision.reason } : {}),
      }
    ));
    if (isGlobalApprover(authContext)) {
      approvalChain.forEach((candidate) => {
        if (candidate.status === 'PENDING') {
          candidate.status = 'APPROVED';
          candidate.actedByAccountId = authContext.accountId;
          candidate.actedAt = new Date();
          if (review?.requiresReason) candidate.comment = decision.reason;
        }
      });
    }
    const next = approvalChain.find((candidate) => candidate.status === 'PENDING');
    if (next) {
      const updated = await repository.transitionRequest(requestId, current.status, {
        status: hrRequestStatuses.PENDING,
        approvalChain,
        currentApprovalLevel: next.level,
      }, {
        session,
        ...((current.approvalChain || []).length ? { expectedApprovalLevel: current.currentApprovalLevel || 1 } : {}),
      });
      if (!updated) throw conflict('Leave request changed before approval');
      await recordLeaveAudit(
        updated,
        authContext.accountId,
        'HR_LEAVE_APPROVAL_STEP_APPROVED',
        `level:${step?.level || current.currentApprovalLevel || 1}`,
        {
          session,
          metadata: {
            profileId: toId(updated.profileId),
            leaveType: updated.leaveType,
            approvalLevel: step?.level || current.currentApprovalLevel || 1,
          },
        },
      );
      return updated;
    }

    let projection = current;
    let outcome = {};
    if (review) {
      await assertPayrollOpenForLateLeave(review, session);
      const workingDateSnapshots = approvedWorkingDates(current, review);
      outcome = {
        workingDateSnapshots,
        workingDateKeys: workingDateSnapshots.map(({ dateKey }) => dateKey),
        conflictKeys: workingDateSnapshots.flatMap(({ dateKey, portion }) => conflictKeysFor([dateKey], portion)),
        requestedUnits: review.approvedUnits,
        lateApproval: review.requiresReason,
        reviewedParts: review.parts.map((part) => ({
          ...part, status: part.status === hrLeaveReviewStatuses.VOID ? part.status : hrRequestStatuses.APPROVED,
        })),
      };
      projection = { ...current, ...outcome };
    }
    await attendanceService.reconcileApprovedLeave(projection, { session });
    const history = {
      ...decision,
      requestId,
      action: 'CONSUME',
      units: projection.requestedUnits,
      reason: review?.requiresReason ? decision.reason : 'Leave request approved',
    };
    if (current.leaveType === 'ANNUAL') {
      const consumed = await repository.consumeBalanceUnits(
        toId(current.profileId),
        current.year,
        current.leaveType,
        projection.requestedUnits,
        history,
        { session },
      );
      if (consumed.modifiedCount !== 1) throw conflict('Insufficient leave balance');
    }

    const updated = await repository.transitionRequest(requestId, current.status, {
      ...outcome,
      status: hrRequestStatuses.APPROVED,
      approvalChain,
      decision,
    }, {
      session,
      ...((current.approvalChain || []).length ? { expectedApprovalLevel: current.currentApprovalLevel || 1 } : {}),
    });
    if (!updated) throw conflict('Leave request changed before approval');
    await recordLeaveAudit(updated, authContext.accountId, hrRequestStatuses.APPROVED, null, {
      session,
      ...(review?.requiresReason ? {
        metadata: { profileId: toId(updated.profileId), leaveType: updated.leaveType, lateApproval: true, reason: decision.reason },
      } : {}),
    });
    return updated;
  });
  await notifyLeaveAction(approved, approved.lateApproval ? 'APPROVED_LATE' : approved.status);
  return toLeaveRequestDto(approved, { review: reviewedResult(approved) });
}

async function requestChanges(requestId, payload, authContext = {}) {
  const request = await getRequestOrThrow(requestId);
  assertCurrentApprover(request, authContext);
  if (request.status === hrLeaveRequestStatuses.CHANGES_REQUESTED
    && toId(request.decision?.actorId) === String(authContext.accountId)) {
    await notifyLeave(request);
    return toLeaveRequestDto(request);
  }
  if (request.status !== hrRequestStatuses.PENDING
    || (payload.updatedAt && new Date(request.updatedAt).getTime() !== new Date(payload.updatedAt).getTime())) {
    throw conflict('Leave request changed before changes could be requested');
  }
  if (await reviewRequest(request)) throw conflict('Overdue leave requests can no longer be edited');
  const decision = await actorSnapshot(authContext, payload.reason);
  const updated = await runTransaction(async (session) => {
    const returned = await repository.transitionRequest(requestId, hrRequestStatuses.PENDING, {
      status: hrLeaveRequestStatuses.CHANGES_REQUESTED,
      decision,
    }, { session, expectedUpdatedAt: request.updatedAt });
    if (!returned) throw conflict('Leave request changed before changes could be requested');
    await recordLeaveAudit(
      returned, authContext.accountId, 'HR_LEAVE_CHANGES_REQUESTED', decision.occurredAt.toISOString(), {
        session,
        metadata: { profileId: toId(returned.profileId), approvalLevel: returned.currentApprovalLevel || 1 },
      },
    );
    return returned;
  });
  await notifyLeave(updated);
  return toLeaveRequestDto(updated);
}

async function rejectRequest(requestId, payload, authContext = {}) {
  const request = await getRequestOrThrow(requestId);
  assertCurrentApprover(request, authContext);
  if (request.status === hrRequestStatuses.REJECTED) {
    await recordLeaveAudit(request, authContext.accountId);
    await notifyLeave(request);
    return toLeaveRequestDto(request);
  }
  const review = await reviewRequest(request);
  if (review?.status === hrLeaveReviewStatuses.VOID || (
    request.status !== hrRequestStatuses.PENDING
    && !(request.status === hrLeaveRequestStatuses.CHANGES_REQUESTED && review?.status === hrLeaveReviewStatuses.OVERDUE)
  )) throw conflict('Leave request is already decided');
  const decision = await actorSnapshot(authContext, payload.reason);
  let rejected = await repository.transitionRequest(requestId, request.status, {
    status: hrRequestStatuses.REJECTED,
    decision,
    ...(review ? { reviewedParts: review.parts.map((part) => ({
      ...part, status: part.status === hrLeaveReviewStatuses.VOID ? part.status : hrRequestStatuses.REJECTED,
    })) } : {}),
  });
  if (!rejected) {
    rejected = await getRequestOrThrow(requestId);
    assertCurrentApprover(rejected, authContext);
    if (rejected.status !== hrRequestStatuses.REJECTED) {
      throw conflict('Leave request changed before rejection');
    }
  }
  await recordLeaveAudit(rejected, authContext.accountId);
  await notifyLeave(rejected);
  return toLeaveRequestDto(rejected, { review: reviewedResult(rejected) });
}

async function refundRequest(requestId, payload, authContext = {}) {
  const request = await getRequestOrThrow(requestId);
  assertCanApprove(request, authContext);
  if (request.status !== hrRequestStatuses.APPROVED) throw conflict('Only approved leave can be refunded');
  if (request.leaveType !== 'ANNUAL') throw conflict('Only annual leave can be refunded');
  const requestedDateKeys = [...new Set(payload.dateKeys)];
  if (requestedDateKeys.every((dateKey) => (request.refundedDateKeys || []).includes(dateKey))) {
    return toLeaveRequestDto(request);
  }

  const result = await runTransaction(async (session) => {
    const current = await getRequestOrThrow(requestId, { session });
    assertCanApprove(current, authContext);
    const activeDateKeys = requestedDateKeys
      .filter((dateKey) => !(current.refundedDateKeys || []).includes(dateKey));
    if (!activeDateKeys.length) return { request: current, mutated: false };
    const selected = (current.workingDateSnapshots || [])
      .filter((snapshot) => activeDateKeys.includes(snapshot.dateKey));
    if (selected.length !== activeDateKeys.length) throw invalid('Refund dates must belong to the active leave request');
    const remaining = (current.workingDateSnapshots || [])
      .filter((snapshot) => !activeDateKeys.includes(snapshot.dateKey));
    if (!remaining.length) throw invalid('Use cancellation to refund the entire leave request');
    const units = selected.reduce((total, snapshot) => total + snapshot.units, 0);
    const actor = await actorSnapshot(authContext, payload.reason);

    await attendanceService.reverseApprovedLeave(toId(current.profileId), requestId, { session });
    await attendanceService.reconcileApprovedLeave({ ...current, workingDateSnapshots: remaining }, { session });
    const balance = await repository.refundBalanceUnits(
      toId(current.profileId),
      current.year,
      current.leaveType,
      units,
      { ...actor, requestId, action: 'REFUND', units },
      { session },
    );
    if (balance.modifiedCount !== 1) throw conflict('Leave balance cannot be refunded');
    const workingDateKeys = remaining.map((snapshot) => snapshot.dateKey);
    const updated = await repository.transitionRequest(requestId, hrRequestStatuses.APPROVED, {
      startDateKey: workingDateKeys[0],
      endDateKey: workingDateKeys[workingDateKeys.length - 1],
      workingDateSnapshots: remaining,
      workingDateKeys,
      conflictKeys: remaining.flatMap(({ dateKey, portion }) => conflictKeysFor([dateKey], portion || current.portion)),
      requestedUnits: current.requestedUnits - units,
      refundedDateKeys: [...new Set([...(current.refundedDateKeys || []), ...activeDateKeys])],
      refunds: [...(current.refunds || []), {
        dateKeys: activeDateKeys,
        units,
        reason: payload.reason,
        actorId: authContext.accountId,
        occurredAt: actor.occurredAt,
      }],
    }, { session });
    if (!updated) throw conflict('Leave request changed before refund');
    const auditOperationKey = crypto.createHash('sha256')
      .update([...activeDateKeys].sort().join(','))
      .digest('hex');
    await recordLeaveAudit(updated, authContext.accountId, 'REFUNDED', auditOperationKey, { session });
    return { request: updated, mutated: true };
  });
  if (!result.mutated) return toLeaveRequestDto(result.request);
  await notifyLeaveAction(result.request, 'REFUNDED');
  return toLeaveRequestDto(result.request);
}

async function cancelRequest(requestId, payload, authContext = {}) {
  const request = await getRequestOrThrow(requestId);
  if (authContext.actionRbac) {
    if (isRequester(request, authContext)) {
      if (!authPublic.canAction(authContext, 'HR_LEAVE:CANCEL_SELF', { scopeType: 'own' })) throw forbidden();
    } else {
      authContext = authPublic.projectAction(authContext, 'HR_LEAVE:CANCEL+HR_LEAVE:REFUND', [hrTimePermissions.LEAVE_APPROVE]);
    }
  }
  assertCanCancel(request, authContext);
  if (request.status === hrRequestStatuses.CANCELLED) {
    await recordLeaveAudit(request, authContext.accountId);
    await notifyLeave(request);
    return toLeaveRequestDto(request);
  }
  const cancellation = await actorSnapshot(authContext, payload.reason);

  if (editableLeaveRequestStatuses.includes(request.status)) {
    if (String(request.requesterSnapshot.accountId) !== String(authContext.accountId)) throw forbidden();
    const review = await reviewRequest(request);
    if (review?.status === hrLeaveReviewStatuses.VOID) {
      throw conflict('Leave request is void because the requested sessions were worked');
    }
    let cancelled = await repository.transitionRequest(requestId, request.status, {
      status: hrRequestStatuses.CANCELLED,
      cancellation,
      ...(review ? { reviewedParts: review.parts.map((part) => ({
        ...part, status: part.status === hrLeaveReviewStatuses.VOID ? part.status : hrRequestStatuses.CANCELLED,
      })) } : {}),
    });
    if (!cancelled) {
      cancelled = await getRequestOrThrow(requestId);
      assertCanCancel(cancelled, authContext);
      if (cancelled.status !== hrRequestStatuses.CANCELLED) {
        throw conflict('Leave request changed before cancellation');
      }
    }
    await recordLeaveAudit(cancelled, authContext.accountId);
    await notifyLeave(cancelled);
    return toLeaveRequestDto(cancelled, { review: reviewedResult(cancelled) });
  }

  if (request.status !== hrRequestStatuses.APPROVED) throw conflict('Leave request cannot be cancelled');
  assertCanApprove(request, authContext);
  if (!payload.reason) throw invalid('Cancellation reason is required for an approved leave request');
  const cancelled = await runTransaction(async (session) => {
    const current = await getRequestOrThrow(requestId, { session });
    assertCanCancel(current, authContext);
    if (current.status === hrRequestStatuses.CANCELLED) return current;
    if (current.status !== hrRequestStatuses.APPROVED) {
      throw conflict('Leave request changed before cancellation');
    }
    assertCanApprove(current, authContext);
    const firstDate = current.workingDateSnapshots[0];
    const today = localDateKey(new Date(), firstDate.scheduleSnapshot.timezone);
    if (today >= firstDate.dateKey) {
      throw conflict('Approved leave can only be cancelled before it starts');
    }
    const activeUnits = current.workingDateSnapshots
      .reduce((total, snapshot) => total + snapshot.units, 0);

    await attendanceService.reverseApprovedLeave(toId(current.profileId), requestId, { session });
    if (current.leaveType === 'ANNUAL') {
      const refunded = await repository.refundBalanceUnits(
        toId(current.profileId),
        current.year,
        current.leaveType,
        activeUnits,
        {
          ...cancellation,
          requestId,
          action: 'REFUND',
          units: activeUnits,
        },
        { session },
      );
      if (refunded.modifiedCount !== 1) throw conflict('Leave balance cannot be refunded');
    }
    const updated = await repository.transitionRequest(requestId, hrRequestStatuses.APPROVED, {
      status: hrRequestStatuses.CANCELLED,
      cancellation,
    }, { session });
    if (!updated) throw conflict('Leave request changed before cancellation');
    await recordLeaveAudit(updated, authContext.accountId, hrRequestStatuses.CANCELLED, null, { session });
    return updated;
  });
  await notifyLeave(cancelled);
  return toLeaveRequestDto(cancelled);
}

module.exports = {
  accrueBalances,
  adjustBalance,
  approveRequest,
  attachReferences,
  cancelRequest,
  carryOverBalances,
  createRequest,
  getBalance,
  getMyBalances,
  listBalances,
  listRequests,
  previewRequest,
  refundRequest,
  rejectRequest,
  requestChanges,
  resetBalances,
  upsertBalance,
  updateRequest,
  uploadAttachment,
  withAttachment,
};
