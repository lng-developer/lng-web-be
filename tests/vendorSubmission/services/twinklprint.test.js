const registry = require('../../../src/modules/vendorSubmission/services/submitAdapters/registry');
const tracking = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const integration = require('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service');

const credential = { accessToken: 'test-only', metadata: { printTech: 'DTG Print', printSize: '14x16', shippingMethod: 'Standard' } };
const snapshot = {
  vendorClientOrderId: 'ABC#1',
  orderSnapshot: { shippingAddress: {
    name: 'Test Buyer', addressLine1: '1 Main St', city: 'Austin', stateOrProvinceCode: 'TX',
    postalCode: '78701', countryCode: 'US', phoneMasked: '1234567890',
  } },
  vendorCostCenter: { sku: 'SKU1' }, fulfillQty: 2,
  listing: { previewVendorUrl: 'https://example.com/mock.png' },
  fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://example.com/front.png' }],
};
const originalFetch = global.fetch;
const ok = (data, pagination) => ({ ok: true, status: 200, json: async () => ({ statusCode: 200, data, pagination }) });
const created = ok({ success_orders: [{ order_id: 'ABC#1', cost: 12 }], skip_orders: [] });
let adapter;
let payload;
beforeEach(() => {
  global.fetch = jest.fn();
  adapter = registry.getAdapter('TWINKLPRINT');
  payload = adapter.buildPayload({ payloadSnapshot: snapshot }, { metadata: credential.metadata });
});
afterEach(() => { global.fetch = originalFetch; });

test('creates one v3 order with artwork pairs and does not charge by default', async () => {
  fetch.mockResolvedValueOnce(created);
  expect(payload).toMatchObject({ OrderId: 'ABC#1', FirstName: 'Test', LastName: 'Buyer', Phone: '1234567890',
    items: [{ sku: 'SKU1', quantity: 2, print_tech: 'DTG Print', print_size_front: '14x16',
      front_url: 'https://example.com/front.png', mockup_front_url: 'https://example.com/mock.png' }] });
  await expect(adapter.submitPayload(payload, { credential })).resolves.toMatchObject({ externalId: 'ABC#1' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('https://pubapi.twinklprint.com/api/v3/orders/create',
    expect.objectContaining({ body: JSON.stringify([payload]), headers: expect.objectContaining({ Authorization: 'Bearer test-only' }) }));
});

test('places only a freshly created New order when enabled', async () => {
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'New' }))
    .mockResolvedValueOnce(ok({ order_id: 'ABC#1', status: 'Confirmed', total: 12, balance: 100 }));
  const result = await adapter.submitPayload(payload, { credential: { ...credential, metadata: { autoPlace: true } } });
  expect(fetch.mock.calls[2][0]).toMatch(/orders\/place\?order_id=ABC%231$/);
  expect(result.response.status).toBe('Confirmed');
  expect(result.response).not.toHaveProperty('balance');
});

test('never places Test orders', async () => {
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'Test' }));
  await adapter.submitPayload(payload, { credential: { ...credential, metadata: { autoPlace: true } } });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('does not retry creation when place fails', async () => {
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'New' }))
    .mockRejectedValueOnce(new Error('timeout'));
  await expect(adapter.submitPayload(payload, { credential: { ...credential, metadata: { autoPlace: true } } }))
    .rejects.toThrow(/ABC#1/);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('does not accept skipped orders, mismatches or malformed artwork', async () => {
  fetch.mockResolvedValueOnce(ok({ success_orders: [], skip_orders: [{ order_id: 'ABC#1', msg: 'duplicate' }] }));
  await expect(adapter.submitPayload(payload, { credential })).rejects.toThrow();
  delete payload.items[0].mockup_front_url;
  expect(() => adapter.validatePayload(payload)).toThrow(/mockup/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(['New', 'Test', 'Cancelled', 'Refunded'])('does not book %s order estimates as actual costs', async Status => {
  fetch.mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status, total: 10 }));
  await expect(adapter.fetchOrderDetail('ABC#1', { credential, reference: 'ABC#1' })).rejects.toThrow(/charge/);
});

test('maps confirmed product and shipping amounts from order detail', async () => {
  fetch.mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'Confirmed', total: 12, product_fee: 8, ship_fee: 4 }));
  await expect(adapter.fetchOrderDetail('ABC#1', { credential, reference: 'ABC#1' }))
    .resolves.toMatchObject({ order_id: 'ABC#1', subtotal: 8, shipping_fee: 4, total: 12 });
});

test('builds bundled items without copying another line’s artwork', () => {
  const back = { ...snapshot, fileChecks: [{ slotKey: 'BACK', outputUrl: 'https://example.com/back.png' }] };
  const bundle = adapter.buildPayload({ payloadSnapshot: { ...snapshot, bundledItems: [snapshot, back] } },
    { metadata: credential.metadata });
  adapter.validatePayload(bundle);
  expect(bundle.items[1]).toMatchObject({ back_url: 'https://example.com/back.png', print_size_back: '14x16' });
  expect(bundle.items[1]).not.toHaveProperty('front_url');
});

test('tracking uses the business order ID and rejects another order', async () => {
  fetch.mockResolvedValueOnce(ok({ OrderId: 'ABC#1', tracking_number: 'T123', carrier: 'USPS', tracking_status: 'Shipped' }))
    .mockResolvedValueOnce(ok({ OrderId: 'other', tracking_number: 'T456' }));
  const poll = () => tracking.fetchTrackingByExternalOrderId('TWINKLPRINT', 'ABC#1', { credential });
  await expect(poll()).resolves.toMatchObject({ trackingNumber: 'T123', carrier: 'USPS', vendorStatus: 'SHIPPED' });
  expect(fetch.mock.calls[0][0]).toMatch(/orders\/ABC%231$/);
  await expect(poll()).rejects.toThrow();
});

test('uses SKU pagination.total, print tech pricing, and vendor stock', async () => {
  fetch.mockResolvedValueOnce(ok([{ sku: 'S1', stock: true, price: 4.5, status: 'Active' }], { total: 2, count: null }))
    .mockResolvedValueOnce(ok([{ sku: 'S2', stock: false, price: 5 }], { total: 2, count: null }));
  const rows = await integration.getAdapter('TWINKLPRINT').fetchVariants(credential, { id: 'P1', name: 'Tee' });
  expect(rows).toMatchObject([{ sku: 'S1', baseCostAmount: '4.50' }, { sku: 'S2', costCenterStatus: 'INACTIVE' }]);
  expect(fetch.mock.calls[1][0]).toContain('page=2');
  expect(fetch.mock.calls[1][0]).toContain('print_tech=DTG+Print');
});
