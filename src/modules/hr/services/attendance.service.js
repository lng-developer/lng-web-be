const mongoose = require("mongoose");
const crypto = require("crypto");
const AppError = require("../../../shared/errors/appError");
const errorCodes = require("../../../shared/constants/errorCodes");
const httpStatus = require("../../../shared/constants/httpStatus");
const authPublic = require("../../auth/public");
const auditPublic = require("../../audit/public");
const logger = require("../../../shared/utils/logger");
const {
  hrAttendanceStatuses,
  hrTimePermissions,
} = require("../constants/hr.constants");
const {
  toAttendanceDto,
  toPaginatedAttendanceDto,
} = require("../dtos/attendance.dto");
const profileRepository = require("../repositories/employeeProfile.repository");
const repository = require("../repositories/attendance.repository");
const leaveRepository = require("../repositories/leave.repository");
const overtimeRepository = require("../repositories/overtime.repository");
const scheduleRepository = require("../repositories/schedule.repository");
const { resolveAttendanceDay, workedSessions } = require("./attendanceResolution.service");
const scheduleResolver = require("./scheduleResolver.service");

const OFFICE_SHIFT = {
  startTime: "08:00",
  endTime: "17:30",
  breakMinutes: 90,
  morningEndMin: 11 * 60 + 30,
  afternoonStartMin: 13 * 60,
};
const OFFICE_MORNING_MINUTES = OFFICE_SHIFT.morningEndMin - clockMinutes(OFFICE_SHIFT.startTime);
const OFFICE_AFTERNOON_MINUTES = clockMinutes(OFFICE_SHIFT.endTime) - OFFICE_SHIFT.afternoonStartMin;
const OFFICE_WORK_MINUTES = OFFICE_MORNING_MINUTES + OFFICE_AFTERNOON_MINUTES;

function clockMinutes(value) {
  const [hour, minute] = String(value).split(":").map(Number);
  return hour * 60 + minute;
}

function isOfficeShift(shift) {
  return (
    shift?.startTime === OFFICE_SHIFT.startTime &&
    shift.endTime === OFFICE_SHIFT.endTime &&
    shift.breakMinutes === OFFICE_SHIFT.breakMinutes
  );
}

function conflict(message) {
  return new AppError(
    message,
    httpStatus.CONFLICT,
    true,
    errorCodes.CONFLICT_ERROR,
  );
}

function forbidden() {
  return new AppError(
    "Forbidden",
    httpStatus.FORBIDDEN,
    true,
    errorCodes.AUTHORIZATION_ERROR,
  );
}

function toId(value) {
  return value ? String(value._id || value.id || value) : null;
}

function attendanceAuditScope(record = {}) {
  const snapshot = record.scheduleSnapshot || {};
  if (snapshot.teamId)
    return { scopeType: "TEAM", scopeId: toId(snapshot.teamId) };
  if (snapshot.departmentId)
    return { scopeType: "DEPARTMENT", scopeId: toId(snapshot.departmentId) };
  return { scopeType: null, scopeId: null };
}

function attendanceMutationIdentity(record = {}) {
  if (record.auditOperationKey) return `operation:${record.auditOperationKey}`;
  return crypto.randomUUID();
}

async function recordAttendanceAudit({
  action,
  record,
  authContext = {},
  entityType = "HR_ATTENDANCE_DAILY",
  entityId = toId(record),
  source = "HTTP",
  outcome = "SUCCEEDED",
  metadata = {},
}) {
  try {
    await auditPublic.record(
      {
        actorType: authContext.accountId ? "ACCOUNT" : "SYSTEM",
        actorAccountId: authContext.accountId || null,
        actorSnapshot: {},
        action,
        entityType,
        entityId: String(entityId),
        ...(entityType === "HR_ATTENDANCE_DAILY"
          ? attendanceAuditScope(record)
          : {
              scopeType: null,
              scopeId: null,
            }),
        outcome,
        source,
        changes: null,
        metadata,
        deduplicationKey: `hr:${action.toLowerCase()}:${entityId}:${attendanceMutationIdentity(record)}`,
      },
      {},
    );
  } catch (error) {
    logger.warn("hr_attendance_audit_write_failed", {
      action,
      entityId: String(entityId),
      error,
    });
  }
}

function toDate(value, field = "occurredAt") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new AppError(
      `${field} is invalid`,
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
  return date;
}

function dateKeyFromInstant(instant, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(instant)
    .reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDateKey(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function zonedDateTimeToUtc(dateKey, time, timezone) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(guess))
      .reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    const correction = target - represented;
    guess += correction;
    if (correction === 0) break;
  }
  return new Date(guess);
}

function fallbackObjectId() {
  return mongoose.Types?.ObjectId
    ? new mongoose.Types.ObjectId().toString()
    : crypto.randomBytes(12).toString('hex');
}

function computeDurationMinutes(startTime, endTime, isOvernight) {
  const [sh, sm] = (startTime || OFFICE_SHIFT.startTime).split(':').map(Number);
  const [eh, em] = (endTime || OFFICE_SHIFT.endTime).split(':').map(Number);
  const startTotal = (Number.isNaN(sh) ? 8 : sh) * 60 + (Number.isNaN(sm) ? 0 : sm);
  let endTotal = (Number.isNaN(eh) ? 17 : eh) * 60 + (Number.isNaN(em) ? 30 : em);
  if (isOvernight || endTotal < startTotal) {
    endTotal += 24 * 60;
  }
  return Math.max(1, endTotal - startTotal);
}

function buildScheduleSnapshot(context = {}) {
  const workDateKey = context.workDateKey || new Date().toISOString().slice(0, 10);
  const timezone = context.workLocation?.timezone || 'Asia/Ho_Chi_Minh';
  const startTime = context.shift?.startTime || OFFICE_SHIFT.startTime;
  const endTime = context.shift?.endTime || OFFICE_SHIFT.endTime;
  const isOvernight = Boolean(context.shift?.isOvernight);

  const plannedStartAt = zonedDateTimeToUtc(
    workDateKey,
    startTime,
    timezone,
  );
  const plannedEndAt = zonedDateTimeToUtc(
    isOvernight ? addDateKey(workDateKey, 1) : workDateKey,
    endTime,
    timezone,
  );
  return {
    assignmentId: toId(context.assignment?.id || context.assignment?._id),
    departmentId: toId(context.profile?.departmentId),
    teamId: toId(context.profile?.teamId),
    timezone,
    plannedStartAt,
    plannedEndAt,
    calendarStatus: context.status || 'WORKING_DAY',
    workLocation: {
      id: toId(context.workLocation?.id || context.workLocation?._id) || fallbackObjectId(),
      code: context.workLocation?.code || null,
      name: context.workLocation?.name || null,
    },
    shift: {
      id: toId(context.shift?.id || context.shift?._id) || fallbackObjectId(),
      code: context.shift?.code || null,
      name: context.shift?.name || null,
      startTime,
      endTime,
      breakMinutes: context.shift ? (context.shift.breakMinutes ?? 0) : OFFICE_SHIFT.breakMinutes,
      graceMinutes: context.shift?.graceMinutes ?? 0,
      durationMinutes: context.shift?.durationMinutes || computeDurationMinutes(startTime, endTime, isOvernight),
      isOvernight,
    },
    calendarOverride: context.calendarOverride || null,
  };
}

async function resolveOrFallbackScheduleSnapshot(profile, workDateKey) {
  const referenceDate = new Date(`${workDateKey}T08:30:00.000Z`);
  const context = await resolveContextForInstant(toId(profile), referenceDate);
  if (
    context &&
    context.status !== 'SCHEDULE_UNRESOLVED' &&
    context.shift?.startTime &&
    context.shift?.endTime &&
    context.workLocation?.timezone
  ) {
    return buildScheduleSnapshot(context);
  }

  let defaultLocation = null;
  let defaultShift = null;

  try {
    if (typeof scheduleRepository.listWorkLocations === 'function') {
      const locs = await scheduleRepository.listWorkLocations({ status: hrEmployeeStatuses.ACTIVE, limit: 1 });
      defaultLocation = locs?.items?.[0] || null;
    }
  } catch (_e) {
    // ignore
  }

  try {
    if (typeof scheduleRepository.listShifts === 'function') {
      const s = await scheduleRepository.listShifts({ status: hrEmployeeStatuses.ACTIVE, limit: 1 });
      defaultShift = s?.items?.[0] || null;
    }
  } catch (_e) {
    // ignore
  }

  const timezone = defaultLocation?.timezone || profile?.workLocation?.timezone || 'Asia/Ho_Chi_Minh';
  const startTime = defaultShift?.startTime || OFFICE_SHIFT.startTime;
  const endTime = defaultShift?.endTime || OFFICE_SHIFT.endTime;
  const isOvernight = Boolean(defaultShift?.isOvernight);
  const durationMinutes = defaultShift?.durationMinutes || computeDurationMinutes(startTime, endTime, isOvernight);

  const plannedStartAt = zonedDateTimeToUtc(workDateKey, startTime, timezone);
  const plannedEndAt = zonedDateTimeToUtc(
    isOvernight ? addDateKey(workDateKey, 1) : workDateKey,
    endTime,
    timezone,
  );

  return {
    assignmentId: null,
    departmentId: toId(profile.departmentId),
    teamId: toId(profile.teamId),
    timezone,
    plannedStartAt,
    plannedEndAt,
    calendarStatus: 'WORKING_DAY',
    workLocation: {
      id: toId(defaultLocation?._id) || fallbackObjectId(),
      code: defaultLocation?.code || 'DEFAULT',
      name: defaultLocation?.name || 'Văn phòng mặc định',
    },
    shift: {
      id: toId(defaultShift?._id) || fallbackObjectId(),
      code: defaultShift?.code || 'DEFAULT',
      name: defaultShift?.name || 'Ca mặc định',
      startTime,
      endTime,
      breakMinutes: defaultShift ? (defaultShift.breakMinutes ?? 60) : OFFICE_SHIFT.breakMinutes,
      graceMinutes: defaultShift?.graceMinutes ?? 0,
      durationMinutes,
      isOvernight,
    },
    calendarOverride: null,
  };
}

function workedSchedule(scheduleSnapshot, leaveSegments, officeHours) {
  const leaveUnits = leaveSegments.reduce(
    (total, segment) => total + (segment.units || 0),
    0,
  );
  if (leaveUnits !== 1 || leaveSegments.length !== 1) return scheduleSnapshot;

  const start = new Date(scheduleSnapshot.plannedStartAt);
  const end = new Date(scheduleSnapshot.plannedEndAt);
  const breakMinutes = scheduleSnapshot.shift?.breakMinutes || 0;
  const workedHalfMinutes = Math.max(
    0,
    Math.floor(((end - start) / 60000 - breakMinutes) / 2),
  );
  if (leaveSegments[0].portion === "MORNING") {
    return {
      ...scheduleSnapshot,
      plannedStartAt: new Date(officeHours?.afternoonStart ?? end.getTime() - workedHalfMinutes * 60000),
      shift: { ...scheduleSnapshot.shift, breakMinutes: 0 },
    };
  }
  if (leaveSegments[0].portion === "AFTERNOON") {
    return {
      ...scheduleSnapshot,
      plannedEndAt: new Date(officeHours?.morningEnd ?? start.getTime() + workedHalfMinutes * 60000),
      shift: { ...scheduleSnapshot.shift, breakMinutes: 0 },
    };
  }
  return scheduleSnapshot;
}

function officeHoursFor(scheduleSnapshot, standardIn, standardOut) {
  return isOfficeShift(scheduleSnapshot.shift) ? {
    standardIn,
    standardOut,
    morningEnd: standardIn + OFFICE_MORNING_MINUTES * 60000,
    afternoonStart: standardOut - OFFICE_AFTERNOON_MINUTES * 60000,
  } : null;
}

function metrics({
  checkInAt,
  checkOutAt,
  scheduleSnapshot,
  leaveSegments = [],
}) {
  const standardIn = new Date(scheduleSnapshot.plannedStartAt).getTime();
  const standardOut = new Date(scheduleSnapshot.plannedEndAt).getTime();
  const officeHours = officeHoursFor(scheduleSnapshot, standardIn, standardOut);
  const effectiveSchedule = workedSchedule(scheduleSnapshot, leaveSegments, officeHours);
  const graceMinutes = effectiveSchedule.shift?.graceMinutes || 0;
  let plannedStart = new Date(effectiveSchedule.plannedStartAt).getTime();
  let plannedEnd = new Date(effectiveSchedule.plannedEndAt).getTime();
  const checkIn = checkInAt?.getTime();
  const checkOut = checkOutAt?.getTime();
  if (officeHours && !leaveSegments.length && checkInAt && checkOutAt) {
    const { morning, afternoon } = workedSessions(
      Math.floor(checkIn / 60000) * 60000,
      Math.floor(checkOut / 60000) * 60000,
      officeHours,
    );
    if (morning && !afternoon) plannedEnd = officeHours.morningEnd;
    if (afternoon && !morning) plannedStart = officeHours.afternoonStart;
  } else if (officeHours && !leaveSegments.length && checkOutAt && !checkInAt) {
    if (checkOut <= officeHours.morningEnd) plannedEnd = officeHours.morningEnd;
  } else if (officeHours && !leaveSegments.length && checkInAt && !checkOutAt) {
    if (checkIn >= officeHours.afternoonStart) plannedStart = officeHours.afternoonStart;
  }
  const lateDifference = checkInAt
    ? Math.floor((checkIn - plannedStart) / 60000)
    : 0;
  const earlyDifference = checkOutAt
    ? Math.floor((plannedEnd - checkOut) / 60000)
    : 0;
  let workedDifference = 0;
  if (checkInAt && checkOutAt) {
    const breakMs = officeHours
      ? Math.max(0, Math.min(checkOut, officeHours.afternoonStart) - Math.max(checkIn, officeHours.morningEnd))
      : (effectiveSchedule.shift?.breakMinutes || 0) * 60000;
    workedDifference = Math.floor((checkOut - checkIn - breakMs) / 60000);
  }
  return {
    lateMinutes: Math.max(0, lateDifference - graceMinutes),
    earlyLeaveMinutes: Math.max(0, earlyDifference),
    workedMinutes: Math.max(0, workedDifference),
  };
}

function timeInTimezone(instant, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(instant)
    .reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.hour}:${parts.minute}`;
}

function shiftConfig(snapshot) {
  const { shift } = snapshot;
  const officeShift = isOfficeShift(shift);
  const standardInMin = clockMinutes(shift.startTime);
  const standardOutMin = clockMinutes(shift.endTime);
  const durationMinutes = officeShift
    ? standardOutMin - standardInMin
    : shift.durationMinutes || 0;
  const totalMinutes = Math.max(0, durationMinutes - (shift.breakMinutes || 0));
  return {
    standardInMin,
    standardOutMin,
    morningEndMin: officeShift ? OFFICE_SHIFT.morningEndMin : 690,
    afternoonStartMin: officeShift ? OFFICE_SHIFT.afternoonStartMin : 780,
    fullDayWorkMinutes: officeShift ? totalMinutes : undefined,
    forcedTotalBlocks: Math.max(1, Math.round(totalMinutes / 15)),
    blockMinutes: 15,
  };
}

function leaveValuesForShift(shift) {
  return isOfficeShift(shift)
    ? {
        morningValue: OFFICE_MORNING_MINUTES / OFFICE_WORK_MINUTES,
        afternoonValue: OFFICE_AFTERNOON_MINUTES / OFFICE_WORK_MINUTES,
      }
    : { morningValue: 0.4375, afternoonValue: 0.5625 };
}

function leaveInput(segments = []) {
  if (!segments.length) return null;
  if (segments.length > 1) {
    const statuses = new Set(
      segments.map((segment) => segment.attendanceStatus),
    );
    const paidUnits = segments.reduce(
      (total, segment) =>
        total +
        (segment.attendanceStatus === hrAttendanceStatuses.PAID_LEAVE
          ? segment.units
          : 0),
      0,
    );
    return {
      status: "APPROVED",
      attendanceStatus:
        statuses.size === 1
          ? segments[0].attendanceStatus
          : hrAttendanceStatuses.MIXED_LEAVE,
      leaveScope: "FULL_DAY",
      workDayValue: paidUnits / 2,
    };
  }
  const segment = segments[0];
  return {
    status: "APPROVED",
    requestId: toId(segment.requestId),
    attendanceStatus: segment.attendanceStatus,
    leaveScope: segment.portion,
  };
}

function attendanceResolution({
  existingAttendance,
  checkInAt,
  checkOutAt,
  scheduleSnapshot,
  leaveSegments = [],
  workedMinutes = checkInAt && checkOutAt
    ? metrics({ checkInAt, checkOutAt, scheduleSnapshot, leaveSegments }).workedMinutes
    : 0,
  manualStatus,
  manualWorkDayValue,
}) {
  const automatic = resolveAttendanceDay({
    holiday:
      scheduleSnapshot.calendarStatus === "HOLIDAY"
        ? {
            holidayType: "PUBLIC_HOLIDAY",
            isApplicable: true,
            isWorkDay: false,
          }
        : null,
    isSunday:
      new Date(
        `${scheduleSnapshot.workDateKey || "1970-01-01"}T00:00:00.000Z`,
      ).getUTCDay() === 0,
    isRotationOff: scheduleSnapshot.calendarStatus === "REST_DAY",
    leave: leaveInput(leaveSegments),
    leaveValues: leaveValuesForShift(scheduleSnapshot.shift),
    shiftConfig: shiftConfig(scheduleSnapshot),
    swipe: {
      checkIn: checkInAt
        ? timeInTimezone(checkInAt, scheduleSnapshot.timezone)
        : null,
      checkOut: checkOutAt
        ? timeInTimezone(checkOutAt, scheduleSnapshot.timezone)
        : null,
      workedMinutes,
    },
  });
  if (
    !existingAttendance?.isManualEdited &&
    manualStatus === undefined &&
    manualWorkDayValue === undefined
  )
    return automatic;
  const fixedValues = {
    HOLIDAY: 1,
    PAID_LEAVE: 1,
    ABSENT: 0,
    ERROR: 0,
    REST_DAY: 0,
    UNPAID_LEAVE: 0,
  };
  return resolveAttendanceDay({
    existingAttendance: {
      isManualEdited: true,
      status: manualStatus || existingAttendance?.status,
      workDayValue:
        manualWorkDayValue ??
        fixedValues[manualStatus] ??
        existingAttendance?.workDayValue ??
        automatic.workDayValue,
      leaveRequestId: automatic.leaveRequestId,
    },
  });
}

function resolutionPatch(resolution) {
  return {
    status: resolution.status,
    workDayValue: resolution.workDayValue,
    calculationReason: resolution.calculationReason,
  };
}

const MIN_PUNCH_PAIR_GAP_MS = 30 * 60 * 1000;

function classifySinglePunchInstant(instant, snapshot) {
  const localMinutes = clockMinutes(timeInTimezone(instant, snapshot.timezone));
  if (localMinutes === null) return "checkIn";
  const cfg = shiftConfig(snapshot);
  const anchors = [
    { type: "checkIn", min: cfg.standardInMin },
    ...(cfg.morningEndMin > cfg.standardInMin && cfg.morningEndMin < cfg.standardOutMin
      ? [{ type: "checkOut", min: cfg.morningEndMin }]
      : []),
    ...(cfg.afternoonStartMin > cfg.standardInMin && cfg.afternoonStartMin < cfg.standardOutMin
      ? [{ type: "checkIn", min: cfg.afternoonStartMin }]
      : []),
    { type: "checkOut", min: cfg.standardOutMin },
  ].filter((anchor) => Number.isFinite(anchor.min));

  if (!anchors.length) return "checkIn";

  let nearest = anchors[0];
  let minDistance = Math.abs(localMinutes - anchors[0].min);
  for (let index = 1; index < anchors.length; index += 1) {
    const distance = Math.abs(localMinutes - anchors[index].min);
    if (distance < minDistance) {
      minDistance = distance;
      nearest = anchors[index];
    }
  }
  return nearest.type;
}

function resolveImportedPunchTimes(existing, punches = [], snapshot) {
  const instants = [...new Set([
    ...(existing?.checkInAt ? [new Date(existing.checkInAt).getTime()] : []),
    ...(existing?.checkOutAt ? [new Date(existing.checkOutAt).getTime()] : []),
    ...punches.map((punch) => punch.occurredAt.getTime()),
  ])].sort((left, right) => left - right).map((value) => new Date(value));

  if (!instants.length) return { checkInAt: null, checkOutAt: null };

  const earliest = instants[0];
  const latest = instants[instants.length - 1];

  if (latest.getTime() - earliest.getTime() >= MIN_PUNCH_PAIR_GAP_MS) {
    return { checkInAt: earliest, checkOutAt: latest };
  }

  if (existing?.checkInAt && !existing?.checkOutAt) {
    return { checkInAt: earliest, checkOutAt: null };
  }
  if (existing?.checkOutAt && !existing?.checkInAt) {
    return { checkInAt: null, checkOutAt: latest };
  }

  const punchType = classifySinglePunchInstant(earliest, snapshot);
  return punchType === "checkOut"
    ? { checkInAt: null, checkOutAt: latest }
    : { checkInAt: earliest, checkOutAt: null };
}

function validateAttendanceImport({ sourceBatchId, punches }) {
  if (!String(sourceBatchId || "").trim()) {
    throw new AppError(
      "sourceBatchId is required",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
  if (!Array.isArray(punches) || !punches.length) {
    throw new AppError(
      "punches must be a non-empty array",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
}

async function importAttendancePunches(payload, dependencies = {}) {
  validateAttendanceImport(payload || {});
  const employeeProfiles = dependencies.profileRepository || profileRepository;
  const attendanceRecords = dependencies.attendanceRepository || repository;
  const effectiveScheduleResolver =
    dependencies.scheduleResolver || scheduleResolver;
  const batches =
    dependencies.batchRepository ||
    require("../repositories/attendanceImportBatch.repository");
  const sourceBatchId = String(payload.sourceBatchId).trim();
  const claim = await batches.claim(sourceBatchId, payload.punches.length);
  if (!claim.acquired) {
    if (claim.batch?.status === "COMPLETED") {
      return {
        inserted: 0,
        updated: 0,
        unchanged: payload.punches.length,
        failed: 0,
      };
    }
    throw conflict("Attendance import batch is already processing");
  }

  const groups = new Map();
  const profilesByCode = new Map();
  const contextsByWorkDate = new Map();
  let failed = 0;
  const failures = [];
  for (const [index, punch] of payload.punches.entries()) {
    if (claim.token && index % 20 === 0 && !(await batches.renew(sourceBatchId, claim.token))) {
      throw conflict("Attendance import lease expired");
    }
    try {
      const occurredAt = toDate(punch?.occurredAt);
      const employeeCode = String(punch?.employeeCode || "")
        .trim()
        .toUpperCase();
      if (!employeeCode || !String(punch?.sourceId || "").trim())
        throw new Error("Invalid punch");
      if (!profilesByCode.has(employeeCode)) {
        profilesByCode.set(
          employeeCode,
          await employeeProfiles.findByEmployeeCode(employeeCode),
        );
      }
      const profile = profilesByCode.get(employeeCode);
      if (!profile) throw new Error("Employee profile not found");
      const context = await resolveContextForInstant(
        toId(profile),
        occurredAt,
        {
          resolver: effectiveScheduleResolver,
          contextCache: contextsByWorkDate,
        },
      );
      if (context.status === "SCHEDULE_UNRESOLVED")
        throw new Error("Schedule unresolved");
      const key = `${toId(profile)}:${context.workDateKey}`;
      const group = groups.get(key) || {
        profile,
        workDateKey: context.workDateKey,
        context,
        punches: [],
      };
      group.punches.push({ ...punch, occurredAt });
      groups.set(key, group);
    } catch (error) {
      failed += 1;
      if (payload.includeFailureDetails) failures.push({
        employeeCode: String(punch?.employeeCode || "").trim().toUpperCase(),
        reason: error.message === "Employee profile not found" ? "PROFILE_NOT_FOUND"
          : error.message === "Schedule unresolved" ? "SCHEDULE_UNRESOLVED" : "IMPORT_FAILED",
      });
    }
  }

  const result = { inserted: 0, updated: 0, unchanged: 0, failed };
  for (const group of groups.values()) {
    if (claim.token && !(await batches.renew(sourceBatchId, claim.token))) {
      throw conflict("Attendance import lease expired");
    }
    try {
      const profileId = toId(group.profile);
      const existing = await attendanceRecords.findByProfileAndWorkDate(
        profileId,
        group.workDateKey,
      );
      if (
        existing?.sourceBatchIds?.includes(sourceBatchId) ||
        existing?.isManualEdited
      ) {
        result.unchanged += group.punches.length;
        continue;
      }
      const context = group.context;
      if (
        !context.workLocation?.timezone ||
        !context.shift?.startTime ||
        !context.shift?.endTime
      ) {
        throw conflict(
          `Effective work schedule is unavailable for ${group.workDateKey}`,
        );
      }
      const snapshot =
        existing?.scheduleSnapshot || buildScheduleSnapshot(context);
      const { checkInAt, checkOutAt } = resolveImportedPunchTimes(
        existing,
        group.punches,
        snapshot,
      );
      const computed = metrics({
        checkInAt,
        checkOutAt,
        scheduleSnapshot: snapshot,
        leaveSegments: existing?.leaveSegments,
      });
      const resolution = resolveAttendanceDay({
        existingAttendance: existing?.isManualEdited ? existing : null,
        holiday: context.holiday
          ? {
              ...context.holiday,
              isApplicable: true,
              isPaid:
                context.holiday.holidayType === "PUBLIC_HOLIDAY" &&
                !context.holiday.isWorkDay,
            }
          : null,
        isSunday:
          new Date(`${group.workDateKey}T00:00:00.000Z`).getUTCDay() === 0,
        isRotationOff: Boolean(context.isRotationOff),
        leave: leaveInput(existing?.leaveSegments),
        leaveValues: leaveValuesForShift(snapshot.shift),
        shiftConfig: shiftConfig(snapshot),
        swipe: {
          checkIn: checkInAt ? timeInTimezone(checkInAt, snapshot.timezone) : null,
          checkOut: checkOutAt
            ? timeInTimezone(checkOutAt, snapshot.timezone)
            : null,
          workedMinutes: computed.workedMinutes,
        },
      });
      const patch = {
        profileId,
        workDateKey: group.workDateKey,
        status: resolution.status,
        workDayValue: resolution.workDayValue,
        calculationReason: resolution.calculationReason,
        checkInAt,
        checkOutAt,
        source: "SQL_ATTENDANCE",
        scheduleSnapshot: snapshot,
        leaveSegments: existing?.leaveSegments || [],
        manualAdjustments: existing?.manualAdjustments || [],
        sourceBatchIds: [
          ...new Set([...(existing?.sourceBatchIds || []), sourceBatchId]),
        ],
        ...computed,
      };
      if (existing) {
        const updated = await attendanceRecords.updateImportIfUnchanged(toId(existing), existing.updatedAt, patch);
        if (!updated) throw conflict("Attendance changed during import");
        result.updated += group.punches.length;
      } else {
        await attendanceRecords.createDaily(patch);
        result.inserted += group.punches.length;
      }
    } catch (_error) {
      result.failed += group.punches.length;
      if (payload.includeFailureDetails) failures.push({ employeeCode: String(group.profile.employeeCode || "").toUpperCase(), reason: "IMPORT_FAILED" });
    }
  }
  if (payload.includeFailureDetails && failures.length) {
    result.failures = [...new Map(failures.map((failure) => [`${failure.employeeCode}:${failure.reason}`, failure])).values()];
  }

  const finished = result.failed
    ? await batches.fail(sourceBatchId, result, claim.token)
    : await batches.complete(sourceBatchId, result, claim.token);
  if (claim.token && !finished) throw conflict("Attendance import lease expired");
  await recordAttendanceAudit({
    action: "HR_ATTENDANCE_IMPORTED",
    record: {
      auditOperationKey: `${result.failed ? "FAILED" : "COMPLETED"}:${result.inserted}:${result.updated}:${result.unchanged}:${result.failed}`,
    },
    entityType: "HR_ATTENDANCE_IMPORT_BATCH",
    entityId: sourceBatchId,
    source: "IMPORT",
    outcome: result.failed ? "FAILED" : "SUCCEEDED",
    metadata: result,
  });
  return result;
}

async function getRequiredSelfProfile(authContext = {}) {
  if (!authContext.accountId) throw forbidden();
  const profile = await profileRepository.findByAccountId(
    authContext.accountId,
  );
  if (!profile || profile.isDeleted) {
    throw new AppError(
      "Employee profile not found",
      httpStatus.NOT_FOUND,
      true,
      errorCodes.RESOURCE_NOT_FOUND,
    );
  }
  return profile;
}

async function resolveContextForInstant(
  profileId,
  occurredAt,
  { resolver = scheduleResolver, contextCache = null } = {},
) {
  const utcDateKey = occurredAt.toISOString().slice(0, 10);
  const dateKeys = [-1, 0, 1].map((offset) => addDateKey(utcDateKey, offset));
  const contexts = await Promise.all(
    dateKeys.map((workDateKey) => {
      const key = `${profileId}:${workDateKey}`;
      if (!contextCache)
        return resolver.resolveWorkContext({ profileId, workDateKey });
      if (!contextCache.has(key)) {
        contextCache.set(
          key,
          resolver.resolveWorkContext({ profileId, workDateKey }),
        );
      }
      return contextCache.get(key);
    }),
  );

  const candidates = contexts.filter(
    (context) => context?.workLocation?.timezone && context?.shift,
  );
  const precedingOvernight = candidates.find((context) => {
    const localDateKey = dateKeyFromInstant(
      occurredAt,
      context.workLocation.timezone,
    );
    if (
      !context.shift.isOvernight ||
      localDateKey !== addDateKey(context.workDateKey, 1)
    )
      return false;
    const snapshot = buildScheduleSnapshot(context);
    return (
      occurredAt >= snapshot.plannedStartAt &&
      occurredAt <= snapshot.plannedEndAt
    );
  });
  if (precedingOvernight) return precedingOvernight;

  return (
    candidates.find(
      (context) =>
        dateKeyFromInstant(occurredAt, context.workLocation.timezone) ===
        context.workDateKey,
    ) || { status: "SCHEDULE_UNRESOLVED" }
  );
}

function canCheckInToRecord(record) {
  if (!record) return true;
  const leaveUnits = (record.leaveSegments || []).reduce(
    (total, segment) => total + segment.units,
    0,
  );
  return leaveUnits === 1 && !record.checkInAt && !record.checkOutAt;
}

function isDuplicateKey(error) {
  return error?.code === 11000;
}

async function checkIn(authContext, { occurredAt }) {
  const instant = toDate(occurredAt);
  const profile = await getRequiredSelfProfile(authContext);
  const profileId = toId(profile);
  if (await findEligibleOpenRecord(profileId, instant)) {
    throw conflict("An attendance record is already open");
  }
  const context = await resolveContextForInstant(profileId, instant);
  if (context.status === "SCHEDULE_UNRESOLVED")
    throw conflict("Effective work schedule is unavailable");
  if (!context.isWorkingDay || context.status !== "WORKING_DAY")
    throw conflict("Check-in is not allowed on this work date");

  const existing = await repository.findByProfileAndWorkDate(
    profileId,
    context.workDateKey,
  );
  if (existing) {
    const leaveUnits = (existing.leaveSegments || []).reduce(
      (total, segment) => total + segment.units,
      0,
    );
    if (canCheckInToRecord(existing)) {
      const scheduleSnapshot = existing.scheduleSnapshot;
      const resolved = attendanceResolution({
        existingAttendance: existing,
        checkInAt: instant,
        checkOutAt: null,
        scheduleSnapshot: {
          ...scheduleSnapshot,
          workDateKey: context.workDateKey,
        },
        leaveSegments: existing.leaveSegments,
      });
      const updated = await repository.updateLeaveProjection(
        toId(existing),
        {
          ...resolutionPatch(resolved),
          checkInAt: instant,
          checkOutAt: null,
          source: "SELF_SERVICE",
          ...metrics({
            checkInAt: instant,
            checkOutAt: null,
            scheduleSnapshot,
            leaveSegments: existing.leaveSegments,
          }),
        },
        { requireAvailableHalfDay: true },
      );
      if (!updated)
        throw conflict("Attendance or approved leave changed before check-in");
      await recordAttendanceAudit({
        action: "HR_ATTENDANCE_CHECKED_IN",
        record: updated,
        authContext,
        metadata: {
          profileId,
          workDateKey: updated.workDateKey,
        },
      });
      return toAttendanceDto(updated);
    }
    throw conflict(
      leaveUnits >= 2 ||
        [
          hrAttendanceStatuses.PAID_LEAVE,
          hrAttendanceStatuses.UNPAID_LEAVE,
        ].includes(existing.status)
        ? "Approved leave already exists for this work date"
        : "Attendance already exists for this work date",
    );
  }

  const scheduleSnapshot = buildScheduleSnapshot(context);
  const resolved = attendanceResolution({
    checkInAt: instant,
    checkOutAt: null,
    scheduleSnapshot: { ...scheduleSnapshot, workDateKey: context.workDateKey },
  });
  const payload = {
    profileId,
    workDateKey: context.workDateKey,
    ...resolutionPatch(resolved),
    checkInAt: instant,
    checkOutAt: null,
    source: "SELF_SERVICE",
    isManualEdited: false,
    scheduleSnapshot,
    ...metrics({ checkInAt: instant, checkOutAt: null, scheduleSnapshot }),
  };
  try {
    const created = await repository.createDaily(payload);
    await recordAttendanceAudit({
      action: "HR_ATTENDANCE_CHECKED_IN",
      record: created,
      authContext,
      metadata: { profileId, workDateKey: created.workDateKey },
    });
    return toAttendanceDto(created);
  } catch (error) {
    if (isDuplicateKey(error))
      throw conflict("Attendance already exists for this work date");
    throw error;
  }
}

function isEligibleCheckoutDate(record, occurredAt) {
  const timezone = record.scheduleSnapshot?.timezone;
  if (
    !timezone ||
    !record.workDateKey ||
    !record.checkInAt ||
    occurredAt < new Date(record.checkInAt)
  )
    return false;
  const localDateKey = dateKeyFromInstant(occurredAt, timezone);
  if (localDateKey === record.workDateKey) return true;
  return (
    Boolean(record.scheduleSnapshot.shift?.isOvernight) &&
    localDateKey === addDateKey(record.workDateKey, 1)
  );
}

function checkoutDateRange(instant) {
  const utcDateKey = instant.toISOString().slice(0, 10);
  // Local dates can differ from UTC by a day, and an overnight shift can start a day earlier.
  return [addDateKey(utcDateKey, -2), addDateKey(utcDateKey, 1)];
}

async function findEligibleOpenRecord(profileId, instant) {
  const records = await repository.listOpenByProfileAndDateRange(
    profileId,
    ...checkoutDateRange(instant),
  );
  return records.find((record) => isEligibleCheckoutDate(record, instant));
}

async function findRevisableCheckout(profileId, instant, now) {
  const records = await repository.listByProfileIdsAndDateRange(
    [profileId],
    ...checkoutDateRange(now),
  );
  return records.findLast((record) =>
    record.checkOutAt &&
    !record.isManualEdited &&
    instant > new Date(record.checkOutAt) &&
    isEligibleCheckoutDate(record, instant) &&
    isEligibleCheckoutDate(record, now),
  );
}

async function selfAttendanceState(profile, instant = new Date()) {
  const profileId = toId(profile);
  const open = await findEligibleOpenRecord(profileId, instant);
  if (open) {
    return { capabilities: { checkIn: false, checkOut: true }, record: open };
  }

  const [context, revisableCheckout] = await Promise.all([
    resolveContextForInstant(profileId, instant),
    findRevisableCheckout(profileId, instant, instant),
  ]);
  const checkOut = Boolean(revisableCheckout);
  if (!context.isWorkingDay || context.status !== "WORKING_DAY") {
    return { capabilities: { checkIn: false, checkOut }, record: revisableCheckout };
  }

  const current = await repository.findByProfileAndWorkDate(
    profileId,
    context.workDateKey,
  );
  return {
    capabilities: { checkIn: canCheckInToRecord(current), checkOut },
    record: revisableCheckout ?? current,
  };
}

async function checkOut(authContext, { occurredAt }) {
  const instant = toDate(occurredAt);
  const profile = await getRequiredSelfProfile(authContext);
  const profileId = toId(profile);
  const open = await findEligibleOpenRecord(profileId, instant);
  const now = new Date();
  const checkOutAt = !open && instant > now ? now : instant;
  const current = open || await findRevisableCheckout(profileId, checkOutAt, now);
  if (!current) {
    throw conflict("No eligible open attendance record");
  }

  const computed = metrics({
    checkInAt: new Date(current.checkInAt),
    checkOutAt,
    scheduleSnapshot: current.scheduleSnapshot,
    leaveSegments: current.leaveSegments,
  });
  const resolved = attendanceResolution({
    existingAttendance: current,
    checkInAt: new Date(current.checkInAt),
    checkOutAt,
    scheduleSnapshot: {
      ...current.scheduleSnapshot,
      workDateKey: current.workDateKey,
    },
    leaveSegments: current.leaveSegments,
    workedMinutes: computed.workedMinutes,
  });
  const patch = {
    checkOutAt,
    ...resolutionPatch(resolved),
    ...computed,
  };
  const closed = open
    ? await repository.closeOpenById(toId(current), patch)
    : await repository.reviseCheckoutById(toId(current), current, patch);
  if (!closed) {
    throw conflict(open ? "Attendance has already been checked out" : "Attendance changed before check-out");
  }
  await recordAttendanceAudit({
    action: "HR_ATTENDANCE_CHECKED_OUT",
    record: closed,
    authContext,
    metadata: { profileId, workDateKey: closed.workDateKey },
  });
  return toAttendanceDto(closed);
}

function hasGlobalPermission(authContext, permissions) {
  return permissions.some((permission) =>
    (authContext.permissions || []).includes(permission),
  );
}

function buildScopeFilters(authContext, permissions) {
  return (authContext.scopes || []).flatMap((scope) => {
    if (
      !permissions.some((permission) =>
        (scope.permissions || []).includes(permission),
      )
    )
      return [];
    if (scope.scopeType === "team" && scope.scopeId)
      return [{ "scheduleSnapshot.teamId": String(scope.scopeId) }];
    if (scope.scopeType === "department" && scope.scopeId)
      return [{ "scheduleSnapshot.departmentId": String(scope.scopeId) }];
    return [];
  });
}

function buildProfileScopeFilters(authContext, permissions) {
  return (authContext.scopes || []).flatMap((scope) => {
    if (
      !permissions.some((permission) =>
        (scope.permissions || []).includes(permission),
      )
    )
      return [];
    if (scope.scopeType === "team" && scope.scopeId)
      return [{ teamId: String(scope.scopeId) }];
    if (scope.scopeType === "department" && scope.scopeId)
      return [{ departmentId: String(scope.scopeId) }];
    return [];
  });
}

function monthDateKeys(year, month) {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from(
    { length: days },
    (_value, index) =>
      `${year}-${String(month).padStart(2, "0")}-${String(index + 1).padStart(2, "0")}`,
  );
}

function isoWeekday(dateKey) {
  const weekday = new Date(`${dateKey}T00:00:00.000Z`).getUTCDay();
  return weekday || 7;
}

function plannedCells(assignments, shifts, days) {
  const shiftsById = new Map(shifts.map((shift) => [toId(shift), shift]));
  const assignmentsByProfile = assignments.reduce((result, assignment) => {
    const profileId = toId(assignment.profileId);
    result.set(profileId, [...(result.get(profileId) || []), assignment]);
    return result;
  }, new Map());
  const cells = new Map();
  assignmentsByProfile.forEach((profileAssignments, profileId) => {
    days.forEach((dateKey) => {
      const assignment = profileAssignments.find(
        (item) =>
          item.effectiveFrom <= dateKey &&
          (!item.effectiveTo || item.effectiveTo >= dateKey),
      );
      const shift = assignment && shiftsById.get(toId(assignment.shiftId));
      if (!shift) return;
      const key = `${profileId}:${dateKey}`;
      if (!(shift.workdays || []).includes(isoWeekday(dateKey))) {
        cells.set(key, { emptyReason: "REST_DAY" });
        return;
      }
      cells.set(key, {
        emptyReason: "NO_RECORD",
        plannedShift: {
          id: toId(shift),
          code: shift.code || null,
          name: shift.name || null,
          startTime: shift.startTime || null,
          endTime: shift.endTime || null,
        },
      });
    });
  });
  return cells;
}

function publicProfile(profile) {
  return {
    id: toId(profile),
    employeeCode: profile.employeeCode || null,
    fullName: profile.fullName || null,
    teamId: toId(profile.teamId),
    departmentId: toId(profile.departmentId),
  };
}

function toEmployeeSummary(profile) {
  if (!profile) return null;
  return {
    id: toId(profile),
    employeeCode: profile.employeeCode || null,
    fullName: profile.fullName || null,
    avatarUrl: profile.avatarAssetId
      ? `/api/hr/employee-profiles/${toId(profile)}/avatar`
      : profile.avatarUrl || null,
  };
}

async function toAttendancePage(result, authContext, actorProfile = null) {
  const profiles =
    (await profileRepository.listByIds?.(
      (result.items || []).map((record) => record.profileId),
    )) || [];
  const profilesById = new Map(
    profiles.map((profile) => [toId(profile), profile]),
  );
  const page = toPaginatedAttendanceDto(result, (record) => ({
    employee: toEmployeeSummary(profilesById.get(toId(record.profileId))),
    capabilities: {
      view: true,
      adjust: Boolean(
        authContext.accountId &&
        canManageRecord(authContext, actorProfile, record),
      ),
    },
  }));
  return result.summary ? { ...page, summary: result.summary } : page;
}

async function listAttendance(query = {}, authContext = {}) {
  if (query.own) {
    const profile = await getRequiredSelfProfile(authContext);
    const { own: _own, ...safeQuery } = query;
    const [page, state] = await Promise.all([
      repository
        .list({ ...safeQuery, profileId: toId(profile) })
        .then((result) => toAttendancePage(result, authContext, profile)),
      selfAttendanceState(profile),
    ]);
    return {
      ...page,
      capabilities: state.capabilities,
      currentAttendance: toAttendanceDto(state.record),
    };
  }

  const permissions = [
    hrTimePermissions.ATTENDANCE_READ,
    hrTimePermissions.ATTENDANCE_MANAGE,
  ];
  const actorProfile = authContext.accountId
    ? await profileRepository.findByAccountId(authContext.accountId)
    : null;
  if (hasGlobalPermission(authContext, permissions)) {
    return toAttendancePage(
      await repository.list(query),
      authContext,
      actorProfile,
    );
  }
  const scopeFilters = buildScopeFilters(authContext, permissions);
  if (!scopeFilters.length) throw forbidden();
  return toAttendancePage(
    await repository.list({ ...query, scopeFilters }),
    authContext,
    actorProfile,
  );
}

async function getMyAttendanceSummary(period, authContext = {}) {
  const profile = await getRequiredSelfProfile(authContext);
  const { getAttendanceSummary } = require("./attendanceSummary.service");
  return getAttendanceSummary(profile, period);
}

async function listMonthMatrix(query = {}, authContext = {}) {
  const permissions = [
    hrTimePermissions.ATTENDANCE_READ,
    hrTimePermissions.ATTENDANCE_MANAGE,
  ];
  const scopeFilters = hasGlobalPermission(authContext, permissions)
    ? []
    : buildProfileScopeFilters(authContext, permissions);
  if (!hasGlobalPermission(authContext, permissions) && !scopeFilters.length)
    throw forbidden();

  const profileQuery = {
    teamId: query.teamId,
    departmentId: query.departmentId,
    q: query.q,
    scopeFilters,
  };
  const days = monthDateKeys(query.year, query.month);
  const candidateProfileIds = (
    await profileRepository.listIds(profileQuery)
  ).map(toId);
  let matchingProfileIds = candidateProfileIds;

  if (query.exceptionsOnly || query.lateOnly) {
    const exceptionProfileIds = new Set(
      (
        await repository.listMatchingProfileIdsByDateRange(
          candidateProfileIds,
          days[0],
          days.at(-1),
          { exceptionsOnly: query.exceptionsOnly, lateOnly: query.lateOnly },
        )
      ).map(toId),
    );
    matchingProfileIds = matchingProfileIds.filter((profileId) =>
      exceptionProfileIds.has(profileId),
    );
  }

  if (query.shiftId) {
    const assignments =
      await scheduleRepository.listAssignmentsEffectiveForProfiles(
        matchingProfileIds,
        days[0],
        days.at(-1),
        { shiftId: query.shiftId },
      );
    const shiftProfileIds = new Set(
      assignments.map((assignment) => toId(assignment.profileId)),
    );
    matchingProfileIds = matchingProfileIds.filter((profileId) =>
      shiftProfileIds.has(profileId),
    );
  }

  const profiles = await profileRepository.list({
    ...profileQuery,
    profileIds: matchingProfileIds,
    page: query.page,
    limit: query.limit,
  });
  const profileIds = profiles.items.map(toId);
  const [records, assignments, summary, approvedOvertimeCount] =
    await Promise.all([
      repository.listByProfileIdsAndDateRange(
        profileIds,
        days[0],
        days.at(-1),
        query,
      ),
      scheduleRepository.listAssignmentsEffectiveForProfiles(
        profileIds,
        days[0],
        days.at(-1),
        { shiftId: query.shiftId },
      ),
      repository.summarizeByProfileIdsAndDateRange(
        matchingProfileIds,
        days[0],
        days.at(-1),
        query,
      ),
      overtimeRepository.countApprovedByProfileIdsAndDateRange(
        matchingProfileIds,
        days[0],
        days.at(-1),
      ),
    ]);
  const shifts = await scheduleRepository.findShiftsByIds(
    assignments.map((assignment) => assignment.shiftId),
  );
  const plannedByProfileAndDate = plannedCells(assignments, shifts, days);
  const recordsByProfileAndDate = new Map(
    records.map((record) => [
      `${toId(record.profileId)}:${record.workDateKey}`,
      record,
    ]),
  );
  const actorProfile = authContext.accountId
    ? await profileRepository.findByAccountId(authContext.accountId)
    : null;
  const items = profiles.items.map((profile) => ({
    profile: { ...publicProfile(profile), status: profile.status ?? null },
    cells: days.map((dateKey) => {
      const record = recordsByProfileAndDate.get(`${toId(profile)}:${dateKey}`);
      if (!record) {
        const planned = plannedByProfileAndDate.get(
          `${toId(profile)}:${dateKey}`,
        );
        return {
          dateKey,
          ...(planned || { emptyReason: "UNASSIGNED" }),
          capabilities: { adjust: false },
        };
      }
      const dto = toAttendanceDto(record, {
        employee: publicProfile(profile),
        capabilities: {
          adjust: canManageRecord(authContext, actorProfile, record),
        },
      });
      return { ...dto, dateKey, emptyReason: null };
    }),
    capabilities: { view: true },
  }));
  return {
    month: {
      year: query.year,
      month: query.month,
      timezone: records[0]?.scheduleSnapshot?.timezone || null,
    },
    days: days.map((dateKey) => ({ dateKey })),
    items,
    summary: { ...summary, approvedOvertimeCount },
    pagination: profiles.pagination,
    capabilities: { viewTeamMatrix: true },
  };
}

function attendanceValues(record) {
  return {
    status: record.status,
    workDayValue: record.workDayValue ?? 0,
    checkInAt: record.checkInAt || null,
    checkOutAt: record.checkOutAt || null,
    lateMinutes: record.lateMinutes ?? 0,
    earlyLeaveMinutes: record.earlyLeaveMinutes ?? 0,
    workedMinutes: record.workedMinutes ?? 0,
  };
}

function canManageRecord(authContext, actorProfile, record) {
  const permission = hrTimePermissions.ATTENDANCE_MANAGE;
  if (
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "team",
      scopeId: record.scheduleSnapshot?.teamId || null,
    })
  )
    return true;
  if (
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "department",
      scopeId: record.scheduleSnapshot?.departmentId || null,
    })
  )
    return true;
  return (
    toId(actorProfile) === toId(record.profileId) &&
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "own",
      scopeId: authContext.accountId,
    })
  );
}

function canManageProfile(authContext, actorProfile, profile) {
  const permission = hrTimePermissions.ATTENDANCE_MANAGE;
  if ((authContext.permissions || []).includes(permission)) return true;
  if (
    profile?.teamId &&
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "team",
      scopeId: profile.teamId,
    })
  )
    return true;
  if (
    profile?.departmentId &&
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "department",
      scopeId: profile.departmentId,
    })
  )
    return true;
  return (
    toId(actorProfile) === toId(profile) &&
    authPublic.canAccessScope(authContext, permission, {
      scopeType: "own",
      scopeId: authContext.accountId,
    })
  );
}

async function adjustAttendance(attendanceId, payload, authContext = {}) {
  const current = await repository.findById(attendanceId);
  if (!current) {
    throw new AppError(
      "Attendance not found",
      httpStatus.NOT_FOUND,
      true,
      errorCodes.RESOURCE_NOT_FOUND,
    );
  }
  if (!authContext.accountId) throw forbidden();
  const actorProfile = await profileRepository.findByAccountId(
    authContext.accountId,
  );
  if (!canManageRecord(authContext, actorProfile, current)) throw forbidden();
  const authModel = actorProfile
    ? null
    : await authPublic.getCurrentAccount(authContext.accountId);
  const actorName = actorProfile?.fullName || authModel?.account?.email || null;
  const reason = String(payload.reason || "").trim();
  if (!reason) {
    throw new AppError(
      "Adjustment reason is required",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }

  const checkInAt = Object.hasOwn(payload, "checkInAt")
    ? payload.checkInAt === null
      ? null
      : toDate(payload.checkInAt, "checkInAt")
    : current.checkInAt
      ? new Date(current.checkInAt)
      : null;
  const checkOutAt = Object.hasOwn(payload, "checkOutAt")
    ? payload.checkOutAt === null
      ? null
      : toDate(payload.checkOutAt, "checkOutAt")
    : current.checkOutAt
      ? new Date(current.checkOutAt)
      : null;

  if (!checkInAt && checkOutAt) {
    throw new AppError(
      "checkInAt is required when checkOutAt is provided",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
  if (checkInAt && checkOutAt && checkOutAt < checkInAt) {
    throw new AppError(
      "checkOutAt must not be before checkInAt",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }

  const before = attendanceValues(current);
  const after = {
    checkInAt,
    checkOutAt,
    ...metrics({
      checkInAt,
      checkOutAt,
      scheduleSnapshot: current.scheduleSnapshot,
      leaveSegments: current.leaveSegments,
    }),
  };
  const resolved = attendanceResolution({
    existingAttendance:
      payload.status === undefined && payload.workDayValue === undefined
        ? null
        : { ...current, isManualEdited: true },
    checkInAt,
    checkOutAt,
    scheduleSnapshot: {
      ...current.scheduleSnapshot,
      workDateKey: current.workDateKey,
    },
    leaveSegments: current.leaveSegments,
    workedMinutes: after.workedMinutes,
    manualStatus: payload.status,
    manualWorkDayValue: payload.workDayValue,
  });
  Object.assign(after, resolutionPatch(resolved));
  const previousManualLeaveUnits = current.manualAnnualLeaveUnits || 0;
  const shouldDeductAnnualLeave = Object.hasOwn(payload, "deductAnnualLeave")
    ? Boolean(payload.deductAnnualLeave)
    : previousManualLeaveUnits > 0;
  const nextManualLeaveUnits = computeManualAnnualLeaveUnits({
    status: after.status,
    workDayValue: after.workDayValue,
    deductAnnualLeave: shouldDeductAnnualLeave,
    leaveSegments: current.leaveSegments,
  });
  const adjustment = {
    actorId: authContext.accountId,
    actorName,
    reason,
    adjustedAt: new Date(),
    before,
    after,
  };
  const patch = {
    ...after,
    manualAnnualLeaveUnits: nextManualLeaveUnits,
    source: current.source === "SQL_ATTENDANCE" ? current.source : "MANAGED",
    isManualEdited: true,
  };
  const saveAdjustment = async (session = null) => {
    const updatedRecord = session
      ? await repository.appendAdjustment(
          attendanceId,
          current.updatedAt,
          patch,
          adjustment,
          { session },
        )
      : await repository.appendAdjustment(
          attendanceId,
          current.updatedAt,
          patch,
          adjustment,
        );
    if (!updatedRecord)
      throw conflict("Attendance changed before this adjustment was saved");
    await syncManualAnnualLeaveBalance({
      profileId: toId(current.profileId),
      workDateKey: current.workDateKey,
      previousUnits: previousManualLeaveUnits,
      nextUnits: nextManualLeaveUnits,
      actorId: authContext.accountId,
      actorName,
      reason,
      session,
    });
    return updatedRecord;
  };
  const updated =
    nextManualLeaveUnits !== previousManualLeaveUnits
      ? await runInTransaction(null, saveAdjustment)
      : await saveAdjustment();
  await recordAttendanceAudit({
    action: "HR_ATTENDANCE_CORRECTED",
    record: updated,
    authContext,
    metadata: {
      profileId: toId(updated.profileId),
      workDateKey: updated.workDateKey,
      changedFields: Object.keys(payload)
        .filter((key) => key !== "reason")
        .sort(),
    },
  });
  return toAttendanceDto(updated);
}

function computeManualAnnualLeaveUnits({
  status,
  workDayValue,
  deductAnnualLeave,
  leaveSegments = [],
}) {
  if (!deductAnnualLeave) return 0;
  if (status !== hrAttendanceStatuses.PAID_LEAVE) return 0;
  if (
    leaveSegments.some(
      (segment) => segment.attendanceStatus === hrAttendanceStatuses.PAID_LEAVE,
    )
  ) {
    return 0;
  }
  const value = Number(workDayValue ?? 1);
  if (!(value > 0)) return 0;
  return value <= 0.5 ? 1 : 2;
}

async function syncManualAnnualLeaveBalance({
  profileId,
  workDateKey,
  previousUnits = 0,
  nextUnits = 0,
  actorId,
  actorName,
  reason,
  session,
}) {
  const delta = nextUnits - previousUnits;
  if (!delta) return;
  const year = Number(String(workDateKey).slice(0, 4));
  const occurredAt = new Date();
  if (delta > 0) {
    const consumed = await leaveRepository.consumeBalanceUnits(
      profileId,
      year,
      "ANNUAL",
      delta,
      {
        actorId,
        actorName,
        requestId: null,
        action: "CONSUME",
        units: delta,
        reason: `Manual attendance (${workDateKey}): ${reason}`.slice(0, 500),
        occurredAt,
      },
      { session },
    );
    if (consumed.modifiedCount !== 1) {
      throw conflict("Insufficient leave balance");
    }
    return;
  }
  const refundUnits = Math.abs(delta);
  await leaveRepository.refundBalanceUnits(
    profileId,
    year,
    "ANNUAL",
    refundUnits,
    {
      actorId,
      actorName,
      requestId: null,
      action: "REFUND",
      units: refundUnits,
      reason: `Manual attendance reverted (${workDateKey}): ${reason}`.slice(
        0,
        500,
      ),
      occurredAt,
    },
    { session },
  );
}

async function createManualAttendance(payload, authContext = {}) {
  if (!authContext.accountId) throw forbidden();

  const profile = await profileRepository.findById(payload.profileId);
  if (!profile) {
    throw new AppError(
      'Employee profile not found',
      httpStatus.NOT_FOUND,
      true,
      errorCodes.RESOURCE_NOT_FOUND,
    );
  }

  const actorProfile = authContext.accountId
    ? await profileRepository.findByAccountId(authContext.accountId)
    : null;
  if (!canManageProfile(authContext, actorProfile, profile)) throw forbidden();

  const existing = await repository.findByProfileAndWorkDate(payload.profileId, payload.workDateKey);
  if (existing) {
    if (authContext.actionRbac) {
      authContext = authPublic.projectAction(authContext, 'HR_ATTENDANCE:CREATE_MANUAL+HR_ATTENDANCE:ADJUST', [hrTimePermissions.ATTENDANCE_MANAGE]);
    }
    return adjustAttendance(existing._id, {
      status: payload.status,
      workDayValue: payload.workDayValue,
      checkInAt: payload.checkInAt,
      checkOutAt: payload.checkOutAt,
      ...(Object.hasOwn(payload, 'deductAnnualLeave') ? { deductAnnualLeave: payload.deductAnnualLeave } : {}),
      reason: payload.reason,
    }, authContext);
  }

  const checkInAt = payload.checkInAt ? toDate(payload.checkInAt, 'checkInAt') : null;
  const checkOutAt = payload.checkOutAt ? toDate(payload.checkOutAt, 'checkOutAt') : null;

  if (!checkInAt && checkOutAt) {
    throw new AppError(
      'checkInAt is required when checkOutAt is provided',
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
  if (checkInAt && checkOutAt && checkOutAt < checkInAt) {
    throw new AppError(
      'checkOutAt must not be before checkInAt',
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }

  const authModel = actorProfile
    ? null
    : await authPublic.getCurrentAccount(authContext.accountId);
  const actorName = actorProfile?.fullName || authModel?.account?.email || null;
  const reason = String(payload.reason || '').trim();
  if (!reason) {
    throw new AppError(
      'Adjustment reason is required',
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }

  const snapshot = await resolveOrFallbackScheduleSnapshot(profile, payload.workDateKey);

  const defaultWorkDayValue = payload.workDayValue !== undefined
    ? Number(payload.workDayValue)
    : (
        payload.status === hrAttendanceStatuses.PRESENT ||
        payload.status === hrAttendanceStatuses.PAID_LEAVE ||
        payload.status === hrAttendanceStatuses.HOLIDAY
      )
      ? 1
      : payload.status === hrAttendanceStatuses.HALF_DAY
        ? 0.5
        : 0;

  const calculatedMetrics = metrics({ checkInAt, checkOutAt, scheduleSnapshot: snapshot });

  const manualAnnualLeaveUnits = computeManualAnnualLeaveUnits({
    status: payload.status,
    workDayValue: defaultWorkDayValue,
    deductAnnualLeave: Boolean(payload.deductAnnualLeave),
  });

  const doc = {
    profileId: toId(profile),
    workDateKey: payload.workDateKey,
    status: payload.status,
    workDayValue: defaultWorkDayValue,
    checkInAt,
    checkOutAt,
    source: 'MANAGED',
    isManualEdited: true,
    scheduleSnapshot: snapshot,
    leaveSegments: [],
    manualAnnualLeaveUnits,
    manualAdjustments: [{
      actorId: authContext.accountId,
      actorName,
      reason,
      adjustedAt: new Date(),
      before: { status: null, workDayValue: 0, checkInAt: null, checkOutAt: null, lateMinutes: 0, earlyLeaveMinutes: 0, workedMinutes: 0 },
      after: { status: payload.status, workDayValue: defaultWorkDayValue, checkInAt, checkOutAt, ...calculatedMetrics },
    }],
    ...calculatedMetrics,
  };

  const saveCreated = async (session = null) => {
    const createdRecord = session
      ? await repository.createDaily(doc, { session })
      : await repository.createDaily(doc);
    await syncManualAnnualLeaveBalance({
      profileId: toId(profile),
      workDateKey: payload.workDateKey,
      previousUnits: 0,
      nextUnits: manualAnnualLeaveUnits,
      actorId: authContext.accountId,
      actorName,
      reason,
      session,
    });
    return createdRecord;
  };

  const created = manualAnnualLeaveUnits > 0
    ? await runInTransaction(null, saveCreated)
    : await saveCreated();
  await recordAttendanceAudit({
    action: 'HR_ATTENDANCE_MANUAL_CREATED',
    record: created,
    authContext,
    metadata: { profileId: toId(profile), workDateKey: created.workDateKey, status: created.status },
  });
  return toAttendanceDto(created);
}

async function deleteAttendance(attendanceId, authContext = {}) {
  const current = await repository.findById(attendanceId);
  if (!current) {
    throw new AppError(
      'Attendance not found',
      httpStatus.NOT_FOUND,
      true,
      errorCodes.RESOURCE_NOT_FOUND,
    );
  }
  if (!authContext.accountId) throw forbidden();
  const actorProfile = await profileRepository.findByAccountId(authContext.accountId);
  if (!canManageRecord(authContext, actorProfile, current)) throw forbidden();

  const previousManualLeaveUnits = current.manualAnnualLeaveUnits || 0;
  if (previousManualLeaveUnits > 0) {
    const authModel = actorProfile ? null : await authPublic.getCurrentAccount(authContext.accountId);
    const actorName = actorProfile?.fullName || authModel?.account?.email || null;
    await runInTransaction(null, async (session) => {
      await repository.removeById(attendanceId, { session });
      await syncManualAnnualLeaveBalance({
        profileId: toId(current.profileId),
        workDateKey: current.workDateKey,
        previousUnits: previousManualLeaveUnits,
        nextUnits: 0,
        actorId: authContext.accountId,
        actorName,
        reason: 'Manual attendance record deleted',
        session,
      });
    });
  } else {
    await repository.removeById(attendanceId);
  }
  await recordAttendanceAudit({
    action: 'HR_ATTENDANCE_DELETED',
    record: current,
    authContext,
    metadata: { profileId: toId(current.profileId), workDateKey: current.workDateKey },
  });
  return { deleted: true, id: attendanceId };
}

function assertLeaveAttendanceStatus(attendanceStatus) {
  if (
    ![
      hrAttendanceStatuses.PAID_LEAVE,
      hrAttendanceStatuses.UNPAID_LEAVE,
    ].includes(attendanceStatus)
  ) {
    throw new AppError(
      "attendanceStatus must be PAID_LEAVE or UNPAID_LEAVE",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
}

function buildLeaveScheduleSnapshot(workDateKey, snapshot) {
  if (
    !snapshot?.timezone ||
    !snapshot?.shift?.startTime ||
    !snapshot?.shift?.endTime
  ) {
    throw conflict(`Saved work schedule is unavailable for ${workDateKey}`);
  }
  return {
    ...snapshot,
    plannedStartAt: zonedDateTimeToUtc(
      workDateKey,
      snapshot.shift.startTime,
      snapshot.timezone,
    ),
    plannedEndAt: zonedDateTimeToUtc(
      snapshot.shift.isOvernight ? addDateKey(workDateKey, 1) : workDateKey,
      snapshot.shift.endTime,
      snapshot.timezone,
    ),
    shift: {
      ...snapshot.shift,
      graceMinutes: snapshot.shift.graceMinutes ?? 0,
    },
  };
}

function workedLeaveSessions(workDateKey, snapshot, checkIn, checkOut) {
  const schedule = buildLeaveScheduleSnapshot(workDateKey, snapshot);
  const standardIn = schedule.plannedStartAt.getTime();
  const standardOut = schedule.plannedEndAt.getTime();
  const officeHours = officeHoursFor(schedule, standardIn, standardOut);
  const morning = workedSchedule(schedule, [{ portion: "AFTERNOON", units: 1 }], officeHours);
  const afternoon = workedSchedule(schedule, [{ portion: "MORNING", units: 1 }], officeHours);
  return workedSessions(checkIn, checkOut, {
    standardIn,
    standardOut,
    morningEnd: morning.plannedEndAt.getTime(),
    afternoonStart: afternoon.plannedStartAt.getTime(),
  });
}

function portionsConflict(existingPortion, requestedPortion) {
  return (
    existingPortion === "FULL_DAY" ||
    requestedPortion === "FULL_DAY" ||
    existingPortion === requestedPortion
  );
}

async function runInTransaction(session, work) {
  if (session) return work(session);
  const ownedSession = await mongoose.startSession();
  try {
    let result;
    await ownedSession.withTransaction(async () => {
      result = await work(ownedSession);
    });
    return result;
  } finally {
    await ownedSession.endSession();
  }
}

async function reconcileApprovedLeave(request, { session } = {}) {
  assertLeaveAttendanceStatus(request?.attendanceStatus);
  const profileId = toId(request?.profileId);
  const requestId = toId(request);
  if (
    !profileId ||
    !requestId ||
    !["FULL_DAY", "MORNING", "AFTERNOON"].includes(request?.portion)
  ) {
    throw new AppError(
      "Approved leave projection is invalid",
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
  const uniqueSnapshots = [
    ...new Map(
      (request.workingDateSnapshots || []).map((entry) => [
        entry.dateKey,
        entry,
      ]),
    ).values(),
  ];
  if (!uniqueSnapshots.length)
    throw conflict("Approved leave has no saved working dates");

  return runInTransaction(session, async (activeSession) => {
    const candidates = uniqueSnapshots.map((entry) => ({
      workDateKey: entry.dateKey,
      units: entry.units,
      portion: entry.portion || request.portion,
      scheduleSnapshot: buildLeaveScheduleSnapshot(
        entry.dateKey,
        entry.scheduleSnapshot,
      ),
    }));
    if (candidates.some(({ portion, units }) => units !== (portion === "FULL_DAY" ? 2 : 1))) {
      throw new AppError(
        "Approved leave units do not match its portion",
        httpStatus.BAD_REQUEST,
        true,
        errorCodes.VALIDATION_ERROR,
      );
    }
    const existingRecords = await Promise.all(
      candidates.map(({ workDateKey }) =>
        repository.findByProfileAndWorkDate(profileId, workDateKey, {
          session: activeSession,
        }),
      ),
    );
    const projections = candidates.map((candidate, index) => {
      const existing = existingRecords[index];
      const segments = existing?.leaveSegments || [];
      if (segments.some((segment) => toId(segment.requestId) === requestId)) {
        return { ...candidate, existing, skip: true };
      }
      if (
        segments.some((segment) =>
          portionsConflict(segment.portion, candidate.portion),
        )
      ) {
        throw conflict(
          `Approved leave overlaps attendance projection for ${candidate.workDateKey}`,
        );
      }
      const nextSegments = [
        ...segments,
        {
          requestId,
          portion: candidate.portion,
          units: candidate.units,
          attendanceStatus: request.attendanceStatus,
        },
      ];
      const leaveUnits = nextSegments.reduce(
        (total, segment) => total + segment.units,
        0,
      );
      if (
        leaveUnits > 2 ||
        (leaveUnits >= 2 && (existing?.checkInAt || existing?.checkOutAt))
      ) {
        throw conflict(
          `Attendance already exists for ${candidate.workDateKey}`,
        );
      }
      if (
        existing &&
        !existing.isManualEdited &&
        !segments.length &&
        !existing.checkInAt &&
        !existing.checkOutAt &&
        !(request.reviewedParts?.length && existing.status === hrAttendanceStatuses.ABSENT) &&
        existing.source !== "LEAVE_RECONCILIATION"
      ) {
        throw conflict(
          `Attendance already exists for ${candidate.workDateKey}`,
        );
      }
      return { ...candidate, existing, nextSegments };
    });

    const records = [];
    for (const projection of projections) {
      if (projection.skip) {
        records.push(toAttendanceDto(projection.existing));
        continue;
      }
      const resolved = attendanceResolution({
        existingAttendance: projection.existing,
        checkInAt: projection.existing?.checkInAt
          ? new Date(projection.existing.checkInAt)
          : null,
        checkOutAt: projection.existing?.checkOutAt
          ? new Date(projection.existing.checkOutAt)
          : null,
        scheduleSnapshot: {
          ...projection.scheduleSnapshot,
          workDateKey: projection.workDateKey,
        },
        leaveSegments: projection.nextSegments,
      });
      try {
        const record = projection.existing
          ? await repository.updateLeaveProjection(
              toId(projection.existing),
              {
                ...resolutionPatch(resolved),
                leaveSegments: projection.nextSegments,
              },
              { session: activeSession },
            )
          : await repository.createDaily(
              {
                profileId,
                workDateKey: projection.workDateKey,
                ...resolutionPatch(resolved),
                source: "LEAVE_RECONCILIATION",
                scheduleSnapshot: projection.scheduleSnapshot,
                leaveSegments: projection.nextSegments,
                checkInAt: null,
                checkOutAt: null,
                lateMinutes: 0,
                earlyLeaveMinutes: 0,
                workedMinutes: 0,
              },
              { session: activeSession },
            );
        if (!record)
          throw conflict(`Attendance changed for ${projection.workDateKey}`);
        records.push(toAttendanceDto(record));
      } catch (error) {
        if (isDuplicateKey(error))
          throw conflict(
            `Attendance already exists for ${projection.workDateKey}`,
          );
        throw error;
      }
    }
    return records;
  });
}

async function reverseApprovedLeave(profileId, requestId, { session } = {}) {
  return runInTransaction(session, async (activeSession) => {
    const records = await repository.findByLeaveRequestId(
      profileId,
      requestId,
      { session: activeSession },
    );
    const reversed = [];
    for (const record of records) {
      const remaining = (record.leaveSegments || []).filter(
        (segment) => toId(segment.requestId) !== String(requestId),
      );
      const isPureProjection =
        record.source === "LEAVE_RECONCILIATION" &&
        !record.checkInAt &&
        !record.checkOutAt &&
        !(record.manualAdjustments || []).length;
      if (!remaining.length && isPureProjection) {
        await repository.removeById(toId(record), { session: activeSession });
        continue;
      }
      const resolved = attendanceResolution({
        existingAttendance: record,
        checkInAt: record.checkInAt ? new Date(record.checkInAt) : null,
        checkOutAt: record.checkOutAt ? new Date(record.checkOutAt) : null,
        scheduleSnapshot: {
          ...record.scheduleSnapshot,
          workDateKey: record.workDateKey,
        },
        leaveSegments: remaining,
      });
      const updated = await repository.updateLeaveProjection(
        toId(record),
        {
          ...resolutionPatch(resolved),
          checkInAt: record.checkInAt || null,
          checkOutAt: record.checkOutAt || null,
          source: record.source,
          scheduleSnapshot: record.scheduleSnapshot,
          manualAdjustments: record.manualAdjustments || [],
          leaveSegments: remaining,
        },
        { session: activeSession },
      );
      if (!updated)
        throw conflict(`Attendance changed for ${record.workDateKey}`);
      reversed.push(toAttendanceDto(updated));
    }
    return reversed;
  });
}

module.exports = {
  adjustAttendance,
  checkIn,
  checkOut,
  createManualAttendance,
  deleteAttendance,
  getMyAttendanceSummary,
  importAttendancePunches,
  listAttendance,
  listMonthMatrix,
  reconcileApprovedLeave,
  buildLeaveScheduleSnapshot,
  workedLeaveSessions,
  reverseApprovedLeave,
};
