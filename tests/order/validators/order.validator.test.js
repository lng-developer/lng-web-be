const {
  buyerSchema,
  csNoteSchema,
  listOrdersQuerySchema,
  workbenchDetailsQuerySchema,
  shippingServiceSchema,
  validate,
} = require('../../../src/modules/order/validators/order.validator');

describe('order.validator listOrdersQuerySchema', () => {
  test('retains exact record IDs and rejects malformed IDs', () => {
    const recordId = '660000000000000000000201';
    expect(validate(listOrdersQuerySchema, { recordId }).value.recordId).toBe(recordId);
    expect(validate(listOrdersQuerySchema, { recordId: 'invalid' }).details).toBeDefined();
  });
  test('accepts order list filters and multi-sort', () => {
    const { value, details } = validate(listOrdersQuerySchema, {
      tab: 'NO_COST_CENTER',
      orderId: '114',
      search: 'buyer or sku',
      dateFrom: '2026-06-01T00:00:00.000Z',
      dateTo: '2026-06-30T23:59:59.000Z',
      shopId: '660000000000000000000201',
      vendorId: '660000000000000000000301',
      seller: 'SELLER-1',
      employeeCode: 'j2508',
      status: 'IMPORTED',
      costCenterStatus: 'PRESENT',
      psdStatus: 'MISSING',
      caseStatus: 'OPEN',
      assignedStaffId: '660000000000000000000901',
      createdAtFrom: '2026-06-01T00:00:00.000Z',
      createdAtTo: '2026-06-30T23:59:59.000Z',
      sort: '-orderedAt,externalOrderId',
    });

    expect(details).toBeNull();
    expect(value.tab).toBe('NO_COST_CENTER');
    expect(value.search).toBe('buyer or sku');
    expect(value.vendorId).toBe('660000000000000000000301');
    expect(value.employeeCode).toBe('J2508');
    expect(value.costCenterStatus).toBe('PRESENT');
    expect(value.paymentStatus).toBeUndefined();
    expect(value.sort).toBe('-orderedAt,externalOrderId');
  });

  test('rejects unknown sort field', () => {
    const { details } = validate(listOrdersQuerySchema, {
      sort: '-orderedAt,total',
    });

    expect(details).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'any.invalid' }),
    ]));
  });

  test('strips removed exact order/date alias filters', () => {
    const { value, details } = validate(listOrdersQuerySchema, {
      orderId: '114',
      externalOrderId: '114-1',
      orderedAtFrom: '2026-06-01T00:00:00.000Z',
      orderedAtTo: '2026-06-30T23:59:59.000Z',
    });

    expect(details).toBeNull();
    expect(value).toEqual({ orderId: '114' });
  });

  test('rejects reversed created date range', () => {
    const { details } = validate(listOrdersQuerySchema, {
      createdAtFrom: '2026-06-30T00:00:00.000Z',
      createdAtTo: '2026-06-01T00:00:00.000Z',
    });

    expect(details).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'any.invalid' }),
    ]));
  });

  test('validates order page action payloads', () => {
    expect(validate(buyerSchema, {
      name: 'Buyer',
      emailMasked: 'buyer@example.test',
      phoneMasked: '+1 555',
    }).details).toBeNull();
    expect(validate(shippingServiceSchema, { level: 'Express', name: 'UPS' }).details).toBeNull();
  });

  test('validates a nullable order item CS note', () => {
    expect(validate(csNoteSchema, { csNote: 'Confirm photo placement' }).details).toBeNull();
    expect(validate(csNoteSchema, { csNote: null }).details).toBeNull();
    expect(validate(csNoteSchema, {}).details).not.toBeNull();
  });
});

describe('order.validator workbenchDetailsQuerySchema', () => {
  const ids = Array.from({ length: 101 }, (_, index) => index.toString(16).padStart(24, '0'));

  test('accepts a bounded CSV of exact order IDs', () => {
    const recordIds = ids.slice(0, 100);
    const result = validate(workbenchDetailsQuerySchema, { recordIds: recordIds.join(',').toUpperCase() });
    expect(result).toEqual({ details: null, value: { recordIds } });
  });

  test.each(['', ids.join(','), `${ids[10]},${ids[10].toUpperCase()}`, `${ids[0]},x`])(
    'rejects empty, excessive, repeated or malformed ID batches',
    (recordIds) => {
      expect(validate(workbenchDetailsQuerySchema, { recordIds }).details).not.toBeNull();
    },
  );
});
