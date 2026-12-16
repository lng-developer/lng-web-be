const {
  baseReportQuerySchema,
  dashboardQuerySchema,
  financeOrderProfitabilityQuerySchema,
  financeReportQuerySchema,
  productSalesQuerySchema,
  validate,
} = require('../../../src/modules/report/validators/report.validator');

test.each([dashboardQuerySchema, financeReportQuerySchema, productSalesQuerySchema])(
  'defaults calendar filters to the full Amazon day %#', schema => {
    const result = validate(schema, { dateFrom: '2026-03-08', dateTo: '2026-03-08' });
    expect(result.details).toBeUndefined();
    expect(result.value).toMatchObject({
      timeZone: 'America/Los_Angeles',
      dateFrom: new Date('2026-03-08T08:00:00.000Z'),
      dateTo: new Date('2026-03-09T06:59:59.999Z'),
    });
  },
);

test.each([
  ['finance', financeReportQuerySchema, {}],
  ['product sales', productSalesQuerySchema, { month: '2026-11' }],
])('%s accepts supported report calendars and rejects an unknown time zone', (_name, schema, query) => {
  expect(validate(schema, { ...query, timeZone: 'America/Los_Angeles' }).value.timeZone).toBe('America/Los_Angeles');
  expect(validate(schema, { ...query, timeZone: 'Asia/Ho_Chi_Minh' }).value.timeZone).toBe('Asia/Ho_Chi_Minh');
  expect(validate(schema, { ...query, timeZone: 'America/Unknown' }).details).toEqual([
    expect.objectContaining({ path: ['timeZone'] }),
  ]);
});

test('base report query preserves seller and team filters', () => {
  const result = validate(baseReportQuerySchema, {
    sellerEmployeeCode: ' j2508 ',
    teamId: '660000000000000000000201',
  });

  expect(result.value).toEqual({
    timeZone: 'America/Los_Angeles',
    sellerEmployeeCode: 'J2508',
    teamId: '660000000000000000000201',
  });
});

test('base report query accepts departmentId', () => {
  const result = validate(baseReportQuerySchema, {
    departmentId: '660000000000000000000501',
  });

  expect(result.details).toBeUndefined();
  expect(result.value.departmentId).toBe('660000000000000000000501');
});

test('base report query accepts Ads status and attribution filters', () => {
  const result = validate(baseReportQuerySchema, {
    adStatus: 'paused',
    sellerAttributionSource: 'unassigned',
  });

  expect(result.details).toBeUndefined();
  expect(result.value).toMatchObject({
    adStatus: 'PAUSED',
    sellerAttributionSource: 'UNASSIGNED',
  });
});

test('finance report query defaults to order date and only accepts known date bases', () => {
  expect(validate(financeReportQuerySchema, {}).value.dateBasis).toBe('ORDERED_AT');
  expect(validate(financeReportQuerySchema, { dateBasis: 'calculated_at' }).value.dateBasis).toBe('CALCULATED_AT');
  expect(validate(financeReportQuerySchema, { dateBasis: 'created_at' }).details).toEqual(expect.any(Array));
});

test('order profitability query accepts only known cost coverage filters', () => {
  expect(validate(financeOrderProfitabilityQuerySchema, { costCoverage: 'complete' }).value.costCoverage).toBe('COMPLETE');
  expect(validate(financeOrderProfitabilityQuerySchema, { costCoverage: 'partial' }).details).toEqual(expect.any(Array));
});

test.each([
  [financeReportQuerySchema, 'America/Los_Angeles', '2026-03-08', '2026-03-08T08:00:00.000Z', '2026-03-09T06:59:59.999Z'],
  [productSalesQuerySchema, 'America/Los_Angeles', '2026-11-01', '2026-11-01T07:00:00.000Z', '2026-11-02T07:59:59.999Z'],
  [baseReportQuerySchema, 'Asia/Ho_Chi_Minh', '2026-01-01', '2025-12-31T17:00:00.000Z', '2026-01-01T16:59:59.999Z'],
])('an explicit timezone covers the full local day %#', (schema, timeZone, day, start, end) => {
  const result = validate(schema, { dateFrom: day, dateTo: day, timeZone });
  expect(result.details).toBeUndefined();
  expect(result.value).toMatchObject({ dateFrom: new Date(start), dateTo: new Date(end) });
});

test('keeps explicit timestamps and rejects nonexistent calendar dates', () => {
  const timeZone = 'America/Los_Angeles';
  const instant = '2026-07-01T00:00:00.000Z';
  expect(validate(baseReportQuerySchema, { dateFrom: instant, timeZone }).value.dateFrom).toEqual(new Date(instant));
  expect(validate(baseReportQuerySchema, { dateFrom: '2026-02-30', timeZone }).details).toBeDefined();
});
