jest.mock('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository', () => ({
  findById: jest.fn(), listCostBundle: jest.fn(), saveSubmittedVendorCost: jest.fn(),
}));
jest.mock('../../../src/modules/finance/public', () => ({ updateActualVendorCost: jest.fn() }));
jest.mock('../../../src/modules/vendor/public', () => ({
  getVendorIntegrationCredential: jest.fn(), listActiveVendorCostCentersByIds: jest.fn(),
}));
jest.mock('../../../src/modules/vendorSubmission/services/submitAdapters/registry', () => ({ getAdapter: jest.fn() }));

const repo = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const finance = require('../../../src/modules/finance/public');
const vendor = require('../../../src/modules/vendor/public');
const registry = require('../../../src/modules/vendorSubmission/services/submitAdapters/registry');
const { reconcileSubmittedCosts } = require('../../../src/modules/vendorSubmission/services/vendorOrderCost.service');

const preview = options => reconcileSubmittedCosts('s1', { preview: true, ...options });
const fetchOrderDetail = jest.fn();
let row, detail, original, billed;
beforeEach(() => {
  jest.resetAllMocks();
  original = { _id: 'c1', sku: 'A-L', vendorProductId: 'prod', vendorId: 'v',
    standardColor: 'Green', standardSize: 'L', currency: 'USD' };
  billed = { ...original, _id: 'c2', sku: 'B-L' };
  row = { _id: 's1', orderItemId: 'i', orderId: 'o', shopId: 'shop', status: 'SUBMITTED',
    vendorProductId: 'prod', vendorCostCenterId: 'c1', provider: 'BURGERPRINTS',
    vendorExternalOrderId: 'bp', vendorOrderCode: 'code',
    payloadSnapshot: { vendorClientOrderId: 'ref', vendorProduct: { vendor: { id: 'v' } },
      vendorCostCenter: { id: 'c1', sku: 'A-L', currency: 'USD' }, fulfillQty: 1 } };
  detail = { id: 'bp', reference_id: 'ref', payment_state: 'Paid', currency: 'USD', items: [
    { sku: 'B-L', quantity: 1, currency: 'USD', sub_amount: '15.75', shipping_fee: '8.54', tax_amount: 0, amount: '24.29' },
  ] };
  repo.findById.mockResolvedValue(row);
  repo.listCostBundle.mockResolvedValue([row]);
  vendor.listActiveVendorCostCentersByIds.mockResolvedValue([billed, original]);
  registry.getAdapter.mockReturnValue({ fetchOrderDetail });
  fetchOrderDetail.mockImplementation(async () => detail);
});

test('only an explicitly verified billed variant can replace a single-item SKU for costing', async () => {
  await expect(preview()).rejects.toThrow('does not match submission');
  const [{ cost }] = await preview({ billedCostCenterId: 'c2' });
  expect(vendor.getVendorIntegrationCredential).toHaveBeenCalledWith('v', 'BURGERPRINTS', { refreshIfExpiring: false });
  expect(cost).toMatchObject({ totalAmount: 2429, allocation: {
    vendorOrderId: 'bp', submittedSku: 'A-L', billedSku: 'B-L', billedCostCenterId: 'c2',
  } });
  expect(row.payloadSnapshot.vendorCostCenter.sku).toBe('A-L');
  expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
});

test.each(['standardColor', 'standardSize', 'vendorId', 'vendorProductId', 'currency', 'sku'])(
  'rejects a different billed %s', async key => {
    billed[key] = 'different';
    await expect(reconcileSubmittedCosts('s1', { billedCostCenterId: 'c2' })).rejects.toThrow();
    expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
  },
);

test('a reviewed SKU does not override payment state, quantity or order reference', async () => {
  for (const change of [{ payment_state: 'Unpaid' }, { reference_id: 'other' },
    { items: [{ ...detail.items[0], quantity: 2 }] }]) {
    fetchOrderDetail.mockResolvedValueOnce({ ...detail, ...change });
    await expect(preview({ billedCostCenterId: 'c2' })).rejects.toThrow();
  }
});

test('requires a refunded prior order for the same item before replacing a BurgerPrints charge', async () => {
  detail.items[0].sku = 'A-L';
  const old = { ...row, _id: 'old', vendorExternalOrderId: 'prior', status: 'CANCELLED',
    payloadSnapshot: { ...row.payloadSnapshot, vendorClientOrderId: 'old-ref' } };
  repo.listCostBundle.mockImplementation(async query => query.vendorExternalOrderId === 'prior' ? [old] : [row]);
  const receipt = { id: 'prior', reference_id: 'old-ref', payment_state: 'refunded', status: 'Cancelled' };
  fetchOrderDetail.mockImplementation(async id => id === 'prior' ? receipt : detail);
  const options = { cancelledVendorOrderId: 'prior' };
  await expect(preview(options)).resolves.toMatchObject([{ cost: { allocation: { replacesVendorOrderId: 'prior' } } }]);
  for (const change of [{ payment_state: 'Paid' }, { reference_id: 'different' }, { status: 'Processing' }]) {
    fetchOrderDetail.mockImplementationOnce(async () => detail).mockImplementationOnce(async () => ({ ...receipt, ...change }));
    await expect(reconcileSubmittedCosts('s1', options)).rejects.toThrow();
  }
  old.orderItemId = 'another';
  await expect(preview(options)).rejects.toThrow();
  expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
});

test('Merchize code-only fallback requires the exact vendor order, SKU and quantity', async () => {
  row.provider = 'MERCHIZE';
  detail = { matchedByCode: true, _id: 'bp', code: 'code', order_status: 'shipping',
    fulfillment_cost: { total: 15.3, fulfillment_cost: 14.5, shipping_cost: 0, currency: 'USD' },
    items: [{ sku: 'A-L', quantity: 1 }] };
  await expect(preview()).resolves.toMatchObject([{ cost: {
    totalAmount: 1530, allocation: { vendorOrderId: 'bp', matchedByCode: true },
  } }]);
  expect(fetchOrderDetail).toHaveBeenCalledWith('bp', expect.objectContaining({ allowCodeLookup: true }));
  for (const change of [{ _id: 'other' }, { code: 'different' }, { items: [{ sku: 'bad', quantity: 1 }] },
    { items: [{ sku: 'A-L', quantity: 2 }] }, { external_number: 'other' }]) {
    fetchOrderDetail.mockResolvedValueOnce({ ...detail, ...change });
    await expect(reconcileSubmittedCosts('s1')).rejects.toThrow();
  }
  expect(finance.updateActualVendorCost).not.toHaveBeenCalled();
});
