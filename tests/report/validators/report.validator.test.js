const {
  baseReportQuerySchema,
  financeOrderProfitabilityQuerySchema,
  financeReportQuerySchema,
  productSalesQuerySchema,
  validate,
} = require('../../../src/modules/report/validators/report.validator');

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
