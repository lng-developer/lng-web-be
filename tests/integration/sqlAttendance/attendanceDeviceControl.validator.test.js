const validators = require('../../../src/modules/integration/sqlAttendance/validators/attendanceDeviceControl.validator');

test('manual date validation accepts history and rejects impossible or reversed ranges', () => {
  const next = jest.fn();
  validators.validateManual({ body: { fromDate: '2020-01-01', toDate: '2020-01-31' } }, {}, next);
  expect(next).toHaveBeenCalledWith();
  for (const body of [{ fromDate: '2020-02-30', toDate: '2020-03-01' }, { fromDate: '2020-03-02', toDate: '2020-03-01' }]) {
    next.mockClear(); validators.validateManual({ body }, {}, next); expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 400 });
  }
});

test('schedule validation accepts a Vietnam local time and rejects invalid time', () => {
  const next = jest.fn();
  validators.validateSchedule({ body: { enabled: true, time: '22:00' } }, {}, next);
  expect(next).toHaveBeenCalledWith();
  next.mockClear(); validators.validateSchedule({ body: { enabled: true, time: '25:00' } }, {}, next);
  expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 400 });
});
