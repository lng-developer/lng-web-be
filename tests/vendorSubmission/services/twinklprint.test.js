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
  vendorCostCenter: { sku: 'SKU1', metadata: { twinklprint: { printTech: 'DTF Print' } } }, fulfillQty: 2,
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

test('creates one v3 order with artwork pairs and records the pending quote without charging', async () => {
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'New', total: 12.45 }));
  expect(payload).toMatchObject({ OrderId: 'ABC#1', FirstName: 'Test', LastName: 'Buyer', Phone: '1234567890',
    items: [{ sku: 'SKU1', quantity: 2, print_tech: 'DTF Print', print_size_front: '14x16',
      front_url: 'https://example.com/front.png', mockup_front_url: 'https://example.com/mock.png' }] });
  await expect(adapter.submitPayload(payload, { credential })).resolves.toMatchObject({ externalId: 'ABC#1',
    response: { status: 'New', placed: false, awaitingPaymentAmount: 1245 } });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith('https://pubapi.twinklprint.com/api/v3/orders/create',
    expect.objectContaining({ body: JSON.stringify([payload]), headers: expect.objectContaining({ Authorization: 'Bearer test-only' }) }));
});

test('retains a successful manual create if quote readback is temporarily unavailable', async () => {
  fetch.mockResolvedValueOnce(created).mockRejectedValueOnce(new Error('timeout'));
  await expect(adapter.submitPayload(payload, { credential })).resolves.toMatchObject({ externalId: 'ABC#1',
    response: { placed: false } });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('keeps the phone extension in the item note when TwinklPrint requires a numeric phone', () => {
  const shippingAddress = { ...snapshot.orderSnapshot.shippingAddress, phoneMasked: '+1 512-555-0100 ext. 12345' };
  const draft = adapter.buildPayload({ payloadSnapshot: { ...snapshot, orderSnapshot: { shippingAddress } } },
    { metadata: credential.metadata });
  expect(draft.Phone).toBe('+1 512-555-0100');
  expect(draft.items[0].note).toBe('Phone extension: 12345');
  adapter.validatePayload(draft);
  expect(() => adapter.validatePayload({ ...draft, Phone: shippingAddress.phoneMasked })).toThrow(/Phone/);
});

test('uses each production task image for missing mockups and keeps slot-specific artwork', () => {
  const item = (taskId) => ({
    ...snapshot, listing: null, production: { taskId },
    fileChecks: [
      ...snapshot.fileChecks,
      { slotKey: 'RIGHT_SLEEVE', outputVendorUrl: 'https://example.com/sleeve.png' },
      { slotKey: 'BACK', outputVendorUrl: 'https://example.com/back.png', mockupUrl: 'https://example.com/custom.png' },
    ],
  });
  const bundle = { payloadSnapshot: { ...snapshot, bundledItems: [item('b'), item('a')] } };
  const taskImages = new Map([['a', 'https://example.com/a.jpg'], ['b', 'https://example.com/b.jpg']]);
  const result = adapter.buildPayload(bundle, { metadata: credential.metadata, taskImages });
  adapter.validatePayload(result);
  expect(result.items).toMatchObject(['b', 'a'].map(id => ({
    mockup_front_url: taskImages.get(id), mockup_right_sleeve: taskImages.get(id),
    mockup_back_url: 'https://example.com/custom.png', right_sleeve: 'https://example.com/sleeve.png',
  })));
  taskImages.delete('a');
  expect(() => adapter.validatePayload(adapter.buildPayload(bundle, { metadata: credential.metadata, taskImages })))
    .toThrow(/mockup_front_url/);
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

test('retains the receipt and unpaid total only for the verified TwinklPrint insufficient balance error', async () => {
  const unpaid = ok({ OrderId: 'ABC#1', Status: 'New', total: 12.45 });
  const reject = message => ({ ok: false, status: 400, json: async () => ({ statusCode: 400, message }) });
  const options = { credential: { ...credential, metadata: { autoPlace: true } } };
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(unpaid).mockResolvedValueOnce(
    reject('Team test@example.com does not have enough balance to fulfill the request. Please deposit an additional $12.45'));
  const result = await adapter.submitPayload(payload, options);
  expect(result).toMatchObject({ externalId: 'ABC#1', response: { status: 'New', placed: false, awaitingPaymentAmount: 1245 } });
  expect(JSON.stringify(result)).not.toContain('test@example.com');
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(unpaid).mockResolvedValueOnce(reject('Cannot place order'));
  await expect(adapter.submitPayload(payload, options)).rejects.toMatchObject({ statusCode: 409 });
});

test('does not retry creation when place fails', async () => {
  fetch.mockResolvedValueOnce(created).mockResolvedValueOnce(ok({ OrderId: 'ABC#1', Status: 'New' }))
    .mockRejectedValueOnce(new Error('timeout'));
  await expect(adapter.submitPayload(payload, { credential: { ...credential, metadata: { autoPlace: true } } }))
    .rejects.toThrow(/ABC#1/);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('keeps only the matching sanitized TwinklPrint rejection for the failure history and fulfillment table', async () => {
  fetch.mockResolvedValueOnce(ok({ success_orders: [], skip_orders: [
    { order_id: 'other', msg: 'Unrelated rejection' },
    { order_id: 'ABC#1', msg: 'Invalid SKU1\nfor test@example.com https://vendor.example/art?token=secret', token: 'private' },
  ] }));
  const message = 'Invalid SKU1 for [email] [URL]';
  await expect(adapter.submitPayload(payload, { credential })).rejects.toMatchObject({
    statusCode: 400, message: 'TwinklPrint rejected order ABC#1: ' + message,
    details: { response: { message } },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('does not accept skipped orders, mismatches or malformed artwork', async () => {
  fetch.mockResolvedValueOnce(ok({ success_orders: [], skip_orders: [{ order_id: 'ABC#1', msg: 'duplicate' }] }));
  await expect(adapter.submitPayload(payload, { credential })).rejects.toMatchObject({ statusCode: 409 });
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

test.each(['Confirmed', 'Producing', 'Label Created', 'Shipped', 'In Transit'])(
  'TwinklPrint tracking date requires dispatch status (%s)', async status => {
    const data = { OrderId: 'ABC#1', tracking_number: 'T123', Status: status, tracking_date: '2025-12-12' };
    fetch.mockResolvedValueOnce(ok(data)).mockResolvedValueOnce(ok({ ...data, tracking_date: null }));
    const poll = () => tracking.fetchTrackingByExternalOrderId('TWINKLPRINT', 'ABC#1', { credential });
    const result = await poll();
    if (['Shipped', 'In Transit'].includes(status)) {
      expect(result.reportedShippedAt).toBe('2025-12-12T00:00:00.000Z');
    } else expect(result.reportedShippedAt).toBeUndefined();
    expect((await poll()).reportedShippedAt).toBeUndefined();
  },
);

test('TwinklPrint uses tracking status first and rejects invalid dispatch dates', async () => {
  const row = { OrderId: 'ABC#1', tracking_number: 'T123', Status: 'Shipped', tracking_date: '2025-12-12T22:57:00Z' };
  fetch.mockResolvedValueOnce(ok({ ...row, tracking_status: 'Label Created' }))
    .mockResolvedValueOnce(ok({ ...row, tracking_date: '2099-12-12' }))
    .mockResolvedValueOnce(ok({ ...row, tracking_status: 'In Transit' }));
  const poll = () => tracking.fetchTrackingByExternalOrderId('TWINKLPRINT', 'ABC#1', { credential });
  expect((await poll()).reportedShippedAt).toBeUndefined();
  expect((await poll()).reportedShippedAt).toBeUndefined();
  expect((await poll()).reportedShippedAt).toBe('2025-12-12T22:57:00.000Z');
});

test('uses SKU pagination.total, print tech pricing, and vendor stock', async () => {
  fetch.mockResolvedValueOnce(ok([{ product_code: 'P1', name: 'Tee', print_services: [{ print_tech: 'DTF Print' }] }], { total: 1 }))
    .mockResolvedValueOnce(ok([{ sku: 'S1', stock: true, price: 4.5, status: 'Active' }], { total: 2, count: null }))
    .mockResolvedValueOnce(ok([{ sku: 'S2', stock: false, price: 5 }], { total: 2, count: null }));
  const { rows } = await integration.getAdapter('TWINKLPRINT').fetchProduct(credential, 'P1');
  expect(rows).toMatchObject([{ sku: 'S1', baseCostAmount: 450, printMethod: 'DTF' }, { sku: 'S2', status: 'INACTIVE' }]);
  expect(fetch.mock.calls[2][0]).toContain('page=2');
  expect(fetch.mock.calls[2][0]).toContain('print_tech=DTF+Print');
});
