const adapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/burgerprints.adapter');

describe('BurgerPrints tracking adapter', () => {
  afterEach(() => { delete global.fetch; });
  test('uses vendor ID and maps tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 200, data: [{ tracking_code: '940013620855', tracking_carrier: 'usps', url: 'https://example.com/track' }] }) });
    const result = await adapter.fetchTrackingByExternalOrderId('B/1', { credential: { baseUrl: 'https://api.burgerprints.com/v2', accessToken: 'key' } });
    expect(result).toMatchObject({ externalOrderId: 'B/1', trackingNumber: '940013620855', carrier: 'usps', trackingUrl: 'https://example.com/track' });
    expect(fetch).toHaveBeenCalledWith('https://api.burgerprints.com/v2/order/B%2F1/tracking', expect.objectContaining({ headers: expect.objectContaining({ 'api-key': 'key' }) }));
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
