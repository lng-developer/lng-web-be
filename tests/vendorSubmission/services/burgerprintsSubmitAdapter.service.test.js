const adapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/burgerprints.adapter');

describe('BurgerPrints submit adapter', () => {
  const submission = { id: 's1', payloadSnapshot: {
    vendorClientOrderId: 'order-R2',
    orderSnapshot: { shippingAddress: { name: 'Jane Doe', addressLine1: 'Main', city: 'Austin', stateOrProvinceCode: 'TX', postalCode: '78701', countryCode: 'US' } },
    bundledItems: [{ vendorCostCenter: { sku: 'SKU1' }, fulfillQty: 2, fileChecks: [
      { slotKey: 'FRONT', outputVendorUrl: 'https://example.com/front.png' },
      { slotKey: 'BACK', outputVendorUrl: 'https://example.com/back.png' },
    ] }],
  } };
  const order = { salesChannelCode: 'AMAZON', shippingService: { level: 'Standard' } };
  const build = (value = submission, options = {}) => adapter.buildPayload(value, { order, ...options });
  afterEach(() => { delete global.fetch; });

  test('maps address, SKU, quantities and print areas', () => {
    const payload = build(submission);
    expect(payload).toMatchObject({ reference_order_id: 'order-R2', shipping_state: 'TX', shipping_method: 'standard', sandbox: false,
      items: [{ catalog_sku: 'SKU1', quantity: 2, design_url_front: 'https://example.com/front.png', design_url_back: 'https://example.com/back.png' }] });
    expect(() => adapter.validatePayload(payload)).not.toThrow();
    expect(build(submission, { sandbox: true }).sandbox).toBe(true);
  });

  test('maps Amazon shipping levels and blocks unknown values', () => {
    expect(build(submission, { order: { salesChannelCode: 'AMAZON', shippingService: { level: ' Expedited ' } } }).shipping_method).toBe('express');
    for (const level of ['', 'Priority', 'Standard Express', 'constructor']) {
      expect(() => build(submission, { order: { salesChannelCode: 'AMAZON', shippingService: { level } } })).toThrow('missing or unsupported');
    }
    expect(() => build(submission, { order: null })).toThrow('sales channel');
    expect(build(submission, { order: { salesChannelCode: 'ETSY' } })).not.toHaveProperty('shipping_method');
  });

  test('assigns catalog SKUs to bundled items in order', () => {
    const firstItem = submission.payloadSnapshot.bundledItems[0];
    const payload = build({
      ...submission,
      payloadSnapshot: { ...submission.payloadSnapshot, bundledItems: [
        firstItem,
        { ...firstItem, vendorCostCenter: { sku: 'SKU2' }, fulfillQty: 1 },
      ] },
    }, { catalogSkus: ['Sku1', 'Sku2'] });
    expect(payload.items).toMatchObject([{ catalog_sku: 'Sku1', quantity: 2 }, { catalog_sku: 'Sku2', quantity: 1 }]);
  });

  test('rejects missing SKU and unrecognized print slots', () => {
    expect(() => build({ payloadSnapshot: { fileChecks: [{ slotKey: 'OTHER', outputUrl: 'https://example.com/a' }] } })).toThrow('unsupported');
    const payload = build({ ...submission, payloadSnapshot: { ...submission.payloadSnapshot,
      bundledItems: [{ vendorCostCenter: { code: 'internal' }, fileChecks: [{ slotKey: 'FRONT', outputUrl: 'https://example.com/a' }] }] } });
    expect(() => adapter.validatePayload(payload)).toThrow('catalog_sku');
  });

  test('reads a submitted order without creating a new one', async () => {
    const order = { id: 'A-1', reference_id: 'order-R2', items: [] };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ code: 200, data: order }) });
    await expect(adapter.fetchOrderDetail('A-1', { credential: { accessToken: 'key' } })).resolves.toEqual(order);
    expect(fetch).toHaveBeenCalledWith('https://api.burgerprints.com/v2/order/A-1', expect.objectContaining({
      headers: { Accept: 'application/json', 'api-key': 'key' },
    }));
    expect(fetch.mock.calls[0][1].method).toBeUndefined();
  });

  test('uses API key and requires explicit successful response and order ID', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ is_success: true, order_id: 'B1' }) });
    expect(await adapter.submitPayload(build(submission), { credential: { baseUrl: 'https://api.burgerprints.com/v2', accessToken: 'key' } })).toMatchObject({ externalId: 'B1' });
    expect(fetch).toHaveBeenCalledWith('https://api.burgerprints.com/v2/order', expect.objectContaining({ headers: expect.objectContaining({ 'api-key': 'key' }) }));
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ is_success: true }) });
    await expect(adapter.submitPayload(build(submission), { credential: { accessToken: 'key' } })).rejects.toThrow();
  });
});
