const crypto = require('crypto');

jest.mock('mongoose', () => ({
  startSession: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/employeeProfile.repository', () => ({
  findByAccountId: jest.fn(),
  findById: jest.fn(),
  list: jest.fn(),
  listIds: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/attendance.repository', () => ({
  appendAdjustment: jest.fn(),
  closeOpenById: jest.fn(),
  createDaily: jest.fn(),
  findById: jest.fn(),
  findByProfileAndWorkDate: jest.fn(),
  findByLeaveRequestId: jest.fn(),
  list: jest.fn(),
  listByProfileIdsAndDateRange: jest.fn(),
  listMatchingProfileIdsByDateRange: jest.fn(),
  listOpenByProfileAndDateRange: jest.fn(),
  removeById: jest.fn(),
  reviseCheckoutById: jest.fn(),
  summarizeByProfileIdsAndDateRange: jest.fn(),
  updateLeaveProjection: jest.fn(),
  updateById: jest.fn(),
}));
jest.mock('../../../src/modules/hr/services/scheduleResolver.service', () => ({
  resolveWorkContext: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/schedule.repository', () => ({
  findShiftsByIds: jest.fn(),
  listAssignmentsEffectiveForProfiles: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/overtime.repository', () => ({
  countApprovedByProfileIdsAndDateRange: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/leave.repository', () => ({
  findBalance: jest.fn(),
  consumeBalanceUnits: jest.fn(),
  refundBalanceUnits: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/payroll.repository', () => ({ loadTimeInputs: jest.fn() }));
jest.mock('../../../src/modules/hr/services/payrollConfig.service', () => ({
  DEFAULT_PAYROLL_SETTINGS: { formulaVersion: 'legacy-v1', workUnitScale: 10000 },
  getPayrollSettings: jest.fn(),
}));
jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
  getCurrentAccount: jest.fn(),
}));
jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn().mockResolvedValue({ id: 'audit-1' }),
}));

const mongoose = require('mongoose');
const authPublic = require('../../../src/modules/auth/public');
const auditPublic = require('../../../src/modules/audit/public');
const profileRepository = require('../../../src/modules/hr/repositories/employeeProfile.repository');
const repository = require('../../../src/modules/hr/repositories/attendance.repository');
const leaveRepository = require('../../../src/modules/hr/repositories/leave.repository');
const payrollRepository = require('../../../src/modules/hr/repositories/payroll.repository');
const payrollConfig = require('../../../src/modules/hr/services/payrollConfig.service');
const resolver = require('../../../src/modules/hr/services/scheduleResolver.service');
const scheduleRepository = require('../../../src/modules/hr/repositories/schedule.repository');
const overtimeRepository = require('../../../src/modules/hr/repositories/overtime.repository');
const service = require('../../../src/modules/hr/services/attendance.service');

const profileId = '660000000000000000000001';
const accountId = '660000000000000000000002';
const auth = {
  accountId,
  permissions: ['HR_ATTENDANCE:WRITE'],
  scopes: [],
};
const profile = {
  _id: profileId,
  accountId,
  fullName: 'Test Employee',
  departmentId: '660000000000000000000003',
  teamId: '660000000000000000000004',
  status: 'ACTIVE',
  isDeleted: false,
};

function savedScheduleSnapshot() {
  return {
    assignmentId: '660000000000000000000005',
    departmentId: '660000000000000000000003',
    teamId: '660000000000000000000004',
    timezone: 'Asia/Ho_Chi_Minh',
    calendarStatus: 'WORKING_DAY',
    workLocation: { id: '660000000000000000000006', code: 'HCM', name: 'HCM Office' },
    shift: {
      id: '660000000000000000000007',
      code: 'DAY',
      name: 'Day',
      startTime: '08:00',
      endTime: '17:00',
      breakMinutes: 60,
      graceMinutes: 5,
      durationMinutes: 540,
      isOvernight: false,
    },
    calendarOverride: null,
  };
}

function approvedLeave(overrides = {}) {
  return {
    _id: '660000000000000000000030',
    profileId,
    attendanceStatus: 'PAID_LEAVE',
    portion: 'FULL_DAY',
    workingDateSnapshots: [
      { dateKey: '2026-07-18', units: 2, scheduleSnapshot: savedScheduleSnapshot() },
    ],
    ...overrides,
  };
}

function context(overrides = {}) {
  return {
    status: 'WORKING_DAY',
    isWorkingDay: true,
    profileId,
    workDateKey: '2026-07-18',
    profile: {
      departmentId: '660000000000000000000003',
      teamId: '660000000000000000000004',
    },
    assignment: { id: '660000000000000000000005' },
    workLocation: {
      id: '660000000000000000000006',
      code: 'HCM',
      name: 'HCM Office',
      timezone: 'Asia/Ho_Chi_Minh',
    },
    shift: {
      id: '660000000000000000000007',
      code: 'DAY',
      name: 'Day',
      startTime: '08:00',
      endTime: '17:00',
      breakMinutes: 60,
      graceMinutes: 5,
      durationMinutes: 540,
      isOvernight: false,
    },
    calendarOverride: null,
    ...overrides,
  };
}

describe('attendance service', () => {
  test('loads monthly time and annual leave for the signed-in profile only', async () => {
    jest.useFakeTimers({ now: new Date('2026-07-14T18:00:00.000Z') });
    profileRepository.findByAccountId.mockResolvedValue({ _id: 'profile-1' });
    payrollRepository.loadTimeInputs.mockResolvedValue({
      attendance: [{ workDateKey: '2026-07-02', workDayValue: 0.5, workedMinutes: 210 }],
      leave: [{
        leaveType: 'UNPAID',
        workingDateSnapshots: [
          { dateKey: '2026-06-30', units: 2 },
          { dateKey: '2026-07-15', units: 1 },
          { dateKey: '2026-07-16', units: 2 },
        ],
      }],
      overtime: [{ workDateKey: '2026-07-02', approvedMinutes: 90 }],
      holidays: [],
      rotations: [
        { workDateKey: '2026-07-04', employeeProfileIds: ['profile-1'] },
        { workDateKey: '2026-07-11', employeeProfileIds: ['someone-else'] },
        { workDateKey: '2026-07-18', employeeProfileIds: ['profile-1'] },
      ],
    });
    leaveRepository.findBalance.mockResolvedValue({ entitledUnits: 10, usedUnits: 3 });
    payrollConfig.getPayrollSettings.mockResolvedValue({ workUnitScale: 10000, paidLeaveTypes: ['ANNUAL'] });

    await expect(service.getMyAttendanceSummary({ year: 2026, month: 7 }, { accountId: 'account-1' }))
      .resolves.toEqual({
        payableWorkDays: 0.5,
        approvedOvertimeMinutes: 90,
        annualLeaveDays: 3.5,
        standardWorkDays: 25,
        standardWorkDayBreakdown: { daysInMonth: 31, sundayCount: 4, offSaturdayCount: 2 },
        workedMinutes: 210,
        leaveTakenDays: 0.5,
        workDayBreakdown: { attendanceWorkDays: 0.5, paidLeaveTopUpDays: 0, holidayTopUpDays: 0 },
        approvedOvertimeBreakdown: { byRate: [], unallocatedMinutes: 90 },
      });
    expect(profileRepository.findByAccountId).toHaveBeenCalledWith('account-1');
    expect(payrollRepository.loadTimeInputs).toHaveBeenCalledWith({ year: 2026, month: 7, profileIds: ['profile-1'] });
    expect(leaveRepository.findBalance).toHaveBeenCalledWith('profile-1', 2026, 'ANNUAL');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    profileRepository.findByAccountId.mockResolvedValue(profile);
    repository.listOpenByProfileAndDateRange.mockResolvedValue([]);
    repository.findByProfileAndWorkDate.mockResolvedValue(null);
    repository.listByProfileIdsAndDateRange.mockResolvedValue([]);
    repository.createDaily.mockImplementation(async (payload) => ({ _id: '660000000000000000000010', ...payload }));
    repository.updateLeaveProjection.mockImplementation(async (_id, patch) => ({
      _id,
      profileId,
      workDateKey: '2026-07-18',
      ...patch,
    }));
    scheduleRepository.listAssignmentsEffectiveForProfiles.mockResolvedValue([]);
    scheduleRepository.findShiftsByIds.mockResolvedValue([]);
    const session = {
      withTransaction: jest.fn(async (callback) => callback()),
      endSession: jest.fn(),
    };
    mongoose.startSession.mockResolvedValue(session);
  });

  test('rejects check-in without an effective working schedule', async () => {
    resolver.resolveWorkContext.mockResolvedValue({ status: 'SCHEDULE_UNRESOLVED' });

    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T01:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  });

  test('rejects check-in on a holiday or rest day', async () => {
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18'
        ? context({ status: 'HOLIDAY', isWorkingDay: false })
        : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T01:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
    expect(repository.createDaily).not.toHaveBeenCalled();
  });

  test('allows check-in on a new work date when the previous day has no check-out', async () => {
    repository.listOpenByProfileAndDateRange.mockResolvedValue([{
      _id: '660000000000000000000011',
      profileId,
      workDateKey: '2026-07-17',
      status: 'ERROR',
      checkInAt: new Date('2026-07-17T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: savedScheduleSnapshot(),
    }]);
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T01:00:00.000Z' }))
      .resolves.toMatchObject({ workDateKey: '2026-07-18', source: 'SELF_SERVICE' });

    expect(repository.createDaily).toHaveBeenCalledWith(expect.objectContaining({
      profileId,
      workDateKey: '2026-07-18',
    }));
    expect(repository.closeOpenById).not.toHaveBeenCalled();
  });

  test.each(['ACTIVE', 'PROBATION'])('creates one self-service daily row with a frozen schedule snapshot for a %s profile', async (status) => {
    profileRepository.findByAccountId.mockResolvedValue({ ...profile, status });
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    const result = await service.checkIn(auth, { occurredAt: '2026-07-18T01:10:00.000Z' });

    expect(repository.createDaily).toHaveBeenCalledWith(expect.objectContaining({
      profileId,
      workDateKey: '2026-07-18',
      status: 'ERROR',
      workDayValue: 0,
      calculationReason: 'SWIPE',
      source: 'SELF_SERVICE',
      isManualEdited: false,
      checkInAt: new Date('2026-07-18T01:10:00.000Z'),
      lateMinutes: 5,
      scheduleSnapshot: expect.objectContaining({
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      }),
    }));
    expect(result.id).toBe('660000000000000000000010');
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'ACCOUNT',
      actorAccountId: accountId,
      action: 'HR_ATTENDANCE_CHECKED_IN',
      entityType: 'HR_ATTENDANCE_DAILY',
      entityId: '660000000000000000000010',
      scopeType: 'TEAM',
      scopeId: '660000000000000000000004',
    }), {});
  });

  test('rejects duplicate check-in and an approved leave day', async () => {
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));
    repository.findByProfileAndWorkDate.mockResolvedValueOnce({ status: 'PRESENT', checkInAt: new Date() });
    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T01:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });

    repository.findByProfileAndWorkDate.mockResolvedValueOnce({ status: 'PAID_LEAVE' });
    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T01:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  });

  test('allows check-in on a half-day leave row and preserves its request projection', async () => {
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));
    const leaveSegments = [{
      requestId: '660000000000000000000030',
      portion: 'MORNING',
      units: 1,
      attendanceStatus: 'PAID_LEAVE',
    }];
    repository.findByProfileAndWorkDate.mockResolvedValue({
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      checkInAt: null,
      checkOutAt: null,
      source: 'LEAVE_RECONCILIATION',
      scheduleSnapshot: {
        ...savedScheduleSnapshot(),
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      },
      leaveSegments,
    });
    repository.updateLeaveProjection.mockResolvedValue({
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      checkInAt: new Date('2026-07-18T05:00:00.000Z'),
      checkOutAt: null,
      source: 'SELF_SERVICE',
      scheduleSnapshot: savedScheduleSnapshot(),
      leaveSegments,
    });

    const result = await service.checkIn(auth, { occurredAt: '2026-07-18T05:00:00.000Z' });

    expect(repository.updateLeaveProjection).toHaveBeenCalledWith(
      '660000000000000000000031',
      expect.objectContaining({
        status: 'PAID_LEAVE',
        workDayValue: 0.4375,
        source: 'SELF_SERVICE',
        checkInAt: new Date('2026-07-18T05:00:00.000Z'),
      }),
      expect.objectContaining({ requireAvailableHalfDay: true }),
    );
    expect(result.leaveSegments).toEqual(leaveSegments);
    expect(repository.createDaily).not.toHaveBeenCalled();
  });

  test('computes morning-leave check-in lateness from the afternoon work window', async () => {
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));
    const leaveSegments = [{
      requestId: '660000000000000000000030',
      portion: 'MORNING',
      units: 1,
      attendanceStatus: 'PAID_LEAVE',
    }];
    repository.findByProfileAndWorkDate.mockResolvedValue({
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      checkInAt: null,
      checkOutAt: null,
      source: 'LEAVE_RECONCILIATION',
      scheduleSnapshot: {
        ...savedScheduleSnapshot(),
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      },
      leaveSegments,
    });
    repository.updateLeaveProjection.mockImplementation(async (_id, patch) => ({
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      scheduleSnapshot: savedScheduleSnapshot(),
      leaveSegments,
      ...patch,
    }));

    await service.checkIn(auth, { occurredAt: '2026-07-18T06:10:00.000Z' });

    expect(repository.updateLeaveProjection).toHaveBeenCalledWith(
      '660000000000000000000031',
      expect.objectContaining({ lateMinutes: 5 }),
      expect.objectContaining({ requireAvailableHalfDay: true }),
    );
  });

  test('computes afternoon-leave checkout from the morning work window', async () => {
    const leaveSegments = [{
      requestId: '660000000000000000000030',
      portion: 'AFTERNOON',
      units: 1,
      attendanceStatus: 'PAID_LEAVE',
    }];
    repository.listOpenByProfileAndDateRange.mockResolvedValue([{
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        ...savedScheduleSnapshot(),
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      },
      leaveSegments,
    }]);
    repository.closeOpenById.mockImplementation(async (_id, patch) => ({
      _id: '660000000000000000000031',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      scheduleSnapshot: savedScheduleSnapshot(),
      leaveSegments,
      ...patch,
    }));

    await service.checkOut(auth, { occurredAt: '2026-07-18T05:00:00.000Z' });

    expect(repository.closeOpenById).toHaveBeenCalledWith(
      '660000000000000000000031',
      expect.objectContaining({
        earlyLeaveMinutes: 0,
        workedMinutes: 240,
        status: 'PAID_LEAVE',
        workDayValue: 1,
        calculationReason: 'APPROVED_LEAVE',
      }),
    );
  });

  test('blocks check-in when complementary leave segments cover the full day', async () => {
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));
    repository.findByProfileAndWorkDate.mockResolvedValue({
      _id: '660000000000000000000031',
      status: 'HALF_DAY',
      checkInAt: null,
      checkOutAt: null,
      leaveSegments: [
        { requestId: '660000000000000000000030', portion: 'MORNING', units: 1, attendanceStatus: 'PAID_LEAVE' },
        { requestId: '660000000000000000000033', portion: 'AFTERNOON', units: 1, attendanceStatus: 'UNPAID_LEAVE' },
      ],
    });

    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T05:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });

    expect(repository.updateLeaveProjection).not.toHaveBeenCalled();
  });

  test.each(['ACTIVE', 'PROBATION'])('closes only the immediately preceding overnight attendance row for a %s profile', async (status) => {
    profileRepository.findByAccountId.mockResolvedValue({ ...profile, status });
    const stale = {
      _id: '660000000000000000000012',
      profileId,
      workDateKey: '2026-07-17',
      checkInAt: new Date('2026-07-17T15:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: { timezone: 'Asia/Ho_Chi_Minh', shift: { isOvernight: true, breakMinutes: 0 } },
    };
    const future = {
      _id: '660000000000000000000014',
      profileId,
      workDateKey: '2026-07-19',
      checkInAt: new Date('2026-07-19T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: savedScheduleSnapshot(),
    };
    const overnight = {
      _id: '660000000000000000000011',
      profileId,
      workDateKey: '2026-07-18',
      checkInAt: new Date('2026-07-18T15:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T15:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T23:00:00.000Z'),
        shift: { isOvernight: true, breakMinutes: 0 },
      },
    };
    repository.listOpenByProfileAndDateRange.mockResolvedValue([future, overnight, stale]);
    repository.closeOpenById.mockImplementation(async (_id, update) => ({
      _id: '660000000000000000000011',
      profileId,
      workDateKey: '2026-07-18',
      checkInAt: new Date('2026-07-18T15:00:00.000Z'),
      scheduleSnapshot: { timezone: 'Asia/Ho_Chi_Minh', shift: { isOvernight: true } },
      ...update,
    }));

    const result = await service.checkOut(auth, { occurredAt: '2026-07-18T23:15:00.000Z' });

    expect(repository.closeOpenById).toHaveBeenCalledWith(
      '660000000000000000000011',
      expect.objectContaining({ checkOutAt: new Date('2026-07-18T23:15:00.000Z'), workedMinutes: 495 }),
    );
    expect(result.checkOutAt).toEqual(new Date('2026-07-18T23:15:00.000Z'));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'HR_ATTENDANCE_CHECKED_OUT',
      entityId: '660000000000000000000011',
    }), {});

    repository.listOpenByProfileAndDateRange.mockResolvedValue([stale]);
    await expect(service.checkOut(auth, { occurredAt: '2026-07-18T23:15:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  });

  test('rejects a concurrent second check-out when the open-row claim is lost', async () => {
    repository.listOpenByProfileAndDateRange.mockResolvedValue([{
      _id: '660000000000000000000015',
      profileId,
      workDateKey: '2026-07-18',
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
        shift: { isOvernight: false, breakMinutes: 60 },
      },
    }]);
    repository.closeOpenById.mockResolvedValue(null);

    await expect(service.checkOut(auth, { occurredAt: '2026-07-18T10:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  });

  describe('updating a checkout during the same shift', () => {
    const record = {
      _id: '660000000000000000000015',
      profileId,
      workDateKey: '2026-07-18',
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: new Date('2026-07-18T05:00:00.000Z'),
      updatedAt: new Date('2026-07-18T05:30:00.000Z'),
      source: 'SQL_ATTENDANCE',
      scheduleSnapshot: {
        ...savedScheduleSnapshot(),
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      },
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-18T10:15:00.000Z'));
      repository.listByProfileIdsAndDateRange.mockResolvedValue([record]);
      repository.reviseCheckoutById.mockImplementation(async (_id, _expected, patch) => ({ ...record, ...patch }));
    });

    test('offers checkout after the device already supplied a checkout', async () => {
      repository.list.mockResolvedValue({ items: [record] });
      resolver.resolveWorkContext.mockResolvedValue(context());
      repository.findByProfileAndWorkDate.mockResolvedValue(record);

      const result = await service.listAttendance({ own: true }, auth);

      expect(result.capabilities).toEqual({ checkIn: false, checkOut: true });
    });

    test('keeps the original check-in and recalculates attendance using the later checkout', async () => {
      const result = await service.checkOut(auth, { occurredAt: '2026-07-18T10:00:00.000Z' });

      expect(result).toMatchObject({
        id: record._id,
        checkInAt: record.checkInAt,
        checkOutAt: new Date('2026-07-18T10:00:00.000Z'),
        workedMinutes: 480,
        earlyLeaveMinutes: 0,
      });
    });

    test.each([
      ['same timestamp', '2026-07-18T10:15:00.000Z', '2026-07-18T05:00:00.000Z', false],
      ['earlier timestamp', '2026-07-18T10:15:00.000Z', '2026-07-18T04:00:00.000Z', false],
      ['past shift', '2026-07-19T10:15:00.000Z', '2026-07-18T10:00:00.000Z', false],
      ['HR adjustment', '2026-07-18T10:15:00.000Z', '2026-07-18T10:00:00.000Z', true],
    ])('rejects an update for a %s', async (_case, now, occurredAt, isManualEdited) => {
      jest.setSystemTime(new Date(now));
      repository.listByProfileIdsAndDateRange.mockResolvedValue([{ ...record, isManualEdited }]);

      await expect(service.checkOut(auth, { occurredAt })).rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
      expect(repository.reviseCheckoutById).not.toHaveBeenCalled();
    });
  });

  test('limits management list to granted team and department scopes', async () => {
    const manager = {
      accountId: '660000000000000000000020',
      permissions: [],
      scopes: [
        { scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['HR_ATTENDANCE:READ'] },
        { scopeType: 'department', scopeId: '660000000000000000000003', permissions: ['HR_ATTENDANCE:READ'] },
      ],
    };
    repository.list.mockResolvedValue({ items: [], pagination: { page: 1, limit: 20, total: 0 } });

    await service.listAttendance({ page: 1, limit: 20 }, manager);

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      scopeFilters: expect.arrayContaining([
        { 'scheduleSnapshot.teamId': '660000000000000000000004' },
        { 'scheduleSnapshot.departmentId': '660000000000000000000003' },
      ]),
    }));
  });

  test('reports machine origin for adjusted records with a SQL import batch', async () => {
    const record = {
      profileId,
      source: 'MANAGED',
      scheduleSnapshot: savedScheduleSnapshot(),
    };
    repository.list.mockResolvedValue({
      items: [
        { ...record, _id: '660000000000000000000040', sourceBatchIds: ['machine-import-1'] },
        { ...record, _id: '660000000000000000000041', sourceBatchIds: [] },
      ],
      pagination: { page: 1, limit: 20, total: 2 },
    });

    const result = await service.listAttendance({ page: 1, limit: 20 }, {
      accountId,
      permissions: ['HR_ATTENDANCE:READ'],
      scopes: [],
    });

    expect(result.items).toMatchObject([
      { source: 'MANAGED', originalSource: 'SQL_ATTENDANCE' },
      { source: 'MANAGED', originalSource: null },
    ]);
  });

  test('returns summary counts from the full filtered result set', async () => {
    const summary = {
      total: 3,
      statusCounts: {
        PRESENT: 1,
        ABSENT: 1,
        PAID_LEAVE: 1,
        UNPAID_LEAVE: 0,
        MIXED_LEAVE: 0,
        HALF_DAY: 0,
        HOLIDAY: 0,
        REST_DAY: 0,
      },
    };
    repository.list.mockResolvedValue({
      items: [{
        _id: '660000000000000000000040',
        profileId,
        status: 'PRESENT',
        scheduleSnapshot: savedScheduleSnapshot(),
      }],
      pagination: { page: 1, limit: 1, total: 3 },
      summary,
    });

    const result = await service.listAttendance({ page: 1, limit: 1 }, {
      accountId,
      permissions: ['HR_ATTENDANCE:READ'],
      scopes: [],
    });

    expect(result.summary).toEqual(summary);
  });

  test('returns check-out capability for an open preceding overnight record', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-18T23:15:00.000Z'));
    repository.list.mockResolvedValue({
      items: [],
      pagination: { page: 1, limit: 20, total: 0 },
    });
    repository.listOpenByProfileAndDateRange.mockResolvedValue([{
      _id: '660000000000000000000011',
      profileId,
      workDateKey: '2026-07-18',
      checkInAt: new Date('2026-07-18T15:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        timezone: 'Asia/Ho_Chi_Minh',
        shift: { isOvernight: true },
      },
    }]);

    const result = await service.listAttendance({
      own: true,
      dateFrom: '2026-07-19',
      dateTo: '2026-07-19',
    }, auth);

    expect(result.capabilities).toEqual({ checkIn: false, checkOut: true });
    expect(result.currentAttendance).toMatchObject({ workDateKey: '2026-07-18', checkOutAt: null });
    await expect(service.checkIn(auth, { occurredAt: '2026-07-18T23:15:00.000Z' }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR', message: 'An attendance record is already open' });
    expect(resolver.resolveWorkContext).not.toHaveBeenCalled();
  });

  test('offers check-in for today and reports the previous day as missing check-out', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-18T01:00:00.000Z'));
    const missingCheckOut = {
      _id: '660000000000000000000011',
      profileId,
      workDateKey: '2026-07-17',
      status: 'ERROR',
      checkInAt: new Date('2026-07-17T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: savedScheduleSnapshot(),
    };
    repository.list.mockResolvedValue({
      items: [missingCheckOut],
      pagination: { page: 1, limit: 20, total: 1 },
    });
    repository.listOpenByProfileAndDateRange.mockResolvedValue([missingCheckOut]);
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    const result = await service.listAttendance({ own: true }, auth);

    expect(result.capabilities).toEqual({ checkIn: true, checkOut: false });
    expect(result.items).toEqual([expect.objectContaining({
      workDateKey: '2026-07-17',
      status: 'ERROR',
      checkInAt: new Date('2026-07-17T01:00:00.000Z'),
      checkOutAt: null,
    })]);
  });

  test('returns no self-attendance action on a rest day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-18T01:00:00.000Z'));
    repository.list.mockResolvedValue({
      items: [],
      pagination: { page: 1, limit: 20, total: 0 },
    });
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18'
        ? context({ status: 'REST_DAY', isWorkingDay: false })
        : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    const result = await service.listAttendance({
      own: true,
      dateFrom: '2026-07-18',
      dateTo: '2026-07-18',
    }, auth);

    expect(result.capabilities).toEqual({ checkIn: false, checkOut: false });
    expect(repository.findByProfileAndWorkDate).not.toHaveBeenCalled();
  });

  test.each([
    ['SELF_SERVICE', 'MANAGED'],
    ['SQL_ATTENDANCE', 'SQL_ATTENDANCE'],
  ])('manual adjustment of %s keeps an audit trail', async (source, expectedSource) => {
    const current = {
      _id: '660000000000000000000013',
      profileId,
      workDateKey: '2026-07-18',
      status: 'PRESENT',
      source,
      checkInAt: new Date('2026-07-18T01:10:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:00', breakMinutes: 60 },
      },
      manualAdjustments: [],
      updatedAt: new Date('2026-07-18T11:00:00.000Z'),
    };
    const manager = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    repository.findById.mockResolvedValue(current);
    authPublic.canAccessScope.mockReturnValue(true);
    repository.appendAdjustment.mockImplementation(async (_id, _expectedUpdatedAt, update, adjustment) => ({
      ...current,
      ...update,
      manualAdjustments: [adjustment],
    }));

    const result = await service.adjustAttendance(current._id, {
      checkOutAt: '2026-07-18T10:30:00.000Z',
      reason: 'Forgot to check out',
    }, manager);

    expect(repository.appendAdjustment).toHaveBeenCalledWith(
      current._id,
      new Date('2026-07-18T11:00:00.000Z'),
      expect.objectContaining({
        checkInAt: current.checkInAt,
        checkOutAt: new Date('2026-07-18T10:30:00.000Z'),
        source: expectedSource,
        isManualEdited: true,
        calculationReason: 'SWIPE',
      }),
      expect.objectContaining({
        actorId: accountId,
        actorName: 'Test Employee',
        reason: 'Forgot to check out',
        before: expect.objectContaining({ checkOutAt: null }),
        after: expect.objectContaining({ checkOutAt: new Date('2026-07-18T10:30:00.000Z') }),
      }),
    );
    expect(result.source).toBe(expectedSource);
    expect(result.manualAdjustments).toHaveLength(1);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'HR_ATTENDANCE_CORRECTED',
      entityId: current._id,
      metadata: expect.not.objectContaining({ reason: expect.anything() }),
    }), {});
  });

  test('gives same-timestamp check-ins distinct server mutation identities', async () => {
    jest.spyOn(crypto, 'randomUUID')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000011')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000012');
    resolver.resolveWorkContext.mockImplementation(async ({ workDateKey }) => (
      workDateKey === '2026-07-18' ? context() : { status: 'SCHEDULE_UNRESOLVED', workDateKey }
    ));

    await service.checkIn(auth, { occurredAt: '2026-07-18T01:10:00.000Z' });
    await service.checkIn(auth, { occurredAt: '2026-07-18T01:10:00.000Z' });

    expect(auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey)).toEqual([
      'hr:hr_attendance_checked_in:660000000000000000000010:00000000-0000-4000-8000-000000000011',
      'hr:hr_attendance_checked_in:660000000000000000000010:00000000-0000-4000-8000-000000000012',
    ]);
  });

  test('recalculates an error record as present when an adjustment supplies both punch times without a status override', async () => {
    const current = {
      _id: '660000000000000000000015',
      profileId,
      workDateKey: '2026-07-18',
      status: 'ERROR',
      workDayValue: 0,
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:00', durationMinutes: 540, breakMinutes: 60 },
      },
      manualAdjustments: [],
      updatedAt: new Date('2026-07-18T11:00:00.000Z'),
    };
    const manager = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    repository.findById.mockResolvedValue(current);
    authPublic.canAccessScope.mockReturnValue(true);
    repository.appendAdjustment.mockImplementation(async (_id, _expectedUpdatedAt, update, adjustment) => ({
      ...current,
      ...update,
      manualAdjustments: [adjustment],
    }));

    const result = await service.adjustAttendance(current._id, {
      checkInAt: '2026-07-18T01:00:00.000Z',
      checkOutAt: '2026-07-18T10:00:00.000Z',
      reason: 'Completed missing punches',
    }, manager);

    expect(result.status).toBe('PRESENT');
    expect(result.workDayValue).toBeGreaterThan(0);
  });

  test('allows a global attendance manager without an HR employee profile and snapshots the Auth name', async () => {
    const current = {
      _id: '660000000000000000000014',
      profileId,
      workDateKey: '2026-07-18',
      status: 'ABSENT',
      checkInAt: null,
      checkOutAt: null,
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:00', durationMinutes: 540, breakMinutes: 60 },
      },
      manualAdjustments: [],
      updatedAt: new Date('2026-07-18T11:00:00.000Z'),
    };
    const manager = { accountId: '660000000000000000000020', permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    profileRepository.findByAccountId.mockResolvedValue(null);
    authPublic.getCurrentAccount.mockResolvedValue({ account: { email: 'hr.admin@lng.co' } });
    authPublic.canAccessScope.mockReturnValue(true);
    repository.findById.mockResolvedValue(current);
    repository.appendAdjustment.mockImplementation(async (_id, _expectedUpdatedAt, update, adjustment) => ({
      ...current,
      ...update,
      manualAdjustments: [adjustment],
    }));

    await service.adjustAttendance(current._id, { status: 'PAID_LEAVE', reason: 'Approved correction' }, manager);

    expect(repository.appendAdjustment).toHaveBeenCalledWith(
      current._id,
      new Date('2026-07-18T11:00:00.000Z'),
      expect.any(Object),
      expect.objectContaining({ actorName: 'hr.admin@lng.co' }),
    );
  });

  test('rejects a stale manual adjustment without appending misleading history', async () => {
    const current = {
      _id: '660000000000000000000016',
      profileId,
      workDateKey: '2026-07-18',
      status: 'PRESENT',
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
        shift: { breakMinutes: 60 },
      },
      manualAdjustments: [],
      updatedAt: new Date('2026-07-18T11:00:00.000Z'),
    };
    const manager = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    repository.findById.mockResolvedValue(current);
    authPublic.canAccessScope.mockReturnValue(true);
    repository.appendAdjustment.mockResolvedValue(null);

    await expect(service.adjustAttendance(current._id, {
      checkOutAt: '2026-07-18T10:30:00.000Z',
      reason: 'Forgot to check out',
    }, manager)).rejects.toMatchObject({ code: 'CONFLICT_ERROR' });

    expect(repository.appendAdjustment).toHaveBeenCalledWith(
      current._id,
      current.updatedAt,
      expect.any(Object),
      expect.any(Object),
    );
  });

  test('reconciles from the saved snapshot and stores full-day request linkage atomically', async () => {
    repository.createDaily.mockImplementation(async (payload, options) => ({
      _id: '660000000000000000000032', ...payload, sessionSeen: options.session,
    }));
    const session = { id: 'approval-session' };

    const result = await service.reconcileApprovedLeave(approvedLeave(), { session });

    expect(resolver.resolveWorkContext).not.toHaveBeenCalled();
    expect(repository.createDaily).toHaveBeenCalledWith(expect.objectContaining({
      status: 'PAID_LEAVE',
      workDayValue: 1,
      calculationReason: 'APPROVED_LEAVE',
      source: 'LEAVE_RECONCILIATION',
      scheduleSnapshot: expect.objectContaining({
        plannedStartAt: new Date('2026-07-18T01:00:00.000Z'),
        plannedEndAt: new Date('2026-07-18T10:00:00.000Z'),
      }),
      leaveSegments: [{
        requestId: '660000000000000000000030',
        portion: 'FULL_DAY',
        units: 2,
        attendanceStatus: 'PAID_LEAVE',
      }],
    }), { session });
    expect(result).toHaveLength(1);
  });

  test('projects half-day value and permits the complementary AM/PM segment only', async () => {
    const morning = approvedLeave({ portion: 'MORNING' });
    morning.workingDateSnapshots[0].units = 1;
    repository.createDaily.mockImplementation(async (payload) => ({
      _id: '660000000000000000000032', ...payload,
    }));

    await service.reconcileApprovedLeave(morning, { session: { id: 'session' } });

    expect(repository.createDaily).toHaveBeenCalledWith(expect.objectContaining({
      status: 'PAID_LEAVE',
      workDayValue: 0.4375,
      leaveSegments: [expect.objectContaining({ portion: 'MORNING', units: 1 })],
    }), expect.any(Object));

    repository.createDaily.mockClear();
    repository.findByProfileAndWorkDate.mockResolvedValue({
      _id: '660000000000000000000032',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      source: 'LEAVE_RECONCILIATION',
      checkInAt: null,
      checkOutAt: null,
      scheduleSnapshot: savedScheduleSnapshot(),
      leaveSegments: [{
        requestId: '660000000000000000000030',
        portion: 'MORNING',
        units: 1,
        attendanceStatus: 'PAID_LEAVE',
      }],
    });
    const afternoon = approvedLeave({
      _id: '660000000000000000000033',
      portion: 'AFTERNOON',
      attendanceStatus: 'UNPAID_LEAVE',
    });
    afternoon.workingDateSnapshots[0].units = 1;

    await service.reconcileApprovedLeave(afternoon, { session: { id: 'session' } });

    expect(repository.updateLeaveProjection).toHaveBeenCalledWith(
      '660000000000000000000032',
      expect.objectContaining({
        status: 'MIXED_LEAVE',
        leaveSegments: expect.arrayContaining([
          expect.objectContaining({ portion: 'MORNING' }),
          expect.objectContaining({ portion: 'AFTERNOON' }),
        ]),
      }),
      expect.any(Object),
    );

    const duplicateMorning = approvedLeave({ _id: '660000000000000000000034', portion: 'MORNING' });
    duplicateMorning.workingDateSnapshots[0].units = 1;
    await expect(service.reconcileApprovedLeave(duplicateMorning, { session: { id: 'session' } }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  });

  test('rejects leave reconciliation without an allowed explicit attendance status', async () => {
    await expect(service.reconcileApprovedLeave(approvedLeave({ attendanceStatus: undefined })))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(service.reconcileApprovedLeave(approvedLeave({ attendanceStatus: 'PRESENT' })))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    expect(resolver.resolveWorkContext).not.toHaveBeenCalled();
    expect(repository.createDaily).not.toHaveBeenCalled();
  });

  test('preflights every leave date before writing when a later date conflicts', async () => {
    const request = approvedLeave({
      workingDateSnapshots: [
        { dateKey: '2026-07-18', units: 2, scheduleSnapshot: savedScheduleSnapshot() },
        { dateKey: '2026-07-19', units: 2, scheduleSnapshot: savedScheduleSnapshot() },
      ],
    });
    repository.findByProfileAndWorkDate
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: '660000000000000000000017',
        profileId,
        workDateKey: '2026-07-19',
        status: 'PRESENT',
        checkInAt: new Date('2026-07-19T01:00:00.000Z'),
      });

    await expect(service.reconcileApprovedLeave(request, { session: { id: 'session' } }))
      .rejects.toMatchObject({ code: 'CONFLICT_ERROR' });

    expect(resolver.resolveWorkContext).not.toHaveBeenCalled();
    expect(repository.findByProfileAndWorkDate).toHaveBeenCalledTimes(2);
    expect(repository.createDaily).not.toHaveBeenCalled();
    expect(repository.updateLeaveProjection).not.toHaveBeenCalled();
  });

  test('wraps all multi-day projection writes in one owned transaction', async () => {
    const request = approvedLeave({
      workingDateSnapshots: [
        { dateKey: '2026-07-18', units: 2, scheduleSnapshot: savedScheduleSnapshot() },
        { dateKey: '2026-07-19', units: 2, scheduleSnapshot: savedScheduleSnapshot() },
      ],
    });
    const session = {
      withTransaction: jest.fn(async (callback) => callback()),
      endSession: jest.fn(),
    };
    mongoose.startSession.mockResolvedValue(session);
    repository.findByProfileAndWorkDate.mockResolvedValue(null);
    repository.createDaily
      .mockResolvedValueOnce({ _id: 'first', profileId, workDateKey: '2026-07-18' })
      .mockRejectedValueOnce(new Error('second write failed'));

    await expect(service.reconcileApprovedLeave(request)).rejects.toThrow('second write failed');

    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(repository.createDaily).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workDateKey: '2026-07-18' }),
      { session },
    );
    expect(repository.createDaily).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workDateKey: '2026-07-19' }),
      { session },
    );
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  test('reverses only one leave request and preserves unrelated attendance data', async () => {
    const current = {
      _id: '660000000000000000000035',
      profileId,
      workDateKey: '2026-07-18',
      status: 'HALF_DAY',
      source: 'SELF_SERVICE',
      checkInAt: new Date('2026-07-18T05:00:00.000Z'),
      checkOutAt: null,
      scheduleSnapshot: savedScheduleSnapshot(),
      manualAdjustments: [{ reason: 'Preserve me' }],
      leaveSegments: [
        { requestId: '660000000000000000000030', portion: 'MORNING', units: 1, attendanceStatus: 'PAID_LEAVE' },
        { requestId: '660000000000000000000036', portion: 'AFTERNOON', units: 1, attendanceStatus: 'UNPAID_LEAVE' },
      ],
    };
    repository.findByLeaveRequestId.mockResolvedValue([current]);

    await service.reverseApprovedLeave(profileId, '660000000000000000000030', { session: { id: 'session' } });

    expect(repository.updateLeaveProjection).toHaveBeenCalledWith(
      current._id,
      expect.objectContaining({
        status: 'UNPAID_LEAVE',
        workDayValue: 0,
        calculationReason: 'APPROVED_LEAVE',
        checkInAt: current.checkInAt,
        manualAdjustments: current.manualAdjustments,
        leaveSegments: [expect.objectContaining({ requestId: '660000000000000000000036' })],
      }),
      expect.any(Object),
    );
    expect(repository.removeById).not.toHaveBeenCalled();
  });

  test('removes a pure leave projection when its linked request is reversed', async () => {
    repository.findByLeaveRequestId.mockResolvedValue([{
      _id: '660000000000000000000035',
      profileId,
      workDateKey: '2026-07-18',
      status: 'PAID_LEAVE',
      source: 'LEAVE_RECONCILIATION',
      checkInAt: null,
      checkOutAt: null,
      manualAdjustments: [],
      leaveSegments: [{
        requestId: '660000000000000000000030',
        portion: 'FULL_DAY',
        units: 2,
        attendanceStatus: 'PAID_LEAVE',
      }],
    }]);

    await service.reverseApprovedLeave(profileId, '660000000000000000000030', { session: { id: 'session' } });

    expect(repository.removeById).toHaveBeenCalledWith(
      '660000000000000000000035',
      { session: { id: 'session' } },
    );
  });

  test('builds a scoped month matrix with explicit cells for days without attendance', async () => {
    const manager = {
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: profile.teamId, permissions: ['HR_ATTENDANCE:READ'] }],
    };
    profileRepository.listIds.mockResolvedValue([profileId]);
    profileRepository.list.mockResolvedValue({ items: [profile], pagination: { page: 1, limit: 20, total: 1 } });
    repository.listByProfileIdsAndDateRange.mockResolvedValue([{
      _id: '660000000000000000000040',
      profileId,
      workDateKey: '2026-07-18',
      status: 'PRESENT',
      workDayValue: 1,
      scheduleSnapshot: savedScheduleSnapshot(),
    }]);
    scheduleRepository.listAssignmentsEffectiveForProfiles.mockResolvedValue([{
      profileId,
      shiftId: '660000000000000000000007',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      status: 'ACTIVE',
    }]);
    scheduleRepository.findShiftsByIds.mockResolvedValue([{
      _id: '660000000000000000000007',
      code: 'DAY',
      name: 'Day',
      startTime: '08:00',
      endTime: '17:00',
      workdays: [1, 2, 3, 4, 5],
      status: 'ACTIVE',
    }]);
    repository.summarizeByProfileIdsAndDateRange.mockResolvedValue({
      totalRecords: 1,
      statusCounts: { PRESENT: 1 },
      manualAdjustmentCount: 0,
    });
    overtimeRepository.countApprovedByProfileIdsAndDateRange.mockResolvedValue(0);

    const result = await service.listMonthMatrix({ year: 2026, month: 7, page: 1, limit: 20 }, manager);

    expect(profileRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      scopeFilters: [{ teamId: profile.teamId }],
    }));
    expect(repository.listByProfileIdsAndDateRange).toHaveBeenCalledWith(
      [profileId], '2026-07-01', '2026-07-31', expect.any(Object),
    );
    expect(scheduleRepository.listAssignmentsEffectiveForProfiles).toHaveBeenCalledWith(
      [profileId], '2026-07-01', '2026-07-31', { shiftId: undefined },
    );
    expect(result.items[0].cells).toHaveLength(31);
    expect(result.items[0].cells.find((cell) => cell.dateKey === '2026-07-18')).toMatchObject({ status: 'PRESENT' });
    expect(result.items[0].cells.find((cell) => cell.dateKey === '2026-07-01')).toMatchObject({
      emptyReason: 'NO_RECORD', plannedShift: { name: 'Day', startTime: '08:00' },
    });
  });

  test('filters profiles before matrix pagination and returns month-wide card counts', async () => {
    const matchingProfileId = '660000000000000000000041';
    const matchingProfile = { ...profile, _id: matchingProfileId, employeeCode: 'J2543' };
    const manager = { permissions: ['HR_ATTENDANCE:READ'], scopes: [] };
    profileRepository.listIds.mockResolvedValue([profileId, matchingProfileId]);
    repository.listMatchingProfileIdsByDateRange.mockResolvedValue([matchingProfileId]);
    profileRepository.list.mockResolvedValue({
      items: [matchingProfile],
      pagination: { page: 1, limit: 8, total: 1 },
    });
    repository.listByProfileIdsAndDateRange.mockResolvedValue([]);
    repository.summarizeByProfileIdsAndDateRange.mockResolvedValue({
      statusCounts: { ERROR: 3, PAID_LEAVE: 4 },
      manualAdjustmentCount: 2,
    });
    overtimeRepository.countApprovedByProfileIdsAndDateRange.mockResolvedValue(5);
    scheduleRepository.listAssignmentsEffectiveForProfiles.mockResolvedValue([]);
    scheduleRepository.findShiftsByIds.mockResolvedValue([]);

    const result = await service.listMonthMatrix({
      year: 2026,
      month: 7,
      exceptionsOnly: true,
      page: 1,
      limit: 8,
    }, manager);

    expect(profileRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      profileIds: [matchingProfileId],
      page: 1,
      limit: 8,
    }));
    expect(result.summary).toEqual(expect.objectContaining({
      statusCounts: expect.objectContaining({ ERROR: 3, PAID_LEAVE: 4 }),
      approvedOvertimeCount: 5,
      manualAdjustmentCount: 2,
    }));
  });

  it('creates manual attendance with fallback schedule snapshot when employee has no schedule assignment', async () => {
    const adminAuth = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    profileRepository.findById.mockResolvedValue(profile);
    profileRepository.findByAccountId.mockResolvedValue({ fullName: 'HR Admin' });
    repository.findByProfileAndWorkDate.mockResolvedValue(null);
    resolver.resolveWorkContext.mockResolvedValue({ status: 'SCHEDULE_UNRESOLVED' });

    repository.createDaily.mockImplementation(async (doc) => ({
      ...doc,
      _id: '660000000000000000000099',
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const result = await service.createManualAttendance({
      profileId,
      workDateKey: '2026-11-20',
      status: 'PRESENT',
      workDayValue: 1,
      checkInAt: '2026-11-20T01:30:00.000Z',
      checkOutAt: '2026-11-20T10:30:00.000Z',
      reason: 'Máy lỗi',
    }, adminAuth);

    expect(result).toBeDefined();
    expect(result.profileId).toBe(profileId);
    expect(result.status).toBe('PRESENT');
    expect(result.workDayValue).toBe(1);
    expect(repository.createDaily).toHaveBeenCalledWith(expect.objectContaining({
      profileId,
      workDateKey: '2026-11-20',
      status: 'PRESENT',
      workDayValue: 1,
      isManualEdited: true,
      scheduleSnapshot: expect.objectContaining({
        calendarStatus: 'WORKING_DAY',
        timezone: expect.any(String),
      }),
    }));
  });

  test('deducts annual leave units atomically when manual attendance sets PAID_LEAVE with deductAnnualLeave', async () => {
    const adminAuth = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    const session = {
      withTransaction: jest.fn(async (work) => work()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    mongoose.startSession.mockResolvedValue(session);
    const current = {
      _id: '660000000000000000000081',
      profileId,
      workDateKey: '2026-12-19',
      status: 'ABSENT',
      workDayValue: 0,
      checkInAt: null,
      checkOutAt: null,
      source: 'MANAGED',
      manualAnnualLeaveUnits: 0,
      leaveSegments: [],
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-12-19T01:00:00.000Z'),
        plannedEndAt: new Date('2026-12-19T10:30:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:30', durationMinutes: 570, breakMinutes: 90 },
      },
      updatedAt: new Date('2026-12-20T00:00:00.000Z'),
    };
    repository.findById.mockResolvedValue(current);
    repository.appendAdjustment.mockImplementation(async (_id, _updatedAt, patch) => ({
      ...current,
      ...patch,
    }));
    leaveRepository.consumeBalanceUnits.mockResolvedValue({ modifiedCount: 1 });

    const result = await service.adjustAttendance(current._id, {
      status: 'PAID_LEAVE',
      workDayValue: 1,
      deductAnnualLeave: true,
      reason: 'Nghỉ phép đã báo leader',
    }, adminAuth);

    expect(result.status).toBe('PAID_LEAVE');
    expect(result.manualAnnualLeaveUnits).toBe(2);
    expect(leaveRepository.consumeBalanceUnits).toHaveBeenCalledWith(
      profileId,
      2026,
      'ANNUAL',
      2,
      expect.objectContaining({ action: 'CONSUME', units: 2 }),
      { session },
    );
  });

  test('refunds manual annual leave units when PAID_LEAVE is changed back to another status', async () => {
    const adminAuth = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    const session = {
      withTransaction: jest.fn(async (work) => work()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    mongoose.startSession.mockResolvedValue(session);
    const current = {
      _id: '660000000000000000000082',
      profileId,
      workDateKey: '2026-12-19',
      status: 'PAID_LEAVE',
      workDayValue: 1,
      checkInAt: null,
      checkOutAt: null,
      source: 'MANAGED',
      manualAnnualLeaveUnits: 2,
      leaveSegments: [],
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-12-19T01:00:00.000Z'),
        plannedEndAt: new Date('2026-12-19T10:30:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:30', durationMinutes: 570, breakMinutes: 90 },
      },
      updatedAt: new Date('2026-12-20T00:00:00.000Z'),
    };
    repository.findById.mockResolvedValue(current);
    repository.appendAdjustment.mockImplementation(async (_id, _updatedAt, patch) => ({
      ...current,
      ...patch,
    }));
    leaveRepository.refundBalanceUnits.mockResolvedValue({ modifiedCount: 1 });

    const result = await service.adjustAttendance(current._id, {
      status: 'UNPAID_LEAVE',
      workDayValue: 0,
      reason: 'Đổi sang nghỉ không lương',
    }, adminAuth);

    expect(result.status).toBe('UNPAID_LEAVE');
    expect(result.manualAnnualLeaveUnits).toBe(0);
    expect(leaveRepository.refundBalanceUnits).toHaveBeenCalledWith(
      profileId,
      2026,
      'ANNUAL',
      2,
      expect.objectContaining({ action: 'REFUND', units: 2 }),
      { session },
    );
  });

  test('rejects manual PAID_LEAVE deduction when annual leave balance is insufficient', async () => {
    const adminAuth = { accountId, permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] };
    const session = {
      withTransaction: jest.fn(async (work) => work()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    mongoose.startSession.mockResolvedValue(session);
    const current = {
      _id: '660000000000000000000083',
      profileId,
      workDateKey: '2026-12-19',
      status: 'ABSENT',
      workDayValue: 0,
      checkInAt: null,
      checkOutAt: null,
      source: 'MANAGED',
      manualAnnualLeaveUnits: 0,
      leaveSegments: [],
      scheduleSnapshot: {
        departmentId: '660000000000000000000003',
        teamId: '660000000000000000000004',
        timezone: 'Asia/Ho_Chi_Minh',
        plannedStartAt: new Date('2026-12-19T01:00:00.000Z'),
        plannedEndAt: new Date('2026-12-19T10:30:00.000Z'),
        shift: { startTime: '08:00', endTime: '17:30', durationMinutes: 570, breakMinutes: 90 },
      },
      updatedAt: new Date('2026-12-20T00:00:00.000Z'),
    };
    repository.findById.mockResolvedValue(current);
    repository.appendAdjustment.mockImplementation(async (_id, _updatedAt, patch) => ({
      ...current,
      ...patch,
    }));
    leaveRepository.consumeBalanceUnits.mockResolvedValue({ modifiedCount: 0 });

    await expect(service.adjustAttendance(current._id, {
      status: 'PAID_LEAVE',
      workDayValue: 1,
      deductAnnualLeave: true,
      reason: 'Nghỉ phép',
    }, adminAuth)).rejects.toMatchObject({ code: 'CONFLICT_ERROR', message: 'Insufficient leave balance' });
  });
});
