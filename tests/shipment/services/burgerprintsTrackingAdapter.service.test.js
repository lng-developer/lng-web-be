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
  test('rejects malformed response instead of treating it as empty tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    await expect(adapter.fetchTrackingByExternalOrderId('B1', { credential: { accessToken: 'key' } })).rejects.toThrow();
  });
});
