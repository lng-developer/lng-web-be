const adapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/burgerprints.adapter');

describe('BurgerPrints tracking adapter', () => {
  afterEach(() => { delete global.fetch; });
  test.each([
    [400, { message: 'Invalid order ID' }],
    [422, { message: 'Invalid order' }],
    [401, { message: 'Order not found' }],
    [403, { code: 404 }],
    [404, { code: 403 }],
    [429, { code: 404 }],
  ])('does not flag auth, validation or rate limiting as a missing order (%i)', async (status, body) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status, json: async () => body });
    await expect(adapter.fetchTrackingByExternalOrderId('B1', { credential: { accessToken: 'key' } }))
      .rejects.toMatchObject({ vendorHttpStatus: status, vendorOrderNotFound: false });
  });
  test('uses vendor ID and maps tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 200, data: [{ tracking_code: '940013620855', tracking_carrier: 'usps', shipping_method: 'USPS Priority Mail', url: 'https://example.com/track' }] }) });
    const result = await adapter.fetchTrackingByExternalOrderId('B/1', { credential: { baseUrl: 'https://api.burgerprints.com/v2', accessToken: 'key' } });
    expect(result).toMatchObject({ externalOrderId: 'B/1', trackingNumber: '940013620855', carrier: 'usps', vendorShipMethod: 'USPS Priority Mail', trackingUrl: 'https://example.com/track' });
    expect(fetch).toHaveBeenCalledWith('https://api.burgerprints.com/v2/order/B%2F1/tracking', expect.objectContaining({ headers: expect.objectContaining({ 'api-key': 'key' }) }));
  });
  test.each([
    ['20261206T134303Z', '2026-12-06T13:43:03.000Z'],
    ['2026-12-06T13:43:03Z', '2026-12-06T13:43:03.000Z'],
    ['20260230T134303Z', null],
    ['20991206T134303Z', null],
    [undefined, null],
  ])('reads only actual shipment dates for the matching tracking %s', async (shipped_at, expected) => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-07T10:00:00Z'));
    try {
      const detail = { id: 'B1', reference_id: 'A', trackings: [
        { tracking_code: 'other', shipped_at: '20261201T000000Z' },
        { tracking_code: 'T', state: 'shipped', create_tracking_date: '20261205T134303Z', shipped_at },
      ] };
      global.fetch = jest.fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ tracking_code: 'T' }] }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: detail }) });
      const result = await adapter.fetchTrackingByExternalOrderId('B1', {
        credential: { accessToken: 'key' }, orderExternalOrderId: 'A',
      });
      expect(result).toMatchObject({ trackingNumber: 'T', vendorStatus: 'shipped', reportedShippedAt: expected, shippedAt: expected });
    } finally { jest.useRealTimers(); }
  });
  test.each([
    [['20251206T134303Z', '20251206T134303Z'], '2025-12-06T13:43:03.000Z'],
    [['20251206T134303Z', '20251207T134303Z'], null],
    [['20991206T134303Z', 'invalid'], null],
    [[], null],
  ])('uses only a unique matching create_tracking_date from items %j', async (dates, expected) => {
    const detail = { id: 'B1', reference_id: 'A', items: dates.map(create_tracking_date => ({
      trackings: [{ tracking_code: 'T', create_tracking_date }],
    })), trackings: [{ tracking_code: 'other', create_tracking_date: '20251201T000000Z' }] };
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ tracking_code: 'T' }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: detail }) });
    const result = await adapter.fetchTrackingByExternalOrderId('B1', {
      credential: { accessToken: 'key' }, orderExternalOrderId: 'A',
    });
    expect(result).toMatchObject({ vendorShipDate: expected, reportedShippedAt: null });
  });
  test('retains a unique tracking when detail is temporarily unavailable', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ tracking_code: 'T' }] }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}), headers: { get: () => null } });
    await expect(adapter.fetchTrackingByExternalOrderId('B1', {
      credential: { accessToken: 'key' }, orderExternalOrderId: 'A',
    })).resolves.toMatchObject({ trackingNumber: 'T', reportedShippedAt: null });
  });
  test('refuses ambiguous multiple tracking numbers', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 200, data: [{ tracking_code: '12345678' }, { tracking_code: '98765432' }] }) });
    await expect(adapter.fetchTrackingByExternalOrderId('B1', { credential: { accessToken: 'key' } })).rejects.toThrow('multiple');
  });
  test('resolves multiple numbers by SKU, quantity and package without relying on row order', async () => {
    const rows = [{ tracking_code: '111', package_id: 'P1' }, { tracking_code: '222', package_id: 'P2' }];
    const items = ['P2', 'P1'].map((package_id, i) => ({ sku: 'SKU' + i, quantity: 1, trackings: [{ package_id }] }));
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: rows }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { id: 'B1', reference_id: 'A', items } }) });
    const result = await adapter.fetchTrackingByExternalOrderId('B1', {
      credential: { accessToken: 'key' }, orderExternalOrderId: 'A',
    });
    const line = sku => result.forItem({ vendorCostCenter: { sku }, fulfillQty: 1 });
    expect(line('SKU0').trackingNumber).toBe('222');
    expect(line('SKU1').trackingNumber).toBe('111');
    expect(() => line('unknown')).toThrow('multiple');
    items[1].sku = 'SKU0';
    expect(() => line('SKU0')).toThrow('multiple');
  });
  test('rejects malformed response instead of treating it as empty tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    await expect(adapter.fetchTrackingByExternalOrderId('B1', { credential: { accessToken: 'key' } })).rejects.toThrow();
  });
});
