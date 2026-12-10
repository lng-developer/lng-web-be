const { authenticateDevice, validateDevicePunches } = require('../../../src/modules/integration/sqlAttendance/validators/deviceAttendance.validator');
const { importDevicePunches } = require('../../../src/modules/integration/sqlAttendance/services/deviceAttendanceImport.service');

const punch = { employeeCode: 'J2508', occurredAt: '2026-12-09T01:00:00.000Z' };

afterEach(() => { delete process.env.DEVICE_ATTENDANCE_TOKEN; jest.useRealTimers(); });

test('requires a configured, matching device token', () => {
  const next = jest.fn();
  authenticateDevice({ get: () => '' }, {}, next);
  expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401 });
  process.env.DEVICE_ATTENDANCE_TOKEN = 'x'.repeat(40);
  next.mockClear();
  authenticateDevice({ get: () => 'x'.repeat(40) }, {}, next);
  expect(next).toHaveBeenCalledWith();
});

test('validates dates, codes, and duplicate events', () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-10T00:00:00Z'));
  const next = jest.fn();
  validateDevicePunches({ body: { punches: [punch] } }, {}, next);
  expect(next).toHaveBeenCalledWith();
  for (const punches of [[punch, punch], [{ ...punch, occurredAt: '2026-02-30T01:00:00.000Z' }], [{ ...punch, employeeCode: 'bad' }]]) {
    next.mockClear();
    validateDevicePunches({ body: { punches } }, {}, next);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 400 });
  }
});

test('uses deterministic batches and reports import failures', async () => {
  const importAttendancePunches = jest.fn().mockResolvedValue({ failed: 0 });
  const hrPort = { importAttendancePunches };
  const second = { employeeCode: 'J2509', occurredAt: '2026-12-09T01:01:00.000Z' };
  await importDevicePunches([punch, second], { hrPort });
  await importDevicePunches([second, punch], { hrPort });
  expect(importAttendancePunches.mock.calls[0][0].sourceBatchId).toBe(importAttendancePunches.mock.calls[1][0].sourceBatchId);
  importAttendancePunches.mockResolvedValue({ failed: 1 });
  await expect(importDevicePunches([punch], { hrPort })).rejects.toMatchObject({ statusCode: 409 });
});

test('skips unmapped employees but still fails on other import errors', async () => {
  const missing = { employeeCode: 'J2508', reason: 'PROFILE_NOT_FOUND' };
  const hrPort = { importAttendancePunches: jest.fn() };
  hrPort.importAttendancePunches.mockResolvedValueOnce({ updated: 1, failed: 2, failures: [missing] });
  await expect(importDevicePunches([punch], { hrPort })).resolves.toEqual({
    updated: 1, failed: 0, skipped: 2, failures: [missing],
  });
  hrPort.importAttendancePunches.mockResolvedValueOnce({
    failed: 2, failures: [missing, { employeeCode: 'J2509', reason: 'SCHEDULE_UNRESOLVED' }],
  });
  await expect(importDevicePunches([punch], { hrPort })).rejects.toMatchObject({ statusCode: 409 });
});
