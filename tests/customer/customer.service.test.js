jest.mock('../../src/modules/customer/repositories/customer.repository', () => ({
  summarize: jest.fn(), findById: jest.fn(), listCustomers: jest.fn(), saveCustomer: jest.fn(),
}));
jest.mock('../../src/modules/auth/public', () => {
  const access = require('../../src/modules/auth/services/actionAccess.service');
  return { canAction: access.canAction, allowedScopes: access.allowedScopes };
});

const repository = require('../../src/modules/customer/repositories/customer.repository');
const service = require('../../src/modules/customer/services/customer.service');

test('scopes customer summary to authorized shops', async () => {
  repository.summarize.mockResolvedValue({ total: 1 });

  await service.getSummary({}, {
    permissions: [],
    scopes: [{ scopeType: 'shop', scopeId: 'shop-1', permissions: ['CUSTOMERS:READ'] }],
  });

  expect(repository.summarize).toHaveBeenCalledWith({ shopIds: ['shop-1'] });
});

const auth = { actionRbac: true, scopes: [{ scopeType: 'shop', scopeId: 'A', permissions: [
  'CUSTOMERS:READ_DETAIL', 'CUSTOMERS:UPDATE_CARE_STATUS', 'CUSTOMERS:LIST', 'CUSTOMERS:READ',
] }] };
const customer = { _id: 'customer', name: 'test', shops: [{ shopId: 'A' }], totalCostAmount: 42 };

test('detail does not implicitly include identity, financials or timeline', async () => {
  repository.findById.mockResolvedValue(customer);
  const data = await service.getCustomerById('customer', auth);
  expect(data.id).toBe('customer');
  for (const field of ['name', 'totalCostAmount', 'latestEvents', 'latestNotes']) expect(data).not.toHaveProperty(field);
});

test('shared customers require all shops and mixed writes require both grants before persisting', async () => {
  repository.findById.mockResolvedValue({ ...customer, shops: [{ shopId: 'A' }, { shopId: 'B' }] });
  await expect(service.getCustomerById('customer', auth)).rejects.toMatchObject({ statusCode: 404 });
  repository.findById.mockResolvedValue(customer);
  await expect(service.updateCareStatus('customer', { careStatus: 'RESOLVED', note: 'extra' }, auth))
    .rejects.toMatchObject({ statusCode: 404 });
  expect(repository.saveCustomer).not.toHaveBeenCalled();
});

test('list rejects financial inference and sends shop allowlist before pagination', async () => {
  repository.listCustomers.mockResolvedValue({ items: [customer] });
  await expect(service.listCustomers({ minRevenue: 1 }, auth)).rejects.toMatchObject({ statusCode: 403 });
  await service.listCustomers({}, auth);
  expect(repository.listCustomers).toHaveBeenCalledWith({ allowedShopIds: ['A'] });
});
