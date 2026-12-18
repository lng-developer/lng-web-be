const { transactionWindow } = require('../services/transactionScheduleWindow');

test('backfills all thirty days in consecutive chunks and then rescans three days with a 30-day deferred lookback', () => {
  const now = new Date('2026-09-17T10:00:00Z');
  const schedule = {};
  for (const expected of [
    { dateFrom: '2026-08-18', dateTo: '2026-08-24' },
    { dateFrom: '2026-08-25', dateTo: '2026-08-31' },
    { dateFrom: '2026-09-01', dateTo: '2026-09-07' },
    { dateFrom: '2026-09-08', dateTo: '2026-09-14' },
    { dateFrom: '2026-09-14', dateTo: '2026-09-16', deferredDateFrom: '2026-08-18' },
    { dateFrom: '2026-09-14', dateTo: '2026-09-16', deferredDateFrom: '2026-08-18' },
  ]) {
    expect(transactionWindow(schedule, now)).toEqual(expected);
    schedule.lastSuccessfulDate = expected.dateTo;
  }
});

test('uses UTC+7 yesterday even before UTC midnight', () => {
  expect(transactionWindow({ lastSuccessfulDate: '2026-09-15' }, new Date('2026-09-16T18:00:00Z')))
    .toEqual({ dateFrom: '2026-09-14', dateTo: '2026-09-16', deferredDateFrom: '2026-08-18' });
});

test('retries the same initial chunk after a failure across midnight', () => {
  expect(transactionWindow({ backfillStartDate: '2026-08-18' }, new Date('2026-09-18T10:00:00Z')))
    .toEqual({ dateFrom: '2026-08-18', dateTo: '2026-08-24' });
});
