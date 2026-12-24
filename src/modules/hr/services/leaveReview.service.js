const { createHash } = require('node:crypto');
const {
  editableLeaveRequestStatuses,
  hrAttendanceStatuses,
  hrLeaveReviewStatuses,
  hrRequestStatuses,
} = require('../constants/hr.constants');
const attendanceRepository = require('../repositories/attendance.repository');
const attendanceService = require('./attendance.service');

const DEFAULT_LEAVE_TIMEZONE = 'Asia/Ho_Chi_Minh';
const { OVERDUE, VOID, RECONCILE } = hrLeaveReviewStatuses;
const { PENDING, APPROVED, CANCELLED } = hrRequestStatuses;

function localDateKey(instant, timezone = DEFAULT_LEAVE_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isPastWorkDate({ dateKey, scheduleSnapshot }, now) {
  if (dateKey >= localDateKey(now, scheduleSnapshot?.timezone)) return false;
  const shift = scheduleSnapshot?.shift;
  if (!shift?.isOvernight || !shift.startTime || !shift.endTime || !scheduleSnapshot.timezone) return true;
  return now >= attendanceService.buildLeaveScheduleSnapshot(dateKey, scheduleSnapshot).plannedEndAt;
}

function workDates(request) {
  if (request.workingDateSnapshots?.length) return request.workingDateSnapshots;
  const keys = request.workingDateKeys?.length ? request.workingDateKeys : [request.startDateKey].filter(Boolean);
  return keys.map((dateKey) => ({ dateKey }));
}

function portionsOf(portion) {
  return portion === 'FULL_DAY' ? ['MORNING', 'AFTERNOON'] : [portion];
}

function confirmedWork(snapshot, attendance) {
  if (!snapshot.scheduleSnapshot?.timezone || !snapshot.scheduleSnapshot?.shift?.startTime
    || !snapshot.scheduleSnapshot?.shift?.endTime) return null;
  if (!attendance) return [];
  const { checkInAt, checkOutAt, status, isManualEdited, workDayValue } = attendance;
  if (!checkInAt && !checkOutAt) {
    if (status === hrAttendanceStatuses.ABSENT) return [];
    if (isManualEdited && status === hrAttendanceStatuses.PRESENT && workDayValue >= 1) {
      return ['MORNING', 'AFTERNOON'];
    }
    if (attendance.leaveSegments?.length) return [];
    return null;
  }
  if (!checkInAt || !checkOutAt || status === hrAttendanceStatuses.ERROR) return null;
  const start = new Date(checkInAt).getTime();
  const end = new Date(checkOutAt).getTime();
  if (!(end > start)) return null;
  const worked = attendanceService.workedLeaveSessions(snapshot.dateKey, snapshot.scheduleSnapshot, start, end);
  if (!worked.morning && !worked.afternoon) return null;
  return [
    ...(worked.morning ? ['MORNING'] : []),
    ...(worked.afternoon ? ['AFTERNOON'] : []),
  ];
}

function buildReview(request, dates, attendanceByDate, now) {
  const parts = dates.flatMap((snapshot) => {
    const expired = isPastWorkDate(snapshot, now);
    const worked = expired ? confirmedWork(snapshot, attendanceByDate.get(snapshot.dateKey)) : [];
    return portionsOf(request.portion).map((portion) => ({
      dateKey: snapshot.dateKey,
      portion,
      status: !expired ? PENDING : worked === null ? RECONCILE : worked.includes(portion) ? VOID : OVERDUE,
    }));
  });
  if (!parts.some((part) => part.status !== PENDING)) return undefined;

  const eligible = parts.filter((part) => [PENDING, OVERDUE].includes(part.status));
  return {
    status: parts.every((part) => part.status === VOID) ? VOID : OVERDUE,
    parts,
    approvedUnits: eligible.length,
    canApprove: eligible.length > 0 && !parts.some((part) => part.status === RECONCILE),
    requiresReason: eligible.some((part) => part.status === OVERDUE),
    approvalKey: createHash('sha256').update(JSON.stringify([request.updatedAt, parts])).digest('hex'),
  };
}

async function loadLeaveReviews(requests, { now = new Date(), session } = {}) {
  const active = [];
  const datesByProfile = new Map();
  for (const request of requests) {
    if (!editableLeaveRequestStatuses.includes(request.status)) continue;
    const dates = workDates(request);
    const expired = dates.filter((snapshot) => isPastWorkDate(snapshot, now));
    if (!expired.length) continue;
    const profileId = String(request.profileId);
    const profileDates = datesByProfile.get(profileId) || new Set();
    expired.forEach(({ dateKey }) => profileDates.add(dateKey));
    datesByProfile.set(profileId, profileDates);
    active.push({ request, dates, profileId });
  }
  if (!active.length) return new Map();

  const attendanceByProfile = new Map();
  for (const record of await attendanceRepository.listForLeaveReview(datesByProfile, { session })) {
    const profileId = String(record.profileId);
    const records = attendanceByProfile.get(profileId) || new Map();
    records.set(record.workDateKey, record);
    attendanceByProfile.set(profileId, records);
  }
  return new Map(active.map(({ request, dates, profileId }) => [
    String(request._id || request.id),
    buildReview(request, dates, attendanceByProfile.get(profileId) || new Map(), now),
  ]));
}

function reviewedResult(request) {
  if (!request.reviewedParts?.length) return undefined;
  const refunded = new Set(request.refundedDateKeys || []);
  const parts = request.reviewedParts.map(({ dateKey, portion, status }) => ({
    dateKey,
    portion,
    status: status === VOID ? VOID : refunded.has(dateKey) ? 'REFUNDED' : request.status === CANCELLED ? CANCELLED : status,
  }));
  return {
    status: request.status,
    parts,
    approvedUnits: parts.filter((part) => part.status === APPROVED).length,
  };
}

function approvedWorkingDates(request, review) {
  const portionsByDate = new Map();
  for (const { dateKey, portion, status } of review.parts) {
    if (![PENDING, OVERDUE].includes(status)) continue;
    const portions = portionsByDate.get(dateKey) || [];
    portions.push(portion);
    portionsByDate.set(dateKey, portions);
  }
  return (request.workingDateSnapshots || [])
    .filter(({ dateKey }) => portionsByDate.has(dateKey))
    .map((snapshot) => {
      const portions = portionsByDate.get(snapshot.dateKey);
      return { ...snapshot, units: portions.length, portion: portions.length === 2 ? 'FULL_DAY' : portions[0] };
    });
}

module.exports = { DEFAULT_LEAVE_TIMEZONE, approvedWorkingDates, loadLeaveReviews, localDateKey, reviewedResult };
