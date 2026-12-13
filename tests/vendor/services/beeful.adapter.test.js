const { getAdapter } = require('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service');
const { toBeefulOrderDto } = require('../../../src/modules/vendor/dtos/vendor.dto');

const credential = { accessToken: 'test-secret', baseUrl: 'https://be.grabink.co/api/external' };
const adapter = getAdapter('BEEFUL');
const reply = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });

afterEach(() => jest.restoreAllMocks());

test('BeeFul uses GET with api-key for the catalog and preserves zero stock', async () => {
  const rows = [
    { variant_id: 1, name: 'Shirt', sku: 'A-S', stock: 3 },
    { variant_id: 2, name: 'Shirt', sku: 'A-M', stock: 0, api_key: 'private' },
  ];
  const request = jest.spyOn(global, 'fetch').mockResolvedValue(reply(rows));
  await expect(adapter.testConnection({ credential })).resolves.toEqual({ provider: 'BEEFUL' });
  const result = await adapter.fetchCatalog({ credential, query: { q: 'shirt', page: 2, limit: 1 } });
  expect(request).toHaveBeenCalledWith(credential.baseUrl + '/order/products?api-key=test-secret',
    expect.objectContaining({ method: 'GET', redirect: 'error' }));
  expect(result).toMatchObject({ items: [{ variant_id: 2, sku: 'A-M', stock: 0 }], pagination: { total: 2, page: 2 } });
  expect(result.items[0]).not.toHaveProperty('api_key');
});

test('BeeFul order detail uses api_key and omits buyer details', async () => {
  const request = jest.spyOn(global, 'fetch').mockResolvedValue(reply({
    code: 'ABC-1', customerName: 'Private', cost: 7.16, chargeShippingFee: 0.5, trackingId: '9400',
    items: [{ sku: 'A-S', quantity: 2, frontDesignUrl: 'private' }],
  }));
  const order = toBeefulOrderDto(await adapter.fetchOrder({ credential, orderNumber: 'ABC-1' }));
  expect(request).toHaveBeenCalledWith(credential.baseUrl + '/order/ABC-1?api_key=test-secret',
    expect.objectContaining({ method: 'GET', redirect: 'error' }));
  expect(order).toMatchObject({ cost: 7.16, chargeShippingFee: 0.5, trackingId: '9400', items: [{ sku: 'A-S', quantity: 2 }] });
  expect(JSON.stringify(order)).not.toMatch(/private/i);
  await expect(adapter.fetchOrder({ credential, orderNumber: 'ABC-2' })).rejects.toThrow();
});

test('BeeFul prevents GET cancellation, leaking keys and accepting invalid responses', async () => {
  const request = jest.spyOn(global, 'fetch').mockResolvedValueOnce(reply({ message: credential.accessToken }, 401))
    .mockResolvedValueOnce(reply({})).mockRejectedValueOnce(new Error('URL includes test-secret'));
  for (const orderNumber of ['cancel/ABC', 'cancel%2FABC', '..', 'cancel', 'products']) {
    await expect(adapter.fetchOrder({ credential, orderNumber })).rejects.toThrow();
  }
  await expect(adapter.testConnection({ credential: { ...credential, baseUrl: 'https://example.com' } })).rejects.toThrow();
  await expect(adapter.testConnection({ credential: {} })).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  await expect(adapter.testConnection({ credential })).rejects.toThrow(/401/);
  await expect(adapter.testConnection({ credential })).rejects.toThrow(/catalog/i);
  await expect(adapter.testConnection({ credential })).rejects.toThrow(/^BeeFul request failed$/);
});

test('BeeFul stock totals repeated SKUs and rejects missing or insufficient inventory', () => {
  const stock = new Map([['A', 3], ['B', 0]]);
  const a = { sku: 'A', quantity: 2 };
  expect(() => adapter.assertStock(stock, [a, { sku: 'a', quantity: 1 }])).not.toThrow();
  expect(() => adapter.assertStock(stock, [a, a])).toThrow(/need 4, available 3/);
  expect(() => adapter.assertStock(stock, [a, { sku: 'B', quantity: 1 }])).toThrow(/out of stock/);
  expect(() => adapter.assertStock(stock, [{ sku: 'C', quantity: 1 }])).toThrow(/cannot verify/);
  expect(() => adapter.assertStock(stock, [{ sku: 'A', quantity: 0 }])).toThrow(/quantity/);
});
