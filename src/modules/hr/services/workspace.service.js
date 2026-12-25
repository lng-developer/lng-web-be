const authPublic = require('../../auth/public');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { hrPermissions, hrTimePermissions } = require('../constants/hr.constants');
const announcementRepository = require('../repositories/announcement.repository');
const attendanceRepository = require('../repositories/attendance.repository');
const profileRepository = require('../repositories/employeeProfile.repository');
const leaveRepository = require('../repositories/leave.repository');
const overtimeRepository = require('../repositories/overtime.repository');
const payrollRepository = require('../repositories/payroll.repository');
const { toPayrollResultDto } = require('../dtos/payroll.dto');
const attendanceService = require('./attendance.service');
const profileService = require('./employeeProfile.service');
const { loadLeaveReviews } = require('./leaveReview.service');
const leaveService = require('./leave.service');
const overtimeService = require('./overtime.service');
const scheduleService = require('./schedule.service');
const scheduleResolver = require('./scheduleResolver.service');

const toId = (value) => value ? String(value._id || value.id || value) : null;
const emptyPage = () => ({ items: [], pagination: { page: 1, limit: 100, total: 0 } });
const permissionSet = (auth = {}) => new Set([
  ...(auth.permissions || []),
  ...(auth.scopes || []).flatMap((scope) => scope.permissions || []),
]);
const hasAny = (auth, codes) => {
  const granted = permissionSet(auth);
  return codes.some((code) => granted.has(code));
};
const scopedTeamReadPermissions = [
  hrPermissions.EMPLOYEE_READ,
  hrPermissions.CALENDAR_READ,
  hrPermissions.CALENDAR_WRITE,
  hrTimePermissions.SCHEDULE_READ,
  hrTimePermissions.ATTENDANCE_READ,
  hrTimePermissions.LEAVE_READ,
  hrTimePermissions.OVERTIME_READ,
];
const globalTeamWorkspacePermissions = [
  hrPermissions.EMPLOYEE_READ,
  hrPermissions.EMPLOYEE_WRITE,
  hrPermissions.CALENDAR_READ,
  hrPermissions.CALENDAR_WRITE,
  hrTimePermissions.SCHEDULE_READ,
  hrTimePermissions.SCHEDULE_WRITE,
  hrTimePermissions.ATTENDANCE_READ,
  hrTimePermissions.ATTENDANCE_MANAGE,
  hrTimePermissions.LEAVE_READ,
  hrTimePermissions.LEAVE_APPROVE,
  hrTimePermissions.OVERTIME_READ,
  hrTimePermissions.OVERTIME_APPROVE,
];

function resolveTeamWorkspaceTeamId(teamId, auth = {}) {
  if ((auth.permissions || []).some((permission) => globalTeamWorkspacePermissions.includes(permission))) {
    return teamId || null;
  }

  const allowedTeamIds = [...new Set((auth.scopes || [])
    .filter((scope) => String(scope.scopeType || '').toLowerCase() === 'team')
    .filter((scope) => (scope.permissions || []).some((permission) => scopedTeamReadPermissions.includes(permission)))
    .map((scope) => toId(scope.scopeId))
    .filter(Boolean))];

  if (teamId && allowedTeamIds.includes(String(teamId))) return teamId;
  if (!teamId && allowedTeamIds.length === 1) return allowedTeamIds[0];

  throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function monthDateKeys(year, month) {
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: count }, (_, index) => `${year}-${String(month).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`);
}

async function getMyWorkspace({ dateKey, year, month, announcementId }, authContext = {}) {
  const profile = await profileRepository.findByAccountId(authContext.accountId);
  if (!profile) throw new AppError('Employee profile not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  const profileId = toId(profile);
  const announcementFilter = {
    ...(announcementId ? { _id: announcementId } : {}),
    status: 'PUBLISHED',
    $or: [
      { sendToAll: true },
      { targetProfileIds: profile._id || profile.id },
      ...(profile.departmentId ? [{ targetDepartmentIds: profile.departmentId }] : []),
    ],
  };
  const dateKeys = monthDateKeys(year, month);
  const dateFrom = dateKeys[0];
  const dateTo = dateKeys.at(-1);
  const read = (resource) => !authContext.actionRbac
    || authPublic.canAction(authContext, `HR_${resource}:READ_SELF`, { scopeType: 'own' });
  const [schedule, attendance, monthlyAttendance, balances, leaveRequests, overtimeRequests, payroll, announcements] = await Promise.all([
    read('SCHEDULE') ? scheduleResolver.resolveWorkContexts({ profileId, workDateKeys: dateKeys }) : [],
    read('ATTENDANCE') ? attendanceRepository.findByProfileAndWorkDate(profileId, dateKey) : null,
    read('ATTENDANCE') ? attendanceRepository.list({ profileId, dateFrom, dateTo, limit: 100 }) : emptyPage(),
    read('LEAVE_BALANCES') ? leaveRepository.listBalances({ profileId, year }) : [],
    read('LEAVE') ? leaveRepository.listRequests({ profileId, dateFrom, dateTo, limit: 100 }) : emptyPage(),
    read('OVERTIME') ? overtimeRepository.listRequests({ profileId, dateFrom, dateTo, limit: 100 }) : emptyPage(),
    read('PAYROLL') ? payrollRepository.listResultsForAccount(authContext.accountId, { limit: 1 }) : emptyPage(),
    read('ANNOUNCEMENTS') ? announcementRepository.list({ filter: announcementFilter, limit: 5 }) : emptyPage(),
  ]);
  const requestedLeaves = leaveRequests.items || [];
  const leaveReviews = await loadLeaveReviews(requestedLeaves);
  const effectiveLeaves = requestedLeaves.map((request) => {
    const review = leaveReviews.get(toId(request));
    return review ? { ...request, status: review.status } : request;
  });
  const attendanceByDate = new Map((monthlyAttendance.items || []).map((item) => [item.workDateKey, item]));
  const calendar = schedule.map((day) => ({
    ...day,
    attendance: attendanceByDate.get(day.workDateKey) || null,
    leave: effectiveLeaves.filter((item) => item.reviewedParts?.length && item.workingDateKeys?.length
      ? item.workingDateKeys.includes(day.workDateKey)
      : item.startDateKey <= day.workDateKey && item.endDateKey >= day.workDateKey),
    overtime: (overtimeRequests.items || []).filter((item) => item.workDateKey === day.workDateKey),
  }));
  return {
    dateKey,
    profile: read('EMPLOYEES') ? { id: profileId, employeeCode: profile.employeeCode, fullName: profile.fullName, departmentId: toId(profile.departmentId), teamId: toId(profile.teamId), jobTitle: profile.jobTitle || null, status: profile.status } : null,
    today: { schedule: schedule.find((item) => item.workDateKey === dateKey) || null, attendance: attendance || null },
    schedule,
    calendar,
    leave: { balances, availableUnits: balances.reduce((sum, item) => sum + (item.availableUnits || 0), 0), requests: effectiveLeaves },
    overtime: { requests: overtimeRequests.items || [] },
    latestPayroll: authContext.actionRbac
      ? toPayrollResultDto(payroll.items?.[0], undefined, { includePayrollSettings: false })
      : payroll.items?.[0] || null,
    announcements: announcements.items || [],
  };
}

async function getTeamWorkspace({ dateKey, teamId, days = 1 }, authContext = {}) {
  const authorizedTeamId = resolveTeamWorkspaceTeamId(teamId, authContext);
  const scope = authorizedTeamId ? { scopeType: 'team', scopeId: authorizedTeamId } : { scopeType: 'global' };
  const section = (action, legacy, previous) => {
    if (!authContext.actionRbac) return previous ? authContext : null;
    return authPublic.canAction(authContext, action, scope) ? authPublic.projectAction(authContext, action, [legacy]) : null;
  };
  const attendanceAuth = section('HR_ATTENDANCE:READ', hrTimePermissions.ATTENDANCE_READ, hasAny(authContext, [hrTimePermissions.ATTENDANCE_READ, hrTimePermissions.ATTENDANCE_MANAGE]));
  const leaveAuth = section('HR_LEAVE:READ', hrTimePermissions.LEAVE_READ, hasAny(authContext, [hrTimePermissions.LEAVE_READ, hrTimePermissions.LEAVE_APPROVE]));
  const overtimeAuth = section('HR_OVERTIME:READ', hrTimePermissions.OVERTIME_READ, hasAny(authContext, [hrTimePermissions.OVERTIME_READ, hrTimePermissions.OVERTIME_APPROVE]));
  const scheduleAuth = section('HR_SHIFT_ASSIGNMENTS:READ', hrTimePermissions.SCHEDULE_READ, hasAny(authContext, [hrTimePermissions.SCHEDULE_READ, hrTimePermissions.SCHEDULE_WRITE]));
  const profilesAuth = section('HR_EMPLOYEES:LIST', hrPermissions.EMPLOYEE_READ, hasAny(authContext, [hrPermissions.EMPLOYEE_READ, hrPermissions.EMPLOYEE_WRITE, hrPermissions.CALENDAR_READ, hrPermissions.CALENDAR_WRITE, hrTimePermissions.SCHEDULE_READ, hrTimePermissions.SCHEDULE_WRITE, hrTimePermissions.ATTENDANCE_READ, hrTimePermissions.ATTENDANCE_MANAGE]));
  const query = { ...(authorizedTeamId ? { teamId: authorizedTeamId } : {}), limit: 100 };
  const rangeStart = new Date(`${dateKey}T00:00:00.000Z`);
  rangeStart.setUTCDate(rangeStart.getUTCDate() - days + 1);
  const dateFrom = rangeStart.toISOString().slice(0, 10);
  const [profiles, attendance, leaves, overtime, assignments] = await Promise.all([
    profilesAuth ? profileService.listProfiles(query, profilesAuth) : emptyPage(),
    attendanceAuth ? attendanceService.listAttendance({ ...query, dateFrom, dateTo: dateKey }, attendanceAuth) : emptyPage(),
    leaveAuth ? leaveService.listRequests({ ...query, status: 'PENDING' }, leaveAuth) : emptyPage(),
    overtimeAuth ? overtimeService.listRequests({ ...query, status: 'PENDING' }, overtimeAuth) : emptyPage(),
    scheduleAuth ? scheduleService.listAssignments(query, scheduleAuth) : emptyPage(),
  ]);
  return { dateKey, rangeDays: days, profiles, attendance, pendingLeaves: leaves, pendingOvertime: overtime, assignments };
}

module.exports = { getMyWorkspace, getTeamWorkspace };
