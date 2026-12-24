jest.mock('../../../src/modules/vendor/public', () => ({
  getTwinklprintOrder: jest.fn(),
  getBeefulSubmittedOrder: jest.fn(),
  getLenfulOrder: jest.fn(),
}));
jest.mock('../../../src/modules/shipment/services/vendorTrackingAdapters/requestJson', () => jest.fn());

const vendor = require('../../../src/modules/vendor/public');
const requestJson = require('../../../src/modules/shipment/services/vendorTrackingAdapters/requestJson');
const { getTrackingAdapter } = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const credential = { vendorId: 'vendor', metadata: { identifier: 'our-store' }, baseUrl: 'https://example.invalid', accessToken: 'test', apiKey: 'test', apiSecret: 'test' };
const options = { credential, orderExternalOrderId: 'order', reviewOrderStatus: true };
const review = provider => getTrackingAdapter(provider).fetchTrackingByExternalOrderId('order', options);

afterEach(() => jest.restoreAllMocks());

test('TwinklPrint uses order cancellation even if tracking is InfoReceived', async () => {
  vendor.getTwinklprintOrder.mockResolvedValue({ Status: 'Cancel', tracking_status: 'InfoReceived' });
  await expect(review('TWINKLPRINT')).resolves.toMatchObject({ vendorOrderStatus: 'Cancel', rawStatus: 'InfoReceived' });
});

test('BeeFul and Lenful use their order APIs', async () => {
  vendor.getBeefulSubmittedOrder.mockResolvedValue({ status: 'cancelled' });
  vendor.getLenfulOrder.mockResolvedValue({ orderNumber: 'order', status: 'Refunded' });
  await expect(review('BEEFUL')).resolves.toMatchObject({ vendorOrderStatus: 'cancelled' });
  await expect(review('LENFUL')).resolves.toMatchObject({ vendorOrderStatus: 'Refunded' });
  expect(vendor.getLenfulOrder).toHaveBeenCalledWith('vendor', 'order');
});

test('Merchize reads order detail and does not call the tracking endpoint', async () => {
  requestJson.mockClear().mockResolvedValue({ statusCode: 200, json: { success: true, data: [{
    external_number: 'order', identifier: 'our-store', order_status: 'cancelled_production', code: 'RM-1',
  }] } });
  await expect(review('MERCHIZE')).resolves.toMatchObject({ vendorOrderStatus: 'cancelled_production' });
  expect(requestJson).toHaveBeenCalledTimes(1);
  expect(String(requestJson.mock.calls[0][0])).toContain('list-orders-detail');
});

test('Printway only accepts an unambiguous matched order status', async () => {
  requestJson.mockResolvedValue({ statusCode: 200, json: { data: [
    { order_name: 'other', status: 'Cancelled' }, { order_name: 'order', status: 'Shipped', shipment_status: 'Cancelled' },
  ] } });
  await expect(review('PRINTWAY')).resolves.toMatchObject({ vendorOrderStatus: 'Shipped' });
  requestJson.mockResolvedValue({ statusCode: 200, json: { data: [
    { order_name: 'order', status: 'Cancelled' }, { order_name: 'order', status: 'Shipped' },
  ] } });
  await expect(review('PRINTWAY')).resolves.toMatchObject({ vendorOrderStatus: '' });
});

test.each([
  ['MANGOTEE', { status: true, data: { order_id: 'order', status: 'cancelled', tracking_status: 'shipped' } }, 'cancelled'],
  ['MERCHFOX', { code: 0, data: { id: 'order', status: 'Refunded' } }, 'Refunded'],
  ['LNG_GROUP', { data: { externalOrderId: 'order', orderStatus: 'CANCELLED', shipment: { status: 'SHIPPED' } } }, 'CANCELLED'],
  ['BURGERPRINTS', { code: 200, data: { id: 'order', reference_id: 'order', state: 'cancelled' } }, 'cancelled'],
])('%s reads its order status without requiring a live tracking label', async (provider, payload, status) => {
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => payload });
  await expect(review(provider)).resolves.toMatchObject({ vendorOrderStatus: status });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('MangoTee rejects a mismatched returned vendor order', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({
    data: { order_id: 'different', status: 'cancelled' },
  }) });
  await expect(review('MANGOTEE')).rejects.toThrow('different order');
});

test.each([{ identifier: 'other' }, { code: '' }, { code: 'OTHER' }, { external_number: 'other' }])(
  'Merchize rejects mismatched order detail %j', async mismatch => {
    const row = { external_number: 'order', identifier: 'our-store', code: 'RM-1', status: 'cancelled', ...mismatch };
    requestJson.mockResolvedValueOnce({ statusCode: 200, json: { data: [row] } });
    await expect(getTrackingAdapter('MERCHIZE').fetchTrackingByExternalOrderId('order',
      { ...options, vendorOrderCode: 'RM-1' })).rejects.toThrow('different or ambiguous');
  });

test.each(['other', undefined])('Merchfox rejects an unverified id %s', async id => {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ code: 0, data: { id, status: 'Refunded' } }) });
  await expect(review('MERCHFOX')).rejects.toThrow('different order');
});

test('Lenful rejects a different order number', async () => {
  vendor.getLenfulOrder.mockResolvedValueOnce({ orderNumber: 'another', status: 'Refunded' });
  await expect(review('LENFUL')).rejects.toThrow('different order');
});

test('Merchize distinguishes the import receipt from the verified order and rejects duplicate matches', async () => {
  const receipt = '660000000000000000000001';
  const row = { _id: '660000000000000000000002', code: 'RM-1', external_number: 'order',
    identifier: 'our-store', status: 'cancelled' };
  const lookup = () => getTrackingAdapter('MERCHIZE').fetchTrackingByExternalOrderId(receipt,
    { ...options, vendorOrderCode: 'RM-1' });
  requestJson.mockResolvedValueOnce({ statusCode: 200, json: { data: [row] } });
  await expect(lookup()).resolves.toMatchObject({ externalOrderId: receipt, vendorOrderStatus: 'cancelled' });
  requestJson.mockResolvedValueOnce({ statusCode: 200, json: { data: [row, row] } });
  await expect(lookup()).rejects.toThrow('different or ambiguous');
  requestJson.mockResolvedValueOnce({ statusCode: 200, json: { data: [row] } });
  await expect(getTrackingAdapter('MERCHIZE').fetchTrackingByExternalOrderId(receipt,
    { ...options, orderExternalOrderId: '', vendorOrderCode: 'RM-1' })).rejects.toThrow('different or ambiguous');
});
