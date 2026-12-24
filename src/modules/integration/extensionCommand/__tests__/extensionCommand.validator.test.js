const {
  agentIdSchema, pauseAgentSchema,
  createCommandSchema,
  manualAdsImportSchema,
  completeSchema,
  renewSchema,
  upsertOrderScheduleSchema,
  upsertFinanceScheduleSchema,
  validate,
} = require('../validators/extensionCommand.validator');

describe('extension command validation', () => {
  test('renew requires a bounded lease token and a valid optional batch id', () => {
    expect(validate(renewSchema, { leaseToken: 'x'.repeat(24), importJobId: '507f1f77bcf86cd799439011' }).details).toBeUndefined();
    expect(validate(renewSchema, { leaseToken: 'x'.repeat(24), importJobId: 'bad-id' }).details).toBeDefined();
    expect(validate(renewSchema, {}).details).toBeDefined();
  });
  test.each([
    [{ dateFrom: '2026-09-01', dateTo: '2026-09-14' }, true],
    [{ dateFrom: '2026-09-01' }, false],
    [{ dateFrom: '2026-09-14', dateTo: '2026-09-01' }, false],
  ])('validates manual settlement periods %j', (dates, valid) => {
    const result = validate(createCommandSchema, { type: 'IMPORT_SETTLEMENTS', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012', ...dates });
    expect(!result.details).toBe(valid);
  });
  test.each([0, 201, 1.5])('rejects invalid maxOrders %s at HTTP boundary', (maxOrders) => {
    expect(validate(createCommandSchema, { type: 'IMPORT_NEW_ORDERS', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012', maxOrders }).details).toBeDefined();
  });
  test('accepts import and connection-test command types with bounded completion payload', () => {
    expect(validate(createCommandSchema, {
      type: 'IMPORT_NEW_ORDERS', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
    }).details).toBeUndefined();
    expect(validate(createCommandSchema, {
      type: 'TEST_CONNECTION', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
    }).details).toBeUndefined();
    expect(validate(createCommandSchema, {
      type: 'IMPORT_ADS_SPEND', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
      dateFrom: '2026-08-01', dateTo: '2026-08-22',
    }).details).toBeUndefined();
    expect(validate(createCommandSchema, {
      type: 'IMPORT_ADS_SPEND', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
      dateFrom: '2026-08-22', dateTo: '2026-08-01',
    }).details).toBeDefined();
    expect(validate(createCommandSchema, {
      type: 'IMPORT_TRANSACTIONS', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
      dateFrom: '2026-08-22', dateTo: '2026-08-22',
    }).details).toBeUndefined();
    expect(validate(createCommandSchema, {
      type: 'IMPORT_SETTLEMENTS', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
    }).details).toBeUndefined();
    expect(validate(createCommandSchema, {
      type: 'UPLOAD_TRACKING', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012',
    }).details).toBeDefined();
    expect(validate(completeSchema, { leaseToken: 'x'.repeat(20), success: false, errorMessage: 'x'.repeat(1001) }).details).toBeDefined();
  });

  test('accepts a bounded Etsy tracking batch and rejects malformed rows', () => {
    const base = { type: 'UPLOAD_TRACKING', shopId: '507f1f77bcf86cd799439011', agentId: '507f1f77bcf86cd799439012' };
    expect(validate(createCommandSchema, { ...base, items: [{ orderId: '4231418315', trackingNumber: '9214490374008505076402', carrier: 'USPS' }] }).details).toBeUndefined();
    expect(validate(createCommandSchema, { ...base, items: [{ orderId: 'etsy-id', trackingNumber: '' }] }).details).toBeDefined();
  });

  test('accepts per-order Etsy tracking verification results on completion', () => {
    const result = validate(completeSchema, {
      leaseToken: 'x'.repeat(20),
      success: false,
      trackingResults: [{
        orderId: '4231418315',
        trackingNumber: '9214490374008505076402',
        carrier: 'USPS',
        etsyStatus: 'VERIFIED',
        verifiedAt: '2026-11-21T00:00:00.000Z',
      }],
    });
    expect(result.details).toBeUndefined();
    expect(result.value.trackingResults).toHaveLength(1);
  });

  test('keeps the reported API base URL for agent observability', () => {
    const result = validate(require('../validators/extensionCommand.validator').heartbeatSchema, {
      clientId: 'rdc-1', label: 'RDC 1', apiBaseUrl: 'https://dev-api.lngmerch.co',
    });
    expect(result.value.apiBaseUrl).toBe('https://dev-api.lngmerch.co');
  });

  test('accepts legacy Amazon heartbeats without Etsy protocol fields', () => {
    expect(validate(require('../validators/extensionCommand.validator').heartbeatSchema, {
      clientId: 'amazon-1', label: 'Amazon Extension', version: '0.3.8',
      apiBaseUrl: 'https://ecomatrix.lngmerch.co',
    }).details).toBeUndefined();
  });

  test('requires both Etsy protocol fields when either is provided', () => {
    expect(validate(require('../validators/extensionCommand.validator').heartbeatSchema, {
      clientId: 'etsy-1', label: 'Etsy Extension', provider: 'ETSY',
    }).details).toBeDefined();
    expect(validate(require('../validators/extensionCommand.validator').heartbeatSchema, {
      clientId: 'etsy-1', label: 'Etsy Extension', protocolVersion: 1,
    }).details).toBeDefined();
  });

  test('accepts a one-day Ads import requested by an extension agent', () => {
    const result = validate(manualAdsImportSchema, {
      clientId: 'rdc-1', label: 'RDC 1', dateFrom: '2026-08-20', dateTo: '2026-08-20',
    });
    expect(result.details).toBeUndefined();
    expect(result.value.dateFrom).toBe('2026-08-20');
    expect(result.value.dateTo).toBe('2026-08-20');
  });

  test('accepts only safe order schedule intervals', () => {
    expect(validate(upsertOrderScheduleSchema, { enabled: true, intervalMinutes: 120 }).details).toBeUndefined();
    expect(validate(upsertOrderScheduleSchema, { enabled: true, intervalMinutes: 30 }).details).toBeDefined();
  });

  test('accepts only an enabled flag for a finance schedule', () => {
    expect(validate(upsertFinanceScheduleSchema, { enabled: true }).value).toEqual({ enabled: true });
    expect(validate(upsertFinanceScheduleSchema, { enabled: true, intervalMinutes: 60 }).value).toEqual({ enabled: true });
  });

  test('validates fixedTimes and scheduleType for order and finance schedules', () => {
    expect(validate(upsertOrderScheduleSchema, {
      enabled: true,
      scheduleType: 'FIXED_TIMES',
      fixedTimes: ['10:00', '17:00'],
      timezone: 'Asia/Ho_Chi_Minh',
    }).details).toBeUndefined();

    // Invalid time format
    expect(validate(upsertOrderScheduleSchema, {
      enabled: true,
      scheduleType: 'FIXED_TIMES',
      fixedTimes: ['25:00'],
    }).details).toBeDefined();

    // Enabled with FIXED_TIMES but empty fixedTimes
    expect(validate(upsertOrderScheduleSchema, {
      enabled: true,
      scheduleType: 'FIXED_TIMES',
      fixedTimes: [],
    }).details).toBeDefined();

    expect(validate(upsertFinanceScheduleSchema, {
      enabled: true,
      scheduleType: 'FIXED_TIMES',
      fixedTimes: ['03:00', '17:00'],
    }).details).toBeUndefined();
  });
});

test('client pause accepts a real boolean and a valid agent id only', () => {
  expect(validate(agentIdSchema, { agentId: 'invalid' }).details).toBeDefined();
  for (const paused of [undefined, 1, 'true', 'false', null]) {
    expect(validate(pauseAgentSchema, { paused }).details).toBeDefined();
  }
  expect(validate(pauseAgentSchema, { paused: false, shopId: 'untrusted' }).value).toEqual({ paused: false });
});
