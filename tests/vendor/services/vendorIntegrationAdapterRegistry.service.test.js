jest.mock('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service', () => ({
  getTrackingAdapter: jest.fn(() => ({
    fetchTrackingByExternalOrderId: jest.fn().mockRejectedValue(
      Object.assign(new Error('Not found'), { vendorHttpStatus: 404 }),
    ),
  })),
}));

const { fetchLenfulOrder, getAdapter } = require('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service');
const { toLenfulOrderDto, toVendorCostCenterDto } = require('../../../src/modules/vendor/dtos/vendor.dto');

describe('vendorIntegrationAdapterRegistry.service', () => {
  test('requires and isolates the dedicated development catalog credential', async () => {
    let read;
    let adapter;
    jest.isolateModules(() => {
      const outboundPolicy = require('../../../src/shared/utils/outboundPolicy');
      read = jest.spyOn(outboundPolicy, 'fetchReadOnly')
        .mockResolvedValue({ ok: true, json: async () => ({ code: 200, data: { result: [], total: 0 } }) });
      adapter = require('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service').getAdapter('BURGERPRINTS');
    });
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      APP_ENV: 'development',
      OUTBOUND_MODE: 'blocked',
      BURGERPRINTS_LOCAL_CATALOG_ENABLED: 'true',
      BURGERPRINTS_LOCAL_CATALOG_API_KEY: '',
    });
    const credential = { accessToken: 'stored-key', baseUrl: 'https://example.invalid' };
    try {
      await expect(adapter.fetchCatalog({ credential })).rejects.toMatchObject({ code: 'OUTBOUND_BLOCKED' });
      expect(read).not.toHaveBeenCalled();
      process.env.BURGERPRINTS_LOCAL_CATALOG_API_KEY = 'development-catalog-key';
      await expect(adapter.fetchCatalog({ credential })).resolves.toMatchObject({ items: [] });
      expect(read).toHaveBeenCalledTimes(1);
      const [url, options, policy] = read.mock.calls[0];
      expect(String(url)).toBe('https://api.burgerprints.com/v2/product?page=1&page_size=20');
      expect(options.headers['api-key']).toBe('development-catalog-key');
      expect(policy).toEqual({ enabled: true, endpoint: 'https://api.burgerprints.com/v2/product' });
    } finally {
      read.mockRestore();
      environment.restore();
    }
  });

  test('loads all pages of the BurgerPrints out-of-stock list and normalizes SKUs', async () => {
    const response = (page, sku) => ({
      ok: true,
      json: async () => ({ code: 200, data: { page, total: 2, result: [{ sku }] } }),
    });
    global.fetch = jest.fn()
      .mockResolvedValueOnce(response(1, ['USAEG18500-Black-L']))
      .mockResolvedValueOnce(response(2, ['USAEG18500-Navy-2XL', ' usAEG18500-black-l ']));
    await expect(getAdapter('BURGERPRINTS').fetchOutOfStockSkus({ credential: { accessToken: 'test-key' } }))
      .resolves.toEqual(new Set(['USAEG18500-BLACK-L', 'USAEG18500-NAVY-2XL']));
    expect(String(global.fetch.mock.calls[0][0])).toBe('https://api.burgerprints.com/v2/product/outofstock?page_size=500&page=1');
    expect(String(global.fetch.mock.calls[1][0])).toContain('page=2');
  });

  test('uses a single advertised technique as the BurgerPrints print method fallback', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ code: 200, data: { manualOptionList: [
      { id: 'clear', highlights: ['DTF', 'Worldwide Shipping'] },
      { id: 'ambiguous', highlights: ['DTF', 'DTG'] },
      { id: 'missing' },
    ] } }) });
    const methods = await getAdapter('BURGERPRINTS').fetchFacilityPrintMethods('USG5000');
    expect([...methods]).toEqual([['clear', 'DTF']]);
    const metadata = { burgerprints: { printMethod: methods.get('clear'), partnerName: 'Sierra' } };
    expect(toVendorCostCenterDto({ metadata })).toMatchObject({ printMethod: 'DTF', facilityName: 'Sierra' });
    expect(toVendorCostCenterDto({ metadata, printMethod: 'DTG' }).printMethod).toBe('DTG');
  });
  test('normalizes all country and method rates and rejects incomplete data', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { data: [
        { countryCode: 'CA', details: [{ method: 'standard', firstItemPrice: '2.00', additionalItemPrice: '1.00' }] },
        { countryCode: 'US', details: [
          { method: 'express', firstItemPrice: '16.00', additionalItemPrice: '5.00' },
          { method: 'standard', firstItemPrice: '8.05', additionalItemPrice: '2.99' },
        ] },
      ] } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { data: [
        { countryCode: 'US', details: [{ method: 'standard', firstItemPrice: '8.05', additionalItemPrice: null }] },
      ] } }) });
    const adapter = getAdapter('BURGERPRINTS');
    await expect(adapter.fetchFacilityShipping('USG18500', 'partner')).resolves.toEqual([
      { countryCode: 'CA', method: 'standard', economyAmount: 200, additionalAmount: 100 },
      { countryCode: 'US', method: 'express', economyAmount: 1600, additionalAmount: 500 },
      { countryCode: 'US', method: 'standard', economyAmount: 805, additionalAmount: 299 },
    ]);
    await expect(adapter.fetchFacilityShipping('USG18500', 'partner')).rejects.toThrow('Invalid or ambiguous');
    expect(global.fetch.mock.calls[0][0]).toContain('short_code=USG18500&tab=shipping&partnerId=partner');
  });

  test('verifies BurgerPrints credentials using its authenticated endpoint', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ is_success: true }) });
    await expect(getAdapter('BURGERPRINTS').testConnection({ credential: { accessToken: 'test-key' } }))
      .resolves.toEqual({ provider: 'BURGERPRINTS' });
    expect(global.fetch).toHaveBeenCalledWith('https://api.burgerprints.com/v2/authenticated', {
      headers: { Accept: 'application/json', 'api-key': 'test-key' },
    });
  });

  test('rejects unsuccessful BurgerPrints authentication even on HTTP 200', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ is_success: false }) });
    await expect(getAdapter('BURGERPRINTS').testConnection({ credential: { accessToken: 'bad-key' } }))
      .rejects.toThrow('BURGERPRINTS connection request failed');
  });

  test('accepts documented nested authentication and fetches paged products and details', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { is_success: true } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { page: 1, pageSize: 20, total: 1, result: [{ short_code: 'BASE', name: 'Base' }] } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { short_code: 'BASE', variations: [{ sku: 'SKU', price: '12.50' }] } }) });
    const adapter = getAdapter('BURGERPRINTS');
    const credential = { accessToken: 'test-key' };
    await expect(adapter.testConnection({ credential })).resolves.toEqual({ provider: 'BURGERPRINTS' });
    await expect(adapter.fetchCatalog({ credential })).resolves.toMatchObject({ items: [{ id: 'BASE', name: 'Base' }], pagination: { total: 1 } });
    await expect(adapter.fetchProduct({ credential, productId: 'BASE' })).resolves.toMatchObject({ variations: [{ sku: 'SKU', price: '12.50' }] });
  });

  test('searches BurgerPrints across catalog pages and returns product images', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { total: 2, result: [{ short_code: 'A', name: 'Shirt', url: 'https://example.com/a.png' }] } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { total: 2, result: [{ short_code: 'B', name: 'Hoodie', url: 'https://example.com/b.png' }] } }) });
    const result = await getAdapter('BURGERPRINTS').fetchCatalog({ credential: { accessToken: 'test-key' }, query: { q: 'hood', page: 1, limit: 20 } });
    expect(result).toEqual({ items: [{ id: 'B', sku: 'B', name: 'Hoodie', imageUrl: 'https://example.com/b.png' }], pagination: { page: 1, limit: 20, total: 1 } });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('tests Merchfox credentials with a one-order list request', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ code: 0, data: [] }),
    });

    await expect(getAdapter('MERCHFOX').testConnection({
      credential: {
        apiKey: 'app-key',
        apiSecret: 'app-secret',
        baseUrl: 'https://api.merchfox.example',
      },
    })).resolves.toEqual({ provider: 'MERCHFOX' });

    const [url, options] = global.fetch.mock.calls[0];
    expect(String(url)).toBe('https://api.merchfox.example/api/v1/orders?limit=1');
    expect(options.headers).toMatchObject({
      'X-Mfx-App-Key': 'app-key',
      'X-Mfx-App-Secret': 'app-secret',
    });
  });

  test('treats a Merchize tracking 404 as an authenticated read-only connection probe', async () => {
    await expect(getAdapter('MERCHIZE').testConnection({ credential: { accessToken: 'token' } }))
      .resolves.toEqual({ provider: 'MERCHIZE' });
  });

  test('tests Mangotee credentials with a production-lines request', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: true, data: { items: [{ id: 'line-1', name: 'LUMI', is_active: true }] } }),
    });

    await expect(getAdapter('MANGOTEE').testConnection({
      credential: {
        accessToken: 'mangotee-api-key',
        baseUrl: 'https://v3.mangoteeprints.com/api/public/v1',
      },
    })).resolves.toEqual({ provider: 'MANGOTEE' });

    const [url, options] = global.fetch.mock.calls[0];
    expect(String(url)).toBe('https://v3.mangoteeprints.com/api/public/v1/production-lines');
    expect(options.headers).toMatchObject({
      'X-API-Key': 'mangotee-api-key',
      Accept: 'application/json',
    });
  });

  test('treats Merchize Order not found response as an authenticated connection probe', async () => {
    const tracking = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
    tracking.getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockRejectedValue(
        Object.assign(new Error('MERCHIZE tracking request failed'), {
          vendorHttpStatus: 200,
          vendorMessage: 'Order not found.',
        }),
      ),
    });

    await expect(getAdapter('MERCHIZE').testConnection({ credential: { accessToken: 'token' } }))
      .resolves.toEqual({ provider: 'MERCHIZE' });
  });

  test('keeps Lenful customer addresses and client details out of the API DTO', () => {
    const result = toLenfulOrderDto({
      id: 'lenful-1',
      order_number: 'AMZ-1',
      shipping_address: { address_1: 'Private address' },
      client_details: { browser_ip: '127.0.0.1' },
    });

    expect(result).toMatchObject({ id: 'lenful-1', orderNumber: 'AMZ-1' });
    expect(result).not.toHaveProperty('shippingAddress');
    expect(result).not.toHaveProperty('clientDetails');
  });

  test('queries the Lenful order list by exact order number without exposing the credential', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{
          id: 'lenful-1',
          order_number: 'AMZ-1',
          status: 'Pending',
          currency: 'USD',
          total_price: 24.5,
          shipping_method: { name: 'Standard', price: 4.5 },
          shipping_address: { address_1: 'Private address' },
          client_details: { browser_ip: '127.0.0.1' },
          line_items: [{ id: 'line-1', product_name: 'Tee', quantity: 1, variant: { sku: 'LF-TEE-M' } }],
        }],
      }),
    });

    const order = await fetchLenfulOrder({
      credential: {
        accessToken: 'secret-token',
        baseUrl: 'https://s-lencam.lenful.com/api',
        orderEndpointUrl: 'https://lenful.example.test/api/order/list',
      },
      orderNumber: 'AMZ-1',
    });
    expect(order).toMatchObject({ id: 'lenful-1', order_number: 'AMZ-1', status: 'Pending' });

    const [url, options] = global.fetch.mock.calls[0];
    expect(String(url)).toContain('https://lenful.example.test/api/order/list?page=1&limit=1');
    expect(options).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer secret-token' } });
    expect(JSON.parse(options.body)).toMatchObject({ keyword: 'AMZ-1', keywordType: 'order' });
  });
});

test('exposes MangoTee production lines from the provider API', () => {
  expect(getAdapter('MANGOTEE')).toEqual(expect.objectContaining({ fetchProductionLines: expect.any(Function) }));
});
