jest.mock('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository', () => ({
  findById: jest.fn(), listCostBundle: jest.fn(), saveSubmittedVendorCost: jest.fn(),
}));
jest.mock('../../../src/modules/finance/public', () => ({ updateActualVendorCost: jest.fn() }));
jest.mock('../../../src/modules/vendor/public', () => ({
  getVendorIntegrationCredential: jest.fn(),
  getBeefulSubmittedOrder: require('../../../src/modules/vendor/services/beeful.adapter').fetchSubmittedOrder,
}));

const repository = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const finance = require('../../../src/modules/finance/public');
const vendor = require('../../../src/modules/vendor/public');
const { reconcileSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');
const { getTrackingAdapter } = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const { deriveTrackingIdentity } = require('../../../src/modules/shipment/services/shipmentIdentity.service');
const credential = { baseUrl: 'https://be.grabink.co/api/external', accessToken: 'fixture' };
const reference = 'ABC-R2';
const rows = ['BLUE', 'RED'].map((sku, i) => ({
  id: 's' + i, orderId: 'order', shopId: 'shop', orderItemId: 'i' + i, status: 'SUBMITTED',
  provider: 'BEEFUL', vendorExternalOrderId: 'BF1',
  payloadSnapshot: { vendorClientOrderId: reference, bundledSubmissionIds: ['s0', 's1'], fulfillQty: i + 1,
    vendorProduct: { vendor: { id: 'v' } }, vendorCostCenter: { id: 'center' + i, sku, currency: 'USD', baseCostAmount: 999 } },
}));
let order;
beforeEach(() => {
  jest.clearAllMocks();
  order = { code: reference, strOrderId: 'BF1', cost: 20, chargeShippingFee: 6.75, status: 'in_production',
    shippingMethod: 'priority', shippingProvider: 'usps', trackingId: '9234690384072900026671',
    items: [{ sku: 'RED', quantity: 2, cost: 13.38 }, { sku: 'BLUE', quantity: 1, cost: 6.62 }] };
  jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    expect(options.method).toBe('GET');
    expect(url).toBe(credential.baseUrl + '/order?api_key=fixture&codes=ABC-R2');
    return { ok: true, json: async () => [order] };
  });
  repository.findById.mockResolvedValue(rows[0]);
  repository.listCostBundle.mockResolvedValue(rows);
  vendor.getVendorIntegrationCredential.mockResolvedValue(credential);
  finance.updateActualVendorCost.mockImplementation((_id, _cost, options) => options.persistSource('session'));
  repository.saveSubmittedVendorCost.mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

test('BeeFul uses exact line costs, allocates shipping once and passes actual amounts to Finance', async () => {
  await reconcileSubmittedCosts('s0');
  expect(finance.updateActualVendorCost).toHaveBeenCalledTimes(2);
  const costs = finance.updateActualVendorCost.mock.calls.map(call => call[1]);
  expect(costs.map(cost => cost.vendorBaseCostAmount)).toEqual([662, 1338]);
  expect(costs.map(cost => cost.shippingAmount)).toEqual([225, 450]);
  expect(costs.map(cost => cost.totalAmount)).toEqual([887, 1788]);
  expect(costs[0]).toMatchObject({ currency: 'USD', source: 'BEEFUL_ORDER_DETAIL', allocation: { vendorOrderId: 'BF1' } });
  expect(repository.saveSubmittedVendorCost).toHaveBeenCalledTimes(2);
});

test('BeeFul matches missing sibling SKUs by cost center and preserves every cent without line costs', async () => {
  const copy = structuredClone(rows);
  copy[0].payloadSnapshot.bundledItems = rows.map(row => row.payloadSnapshot);
  delete copy[1].payloadSnapshot.vendorCostCenter.sku;
  repository.listCostBundle.mockResolvedValue(copy);
  for (const item of order.items) delete item.cost;
  order.chargeShippingFee = 0.01;
  const costs = await reconcileSubmittedCosts('s0', { preview: true });
  expect(costs.reduce((sum, { cost }) => sum + cost.totalAmount, 0)).toBe(2001);
  expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
});

test.each([{ status: 'test' }, { status: 'new' }, { status: 'cancelled' }, { code: 'ABC' },
  { strOrderId: 'BF2' }, { cost: 10 }, { chargeShippingFee: null },
  { items: [{ sku: 'WRONG', quantity: 1 }, { sku: 'RED', quantity: 2 }] },
])('BeeFul refuses unverified costs %j', async patch => {
  Object.assign(order, patch);
  await expect(reconcileSubmittedCosts('s0')).rejects.toThrow();
  expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
});

const tracking = () => getTrackingAdapter('BEEFUL').fetchTrackingByExternalOrderId('BF1', {
  credential, orderExternalOrderId: deriveTrackingIdentity(rows[0]).orderExternalOrderId,
});
test('BeeFul tracks labels, pickup, delivery and cancellation using the retry reference', async () => {
  expect(await tracking()).toMatchObject({ carrier: 'USPS', shipmentStatus: 'TRACKING_PENDING', vendorShipMethod: 'priority' });
  order.shippingProvider = null;
  expect(await tracking()).toMatchObject({ trackingNumber: order.trackingId });
  order.tracking = { trackingNumber: order.trackingId, pickedUpAt: '2025-06-17T17:00:00Z' };
  expect(await tracking()).toMatchObject({ shipmentStatus: 'SHIPPED', reportedShippedAt: '2025-06-17T17:00:00.000Z' });
  order.tracking.deliveredAt = '2025-06-20T17:00:00Z';
  expect(await tracking()).toMatchObject({ shipmentStatus: 'DELIVERED' });
  order.status = 'cancelled';
  expect(await tracking()).not.toHaveProperty('trackingNumber');
});
test('BeeFul rejects contradictory tracking numbers or an unrelated order', async () => {
  order.tracking = { trackingNumber: '123456789' };
  await expect(tracking()).rejects.toThrow(/Conflicting/);
  order.strOrderId = 'BF2';
  await expect(tracking()).rejects.toThrow(/mismatched/);
});

test('BeeFul tracking requires the vendor reference even if a marketplace order ID is available', () => {
  const payloadSnapshot = { ...rows[0].payloadSnapshot, vendorClientOrderId: null, externalOrderId: 'ABC' };
  expect(() => deriveTrackingIdentity({ ...rows[0], payloadSnapshot })).toThrow('Vendor tracking identity is incomplete');
});
