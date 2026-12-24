jest.mock('../../../src/modules/auth/public', () => ({}));
jest.mock('../../../src/modules/hr/repositories/employeeProfile.repository', () => ({}));
jest.mock('../../../src/modules/hr/repositories/attendance.repository', () => ({}));
jest.mock('../../../src/modules/hr/services/scheduleResolver.service', () => ({}));
jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn().mockResolvedValue({ id: 'audit-1' }),
}));

const { createHash } = require('node:crypto');
const auditPublic = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/hr/services/attendance.service');
const { importDevicePunches } = require('../../../src/modules/integration/sqlAttendance/services/deviceAttendanceImport.service');

beforeEach(() => jest.clearAllMocks());

function inMemoryDependencies() {
  const records = new Map();
  const batches = new Map();
  const profile = { _id: '660000000000000000000001', employeeCode: 'J2501' };
  return {
    records,
    batches,
    profileRepository: {
      findByEmployeeCode: async (employeeCode) => (employeeCode === profile.employeeCode ? profile : null),
    },
    attendanceRepository: {
      findByProfileAndWorkDate: async (profileId, dateKey) => records.get(`${profileId}:${dateKey}`) || null,
      createDaily: async (payload) => {
        const record = { _id: '660000000000000000000010', ...payload };
        records.set(`${payload.profileId}:${payload.workDateKey}`, record);
        return record;
      },
      updateImportIfUnchanged: async (id, _updatedAt, patch) => {
        const entry = [...records.entries()].find(([, record]) => record._id === id);
        const updated = { ...entry[1], ...patch };
        records.set(entry[0], updated);
        return updated;
      },
    },
    scheduleResolver: {
      resolveWorkContext: async ({ workDateKey }) => ({
        status: 'WORKING_DAY', isWorkingDay: true, workDateKey,
        profile: {}, assignment: null,
        workLocation: { id: '660000000000000000000006', timezone: 'Asia/Ho_Chi_Minh' },
        shift: {
          id: '660000000000000000000007', startTime: '08:00', endTime: '17:30',
          breakMinutes: 90, graceMinutes: 0, durationMinutes: 570, isOvernight: false,
        },
        calendarOverride: null, holiday: null, isRotationOff: false,
      }),
    },
    calendarPolicyService: {
      resolveCalendarPolicy: async () => ({
        isSunday: false,
        isRotationOff: false,
        holiday: null,
        scheduleSnapshot: {
          status: 'WORKING_DAY',
          profile: {},
          workLocation: { id: '660000000000000000000006', timezone: 'Asia/Ho_Chi_Minh' },
          shift: {
            id: '660000000000000000000007',
            startTime: '08:00',
            endTime: '17:30',
            breakMinutes: 90,
            graceMinutes: 0,
            durationMinutes: 570,
            isOvernight: false,
          },
        },
      }),
    },
    batchRepository: {
      claim: async (id, punchCount) => {
        const current = batches.get(id);
        if (current && current.status !== 'FAILED') return { acquired: false, batch: current };
        const batch = { sourceBatchId: id, status: 'PROCESSING', punchCount };
        batches.set(id, batch);
        return { acquired: true, batch };
      },
      complete: async (id, result) => batches.set(id, { ...batches.get(id), status: 'COMPLETED', result }),
      fail: async (id, result) => batches.set(id, { ...batches.get(id), status: 'FAILED', result }),
    },
  };
}

test('a completed source batch persists one day and replays as unchanged punches', async () => {
  const dependencies = inMemoryDependencies();
  const payload = {
    sourceBatchId: 'sql:2026-07-18:1-2',
    punches: [
      { sourceId: '1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' },
      { sourceId: '2', employeeCode: 'J2501', occurredAt: '2026-07-18T10:30:00.000Z' },
    ],
  };

  await expect(service.importAttendancePunches(payload, dependencies)).resolves.toEqual({
    inserted: 2, updated: 0, unchanged: 0, failed: 0,
  });
  await expect(service.importAttendancePunches(payload, dependencies)).resolves.toEqual({
    inserted: 0, updated: 0, unchanged: 2, failed: 0,
  });

  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({ status: 'PRESENT', workDayValue: 1, calculationReason: 'SWIPE' }),
  ]);
  expect(auditPublic.record).toHaveBeenCalledTimes(1);
  expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
    actorType: 'SYSTEM',
    action: 'HR_ATTENDANCE_IMPORTED',
    entityType: 'HR_ATTENDANCE_IMPORT_BATCH',
    entityId: payload.sourceBatchId,
    source: 'IMPORT',
    metadata: { inserted: 2, updated: 0, unchanged: 0, failed: 0 },
  }), {});
});

test.each([
  ['08:00–11:30', '01:00:00', '04:30:00', 'HALF_DAY', 0.4375, 210, 0, 0],
  ['08:01–11:30', '01:01:00', '04:30:00', 'HALF_DAY', 0.4354, 209, 1, 0],
  ['08:00–12:00', '01:00:00', '05:00:00', 'HALF_DAY', 0.4375, 210, 0, 0],
  ['12:55–17:30', '05:55:00', '10:30:00', 'HALF_DAY', 0.5625, 270, 0, 0],
  ['13:00–17:30', '06:00:00', '10:30:00', 'HALF_DAY', 0.5625, 270, 0, 0],
  ['13:02–17:20', '06:02:00', '10:20:00', 'HALF_DAY', 0.5375, 258, 2, 10],
  ['13:30–21:30', '06:30:00', '14:30:00', 'HALF_DAY', 0.5625, 480, 30, 0],
  ['08:00–17:30', '01:00:00', '10:30:00', 'PRESENT', 1, 480, 0, 0],
  ['08:07:21–17:17:13', '01:07:21', '10:17:13', 'PRESENT', 0.9563, 459, 7, 12],
  ['08:04:14–17:34:13', '01:04:14', '10:34:13', 'PRESENT', 0.9979, 479, 4, 0],
  ['08:04:19–17:34:19', '01:04:19', '10:34:19', 'PRESENT', 1, 480, 4, 0],
  ['08:04:19–17:36:27', '01:04:19', '10:36:27', 'PRESENT', 1, 482, 4, 0],
])('imports the office shift window %s with the correct hours and workday value', async (
  _window, utcIn, utcOut, status, workDayValue, workedMinutes, lateMinutes, earlyLeaveMinutes,
) => {
  const dependencies = inMemoryDependencies();
  await service.importAttendancePunches({
    sourceBatchId: 'office-shift',
    punches: [
      { sourceId: '1', employeeCode: 'J2501', occurredAt: `2026-07-18T${utcIn}.000Z` },
      { sourceId: '2', employeeCode: 'J2501', occurredAt: `2026-07-18T${utcOut}.000Z` },
    ],
  }, dependencies);

  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({ status, workDayValue, workedMinutes, lateMinutes, earlyLeaveMinutes }),
  ]);
});

test.each([
  ['AFTERNOON', '01:00', '04:30', 210],
  ['MORNING', '06:00', '10:30', 270],
])('credits the worked office session and paid leave in the %s session', async (portion, utcIn, utcOut, workedMinutes) => {
  const dependencies = inMemoryDependencies();
  const workDateKey = '2026-07-18';
  dependencies.records.set(`660000000000000000000001:${workDateKey}`, {
    _id: '660000000000000000000010',
    leaveSegments: [{ portion, units: 1, attendanceStatus: 'PAID_LEAVE' }],
  });
  await service.importAttendancePunches({
    sourceBatchId: 'office-half-day-leave',
    punches: [
      { sourceId: '1', employeeCode: 'J2501', occurredAt: `${workDateKey}T${utcIn}:00.000Z` },
      { sourceId: '2', employeeCode: 'J2501', occurredAt: `${workDateKey}T${utcOut}:00.000Z` },
    ],
  }, dependencies);

  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({ status: 'PAID_LEAVE', workDayValue: 1, workedMinutes, lateMinutes: 0, earlyLeaveMinutes: 0 }),
  ]);
});

test('resyncing device punches recalculates the previous office shift sessions once', async () => {
  const dependencies = inMemoryDependencies();
  const punches = [
    { employeeCode: 'J2501', occurredAt: '2026-12-12T06:00:00.000Z' },
    { employeeCode: 'J2501', occurredAt: '2026-12-12T10:30:00.000Z' },
  ];
  const signature = punches.map(({ employeeCode, occurredAt }) => `${employeeCode}:${occurredAt}`).join('|');
  const previousBatchId = `device-attendance:v3:${createHash('sha256').update(signature).digest('hex')}`;
  await service.importAttendancePunches({
    sourceBatchId: previousBatchId,
    punches: punches.map((punch, index) => ({ ...punch, sourceId: String(index) })),
  }, dependencies);
  const [previous] = dependencies.records.values();
  Object.assign(previous, { workedMinutes: 240, workDayValue: 0.5, lateMinutes: 300 });

  const hrPort = { importAttendancePunches: (payload) => service.importAttendancePunches(payload, dependencies) };
  await expect(importDevicePunches(punches, { hrPort })).resolves.toMatchObject({ inserted: 0, updated: 2 });
  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({ _id: previous._id, status: 'HALF_DAY', lateMinutes: 0, workedMinutes: 270, workDayValue: 0.5625 }),
  ]);
  await expect(importDevicePunches(punches, { hrPort })).resolves.toMatchObject({ updated: 0, unchanged: 2 });
});

test('later pages extend the saved day instead of replacing its earlier punch', async () => {
  const dependencies = inMemoryDependencies();

  await service.importAttendancePunches({
    sourceBatchId: 'sql:morning',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }],
  }, dependencies);
  await service.importAttendancePunches({
    sourceBatchId: 'sql:evening',
    punches: [{ sourceId: 'event-2', employeeCode: 'J2501', occurredAt: '2026-07-18T10:30:00.000Z' }],
  }, dependencies);

  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({
      checkInAt: new Date('2026-07-18T01:00:00.000Z'),
      checkOutAt: new Date('2026-07-18T10:30:00.000Z'),
      status: 'PRESENT',
      workDayValue: 1,
      calculationReason: 'SWIPE',
      sourceBatchIds: ['sql:morning', 'sql:evening'],
    }),
  ]);
});

test('uses the canonical holiday decision when importing punches', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.scheduleResolver.resolveWorkContext = async ({ workDateKey }) => ({
      status: 'HOLIDAY', isWorkingDay: false, workDateKey,
      profile: {},
      workLocation: { id: '660000000000000000000006', timezone: 'Asia/Ho_Chi_Minh' },
      shift: {
        id: '660000000000000000000007', startTime: '08:00', endTime: '17:30',
        breakMinutes: 90, graceMinutes: 0, durationMinutes: 570, isOvernight: false,
      },
      calendarOverride: null,
      holiday: { id: 'holiday-1', holidayType: 'PUBLIC_HOLIDAY', isWorkDay: false },
      isRotationOff: false,
  });

  await service.importAttendancePunches({
    sourceBatchId: 'sql:holiday',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }],
  }, dependencies);

  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({ status: 'HOLIDAY', workDayValue: 1 }),
  ]);
});

test('rejects an import batch already being processed', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.batchRepository = {
    claim: jest.fn().mockResolvedValue({ acquired: false, batch: { status: 'PROCESSING' } }),
  };

  await expect(service.importAttendancePunches({
    sourceBatchId: 'sql:processing',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }],
  }, dependencies)).rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
  expect(dependencies.records.size).toBe(0);
});

test('replays a completed import without attendance writes or another audit', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.batchRepository = {
    claim: jest.fn().mockResolvedValue({ acquired: false, batch: { status: 'COMPLETED' } }),
  };

  await expect(service.importAttendancePunches({
    sourceBatchId: 'sql:completed',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }],
  }, dependencies)).resolves.toEqual({ inserted: 0, updated: 0, unchanged: 1, failed: 0 });
  expect(dependencies.records.size).toBe(0);
  expect(auditPublic.record).not.toHaveBeenCalled();
});

test('groups after-midnight punches into the preceding overnight work date', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.scheduleResolver = {
    resolveWorkContext: jest.fn(async ({ workDateKey }) => (workDateKey === '2026-08-10' ? {
      status: 'WORKING_DAY', isWorkingDay: true, workDateKey,
      profile: {}, assignment: { id: '660000000000000000000008' },
      workLocation: { id: '660000000000000000000006', timezone: 'Asia/Ho_Chi_Minh' },
      shift: {
        id: '660000000000000000000007', startTime: '22:00', endTime: '06:00',
        breakMinutes: 0, graceMinutes: 0, durationMinutes: 480, isOvernight: true,
      },
      calendarOverride: null, holiday: null, isRotationOff: false,
    } : { status: 'SCHEDULE_UNRESOLVED', workDateKey })),
  };

  const result = await service.importAttendancePunches({
    sourceBatchId: 'sql:overnight',
    punches: [
      { sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-08-10T15:05:00.000Z' },
      { sourceId: 'event-2', employeeCode: 'J2501', occurredAt: '2026-08-10T22:55:00.000Z' },
    ],
  }, dependencies);

  expect(result).toEqual({ inserted: 2, updated: 0, unchanged: 0, failed: 0 });
  expect([...dependencies.records.values()]).toEqual([
    expect.objectContaining({
      workDateKey: '2026-08-10',
      checkInAt: new Date('2026-08-10T15:05:00.000Z'),
      checkOutAt: new Date('2026-08-10T22:55:00.000Z'),
    }),
  ]);
});

test('counts an unresolved schedule as failed without creating attendance', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.scheduleResolver = {
    resolveWorkContext: jest.fn().mockResolvedValue({ status: 'SCHEDULE_UNRESOLVED' }),
  };

  await expect(service.importAttendancePunches({
    sourceBatchId: 'sql:unresolved',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-08-10T15:05:00.000Z' }],
  }, dependencies)).resolves.toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 1 });
  expect(dependencies.records.size).toBe(0);
});

test('marks a malformed punch failed instead of leaving its batch processing', async () => {
  const dependencies = inMemoryDependencies();

  await expect(service.importAttendancePunches({
    sourceBatchId: 'sql:malformed',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: 'not-a-date' }],
  }, dependencies)).resolves.toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 1 });
  expect(dependencies.batches.get('sql:malformed')).toMatchObject({ status: 'FAILED' });
});

test('replayed punch in another batch does not create a checkout', async () => {
  const dependencies = inMemoryDependencies();
  const punch = { sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' };
  await service.importAttendancePunches({ sourceBatchId: 'first', punches: [punch] }, dependencies);
  await service.importAttendancePunches({ sourceBatchId: 'different-page', punches: [punch] }, dependencies);
  expect([...dependencies.records.values()][0]).toEqual(expect.objectContaining({
    checkInAt: new Date('2026-07-18T01:00:00.000Z'), checkOutAt: null,
  }));
});

test('concurrent attendance changes fail the batch for retry', async () => {
  const dependencies = inMemoryDependencies();
  const punch = { sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' };
  await service.importAttendancePunches({ sourceBatchId: 'original', punches: [punch] }, dependencies);
  dependencies.attendanceRepository.updateImportIfUnchanged = async () => null;
  const result = await service.importAttendancePunches({ sourceBatchId: 'concurrent', punches: [punch] }, dependencies);
  expect(result.failed).toBe(1);
  expect(dependencies.batches.get('concurrent').status).toBe('FAILED');
});

test('device import stops if it no longer owns the batch lease', async () => {
  const dependencies = inMemoryDependencies();
  const originalClaim = dependencies.batchRepository.claim;
  dependencies.batchRepository.claim = async (...args) => ({ ...(await originalClaim(...args)), token: 'owner-a' });
  dependencies.batchRepository.renew = async () => false;
  await expect(service.importAttendancePunches({
    sourceBatchId: 'device-attendance:lease',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }],
  }, dependencies)).rejects.toMatchObject({ statusCode: 409 });
  expect(dependencies.records.size).toBe(0);
});

test('device imports report employee codes with missing profiles or schedules', async () => {
  const dependencies = inMemoryDependencies();
  dependencies.scheduleResolver.resolveWorkContext = async () => ({ status: 'SCHEDULE_UNRESOLVED' });
  const result = await service.importAttendancePunches({
    sourceBatchId: 'device-attendance:unmatched', includeFailureDetails: true,
    punches: [
      { sourceId: 'missing', employeeCode: 'J9999', occurredAt: '2026-12-09T00:00:00Z' },
      { sourceId: 'no-schedule', employeeCode: 'J2501', occurredAt: '2026-12-09T00:00:00Z' },
    ],
  }, dependencies);
  expect(result.failed).toBe(2);
  expect(result.failures).toEqual(expect.arrayContaining([
    { employeeCode: 'J9999', reason: 'PROFILE_NOT_FOUND' },
    { employeeCode: 'J2501', reason: 'SCHEDULE_UNRESOLVED' },
  ]));
});

test('delayed morning machine punch merged with web check-in keeps earlier checkInAt and null checkOutAt', async () => {
  const dependencies = inMemoryDependencies();
  const workDateKey = '2026-07-18';
  dependencies.records.set(`660000000000000000000001:${workDateKey}`, {
    _id: '660000000000000000000010',
    profileId: '660000000000000000000001',
    workDateKey,
    checkInAt: new Date('2026-07-18T01:05:00.000Z'), // 08:05 Asia/Ho_Chi_Minh
    checkOutAt: null,
    source: 'SELF_SERVICE',
  });

  await service.importAttendancePunches({
    sourceBatchId: 'sql:delayed-morning',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }], // 08:00
  }, dependencies);

  expect([...dependencies.records.values()][0]).toEqual(expect.objectContaining({
    checkInAt: new Date('2026-07-18T01:00:00.000Z'),
    checkOutAt: null,
    status: 'ERROR',
    lateMinutes: 0,
  }));
});

test('delayed morning machine punch merged with web check-in and web check-out preserves full day', async () => {
  const dependencies = inMemoryDependencies();
  const workDateKey = '2026-07-18';
  dependencies.records.set(`660000000000000000000001:${workDateKey}`, {
    _id: '660000000000000000000010',
    profileId: '660000000000000000000001',
    workDateKey,
    checkInAt: new Date('2026-07-18T01:05:00.000Z'), // 08:05
    checkOutAt: new Date('2026-07-18T10:30:00.000Z'), // 17:30
    source: 'SELF_SERVICE',
  });

  await service.importAttendancePunches({
    sourceBatchId: 'sql:delayed-morning-with-web-out',
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T01:00:00.000Z' }], // 08:00
  }, dependencies);

  expect([...dependencies.records.values()][0]).toEqual(expect.objectContaining({
    checkInAt: new Date('2026-07-18T01:00:00.000Z'),
    checkOutAt: new Date('2026-07-18T10:30:00.000Z'),
    status: 'PRESENT',
    workDayValue: 1,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
  }));
});

test.each([
  ['08:10 (near 08:00 check-in)', '01:10:00', 'checkIn', 10, 0],
  ['11:25 (near 11:30 morning check-out)', '04:25:00', 'checkOut', 0, 5],
  ['13:05 (near 13:00 afternoon check-in)', '06:05:00', 'checkIn', 5, 0],
  ['17:20 (near 17:30 evening check-out)', '10:20:00', 'checkOut', 0, 10],
])('classifies single punch %s by nearest shift anchor', async (_label, utcTime, slot, lateMinutes, earlyLeaveMinutes) => {
  const dependencies = inMemoryDependencies();
  const occurredAt = `2026-07-18T${utcTime}.000Z`;

  await service.importAttendancePunches({
    sourceBatchId: `sql:single:${utcTime}`,
    punches: [{ sourceId: 'event-1', employeeCode: 'J2501', occurredAt }],
  }, dependencies);

  const [record] = dependencies.records.values();
  expect(record).toEqual(expect.objectContaining({
    checkInAt: slot === 'checkIn' ? new Date(occurredAt) : null,
    checkOutAt: slot === 'checkOut' ? new Date(occurredAt) : null,
    status: 'ERROR',
    workDayValue: 0,
    lateMinutes,
    earlyLeaveMinutes,
  }));
});

test('double-tap evening punches within 30 minutes keep latest checkOutAt and null checkInAt', async () => {
  const dependencies = inMemoryDependencies();

  await service.importAttendancePunches({
    sourceBatchId: 'sql:evening-double-tap',
    punches: [
      { sourceId: 'event-1', employeeCode: 'J2501', occurredAt: '2026-07-18T10:28:00.000Z' }, // 17:28
      { sourceId: 'event-2', employeeCode: 'J2501', occurredAt: '2026-07-18T10:31:00.000Z' }, // 17:31
    ],
  }, dependencies);

  expect([...dependencies.records.values()][0]).toEqual(expect.objectContaining({
    checkInAt: null,
    checkOutAt: new Date('2026-07-18T10:31:00.000Z'),
    status: 'ERROR',
    earlyLeaveMinutes: 0,
  }));
});
