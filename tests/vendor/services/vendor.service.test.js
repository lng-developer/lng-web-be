jest.mock('../../../src/modules/vendor/repositories/vendor.repository', () => ({
  create: jest.fn(),
  createMany: jest.fn(),
  listActiveBeefulIds: jest.fn().mockResolvedValue([]),
  findByCode: jest.fn(),
  findById: jest.fn(),
  findByProductAndCode: jest.fn(),
  list: jest.fn(),
  listActive: jest.fn(),
  listActiveIntegrationBindings: jest.fn(),
  update: jest.fn(),
  deleteById: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/repositories/vendorProduct.repository', () => ({
  create: jest.fn(),
  createMany: jest.fn(),
  findByCode: jest.fn(),
  findById: jest.fn(),
  list: jest.fn(),
  cursorAllForExport: jest.fn(),
  listActiveByIds: jest.fn(),
  listActiveByProductTypeGroup: jest.fn(),
  listTwinklprintStockProducts: jest.fn().mockResolvedValue([]),
  listActiveByVendor: jest.fn(),
  listUnassignedForMigration: jest.fn(),
  assignProductTypeGroupByLegacyIds: jest.fn(),
  assignProductTypeGroupByIds: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/repositories/vendorCostCenter.repository', () => ({
  bulkUpsertTwinklprint: jest.fn(),
  bulkUpsertBurgerprints: jest.fn(),
  bulkAppendBurgerprintsShipping: jest.fn(),
  bulkSetMangoteeProductionLines: jest.fn(),
  updateBurgerprintsFacilities: jest.fn(),
  countByProduct: jest.fn(),
  create: jest.fn(),
  createMany: jest.fn(),
  findById: jest.fn(),
  findByProductAndCode: jest.fn(),
  list: jest.fn(),
  cursorAllForExport: jest.fn(),
  listActiveByProduct: jest.fn(),
  listActiveByProducts: jest.fn(),
  listActiveMatchProbesByProducts: jest.fn(),
  listActiveByIds: jest.fn(),
  listFacilitiesByIds: jest.fn(),
  listOptionsByProduct: jest.fn(),
  listOptionDimensionsByProduct: jest.fn(),
  search: jest.fn(),
  update: jest.fn(),
  updateIfVersion: jest.fn(),
  listByProduct: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/repositories/vendorIntegrationConfig.repository', () => ({
  findByProviderKey: jest.fn(),
  findByVendorId: jest.fn(),
  deleteByVendorId: jest.fn(),
  upsertByVendorAndProvider: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service', () => ({
  getAdapter: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/repositories/vendorMigrationReview.repository', () => ({
  list: jest.fn(),
  countPending: jest.fn(),
  assignProductTypeGroup: jest.fn(),
  upsert: jest.fn(),
}));

jest.mock('../../../src/modules/catalog/public', () => ({
  getProductTypeGroupById: jest.fn(),
  listActiveProductTypeGroupOptions: jest.fn(),
  findProductTypeGroupByCode: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn(),
}));

const errorCodes = require('../../../src/shared/constants/errorCodes');
const catalogPublic = require('../../../src/modules/catalog/public');
const vendorRepository = require('../../../src/modules/vendor/repositories/vendor.repository');
const productRepository = require('../../../src/modules/vendor/repositories/vendorProduct.repository');
const costCenterRepository = require('../../../src/modules/vendor/repositories/vendorCostCenter.repository');
const VendorCostCenter = require('../../../src/modules/vendor/models/vendorCostCenter.model');
const integrationRepository = require('../../../src/modules/vendor/repositories/vendorIntegrationConfig.repository');
const integrationAdapterRegistry = require('../../../src/modules/vendor/services/vendorIntegrationAdapterRegistry.service');
const migrationReviewRepository = require('../../../src/modules/vendor/repositories/vendorMigrationReview.repository');
const auditPublic = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/vendor/services/vendor.service');

function mockCursor(rows) {
  let index = 0;
  return {
    next: jest.fn(async () => rows[index++] || null),
    async *[Symbol.asyncIterator]() {
      yield* rows;
    },
  };
}

describe('vendor.service', () => {
  const vendorId = '660000000000000000000501';
  const productId = '660000000000000000000601';
  const costCenterId = '660000000000000000000701';
  const groupId = '660000000000000000000301';

  test('connects TwinklPrint with an encrypted token and imports authoritative SKU prices', async () => {
    const adapter = require('../../../src/modules/vendor/services/twinklprint.adapter');
    integrationAdapterRegistry.getAdapter.mockReturnValue(adapter);
    const metadata = { printTech: 'DTG Print', printSize: '14x16', shippingMethod: 'Standard' };
    const settings = { mode: 'NATIVE', adapterKey: 'TWINKLPRINT', baseUrl: adapter.baseUrl,
      authType: 'API_KEY', accessToken: 'only-for-test', metadata };
    await expect(service.updateVendorIntegrationConfig(vendorId, { ...settings, baseUrl: 'http://example.com' })).rejects.toThrow('API_KEY');
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async patch => patch);
    const dto = await service.updateVendorIntegrationConfig(vendorId, settings);
    expect(JSON.stringify(dto)).not.toContain(settings.accessToken);
    const stored = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValue({ ...stored, _id: vendorId, status: 'CONNECTED' });
    integrationRepository.update.mockImplementationOnce(async (_, patch) => ({ ...stored, ...patch }));
    const originalFetch = global.fetch;
    const ok = data => ({ ok: true, json: async () => ({ data, pagination: { total: 1 } }) });
    global.fetch = jest.fn().mockResolvedValueOnce(ok(['DTG Print'])).mockResolvedValueOnce(ok(['14x16']))
      .mockResolvedValueOnce(ok(['Standard'])).mockResolvedValueOnce(ok([{ product_code: 'T1', name: 'Tee' }]))
      .mockResolvedValueOnce(ok([{ product_code: 'T1', name: 'Tee', category: 'Shirt', sub_category: 'Unisex',
        url_images: 'https://example.com/t.jpg', print_services: [{ name: 'Second Side', print_tech: 'DTF Print' }] }]))
      .mockResolvedValueOnce(ok([{ sku: 'TEE-L', price: 12, size: 'L', color: 'Red', stock: false,
        print_services: [{ name: 'Second Side', service_price: 3.6, price: 13.32, print_tech: 'DTF Print' }] }]));
    try {
      await expect(service.testVendorIntegrationConnection(vendorId)).resolves.toMatchObject({ status: 'CONNECTED' });
      await expect(service.getVendorIntegrationAssignment(vendorId)).resolves.toMatchObject({ metadata });
      const catalog = await service.getTwinklprintCatalog(vendorId, { q: 'Tee' });
      expect(catalog.items).toMatchObject([{ id: 'T1', name: 'Tee' }]);
      productRepository.findByCode.mockResolvedValueOnce({ _id: productId, vendorId, name: 'Tee', metadata: { keep: true } });
      productRepository.update.mockImplementationOnce(async (_, patch) => ({ ...patch, _id: productId, vendorId }));
      costCenterRepository.listByProduct.mockResolvedValueOnce([]);
      costCenterRepository.bulkUpsertTwinklprint.mockResolvedValueOnce({ upsertedCount: 0, modifiedCount: 1, matchedCount: 1 });
      await expect(service.importTwinklprintCatalogProducts({ vendorId, products: catalog.items }))
        .resolves.toMatchObject({ updatedProducts: 1, updatedCostCenters: 1, failed: [] });
      expect(productRepository.update).toHaveBeenCalledWith(productId, expect.objectContaining({
        imageUrl: 'https://example.com/t.jpg', metadata: { keep: true, twinklprint: expect.objectContaining({
          category: 'Shirt', subCategory: 'Unisex', printTech: 'DTF Print',
        }) },
      }));
      expect(costCenterRepository.bulkUpsertTwinklprint).toHaveBeenCalledWith(vendorId, productId, [expect.objectContaining({
        sku: 'TEE-L', baseCostAmount: 1200, printMethod: 'DTF', status: 'INACTIVE',
        additionalCosts: { twoSidedPrintAmount: 360 },
        twinklprint: expect.objectContaining({ stock: false, printTech: 'DTF Print',
          printServices: [expect.objectContaining({ name: 'Second Side', service_price: 3.6 })] }),
      })]);
      const prior = { _id: costCenterId, __v: 2, code: 'TEE-L', sku: 'TEE-L', currency: 'USD', baseCostAmount: 1200,
        metadata: { twinklprint: { printTech: 'DTF Print' } }, domesticShipping: { economyAmount: 500 },
        additionalCosts: { twoPositionPrintAmount: 250, twoSidedPrintAmount: 0 } };
      const services = [0, 3.6, 3.6].map(service_price => ({ name: 'Second Side', print_tech: 'DTF Print', service_price }));
      services.push({ name: 'Second Side', print_tech: 'DTG Print', service_price: 7 });
      services.push(...[0, 3.6].map(service_price => ({ name: 'Sleeve Area', print_tech: 'DTF Print', service_price })));
      const product = { _id: productId, externalProductId: 'T1', code: 'T1', status: 'ACTIVE',
        vendorId: { _id: vendorId, status: 'ACTIVE', code: 'TWINKLPRINT' } };
      for (const [usePaidSecondSide, usePaidSleeveArea] of [[false, false], [true, false], [false, true]]) {
        productRepository.findById.mockResolvedValueOnce(product);
        costCenterRepository.listByProduct.mockResolvedValueOnce([prior, { sku: 'MISSING' }]);
        costCenterRepository.bulkUpsertTwinklprint.mockResolvedValueOnce({ upsertedCount: 0, modifiedCount: 1, matchedCount: 1 });
        global.fetch.mockResolvedValueOnce(ok([{ product_code: 'T1', name: 'Tee', print_services: [{ print_tech: 'DTF Print' }] }]))
          .mockResolvedValueOnce(ok([{ sku: 'TEE-L', price: 12, print_services: services }]));
        await expect(service.syncVendorProductFromIntegration(productId, {}, { usePaidSecondSide, usePaidSleeveArea }))
          .resolves.toMatchObject({ matched: 1, updated: 1, missing: ['MISSING'] });
        const [saved] = costCenterRepository.bulkUpsertTwinklprint.mock.calls.at(-1)[2];
        if (!usePaidSecondSide && !usePaidSleeveArea) {
          expect(saved.additionalCosts).toBeUndefined();
          expect(saved.costRateHistory).toBeUndefined();
        } else {
          expect(saved.additionalCosts).toEqual({
            twoPositionPrintAmount: usePaidSleeveArea ? 360 : 250,
            twoSidedPrintAmount: usePaidSecondSide ? 360 : 0,
          });
          expect(saved.costRateHistory).toHaveLength(2);
          expect(saved.costRateHistory[0].additionalCosts.twoSidedPrintAmount).toBe(0);
          expect(saved.costRateHistory[0].additionalCosts.twoPositionPrintAmount).toBe(250);
          expect(saved.costRateHistory[1].domesticShipping.economyAmount).toBe(500);
        }
      }
      productRepository.findById.mockResolvedValueOnce(product);
      costCenterRepository.listByProduct.mockResolvedValueOnce([prior]);
      global.fetch.mockResolvedValueOnce(ok([{ product_code: 'T1', name: 'Tee', print_services: [{ print_tech: 'DTG Print' }] }]))
        .mockResolvedValueOnce(ok([{ sku: 'TEE-L', price: 15 }]));
      await expect(service.syncVendorProductFromIntegration(productId, {})).rejects.toThrow('print technology changed');
      expect(costCenterRepository.bulkUpsertTwinklprint).toHaveBeenCalledTimes(4);
    } finally {
      global.fetch = originalFetch;
      integrationRepository.findByVendorId.mockReset();
    }
  });

  test('checks TwinklPrint variants by product and technology, refreshes before dispatch and rejects unknown stock', async () => {
    const adapter = require('../../../src/modules/vendor/services/twinklprint.adapter');
    integrationAdapterRegistry.getAdapter.mockReturnValue(adapter);
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async patch => patch);
    await service.updateVendorIntegrationConfig(vendorId, {
      mode: 'NATIVE', adapterKey: 'TWINKLPRINT', baseUrl: adapter.baseUrl, authType: 'API_KEY',
      accessToken: 'only-for-test', metadata: { printTech: 'DTG Print', printSize: '14x16', shippingMethod: 'Standard' },
    });
    const stored = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValue({ ...stored, status: 'CONNECTED' });
    const vendor = { _id: vendorId, providerKey: 'TWINKLPRINT', status: 'ACTIVE' };
    const product = { _id: productId, vendorId: vendor, status: 'ACTIVE', externalProductId: 'TEE',
      metadata: { twinklprint: { printTech: 'DTF Print' } } };
    const rows = ['BLUE', 'RED', 'GRAY', 'BLACK', 'MISSING'].map(sku => ({ sku, vendorSize: 'L', vendorColor: sku }));
    productRepository.findById.mockResolvedValue(product);
    costCenterRepository.listOptionsByProduct.mockResolvedValue(rows);
    const original = global.fetch;
    const page = (data, total = data.length) => ({ ok: true, json: async () => ({ data, pagination: { total } }) });
    global.fetch = jest.fn()
      .mockResolvedValueOnce(page([{ sku: 'blue', stock: true }, { sku: 'RED', stock: false, status: 'Active' }], 4))
      .mockResolvedValueOnce(page([{ sku: 'GRAY', stock: null }, { sku: 'BLACK', stock: true, status: 'Disabled' }], 4));
    try {
      const [available, options] = await Promise.all([
        service.filterAvailableVendorCostCenters(vendor, rows, { product }),
        service.getVendorProductOptions(productId),
      ]);
      expect(available).toEqual([rows[0]]);
      expect(options.options.colors).toEqual(['BLUE']);
      costCenterRepository.listOptionDimensionsByProduct.mockResolvedValueOnce([{ size: 'L', color: 'BLUE' }]);
      await service.getVendorProductOptions(productId, { scope: 'dimensions' });
      expect(costCenterRepository.listOptionDimensionsByProduct).toHaveBeenCalledWith(productId, { skus: ['BLUE'] });
      productRepository.listTwinklprintStockProducts.mockResolvedValueOnce([product]);
      costCenterRepository.search.mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 2 });
      await service.searchVendorCostCenters({ vendorProductId: productId, limit: 2 });
      expect(costCenterRepository.search).toHaveBeenCalledWith(expect.objectContaining({
        stockFilters: [{ productId, skus: ['BLUE'] }],
      }));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][0]).toContain('/skus/TEE?page=2&limit=1000&print_tech=DTF+Print');
      const credential = { vendorId, accessToken: 'only-for-test' };
      const blue = { productCode: 'TEE', sku: 'BLUE', printTech: 'DTF Print' };
      const red = { ...blue, sku: 'RED' };
      fetch.mockResolvedValueOnce(page([{ sku: 'BLUE', stock: false }, { sku: 'RED', stock: true }]));
      await expect(service.assertTwinklprintStock(credential, [red, blue])).rejects.toThrow(/BLUE.*out of stock/);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(await service.filterAvailableVendorCostCenters(vendor, rows, { product })).toEqual([rows[1]]);
      fetch.mockResolvedValueOnce(page([{ sku: 'BLUE', stock: null }]));
      await expect(service.assertTwinklprintStock(credential, [blue])).rejects.toThrow(/verify.*BLUE/);
      fetch.mockResolvedValueOnce(page([{ sku: 'RED', stock: true }]));
      await expect(service.assertTwinklprintStock(credential, [blue])).rejects.toThrow(/verify.*BLUE/);
      fetch.mockRejectedValueOnce(new Error('offline'));
      await expect(service.assertTwinklprintStock(credential, [blue])).rejects.toThrow();
      expect(await service.filterAvailableVendorCostCenters(vendor, rows, { product })).toEqual([]);
      fetch.mockResolvedValueOnce(page([{ sku: 'BLUE', stock: null }]));
      await expect(service.filterAvailableVendorCostCenters(vendor, [rows[0]], { product, fresh: true }))
        .rejects.toThrow(/verify.*BLUE/);
      fetch.mockResolvedValueOnce(page([{ sku: 'BLUE', stock: true }]));
      await expect(service.assertTwinklprintStock(credential, [blue])).resolves.toBeUndefined();
    } finally {
      global.fetch = original;
      integrationRepository.findByVendorId.mockReset();
    }
  });

  test('rejects an incomplete or repeated TwinklPrint stock page even after a matching SKU', async () => {
    const adapter = require('../../../src/modules/vendor/services/twinklprint.adapter');
    const original = global.fetch;
    const page = data => ({ ok: true, json: async () => ({ data, pagination: { total: 2 } }) });
    global.fetch = jest.fn().mockResolvedValue(page([{ sku: 'BLUE', stock: true }]));
    try {
      const check = () => adapter.fetchStock({ accessToken: 'test' }, 'TEE', 'DTF Print');
      await expect(check()).rejects.toThrow(/Invalid TwinklPrint SKU/);
      fetch.mockResolvedValueOnce(page([{ sku: 'BLUE', stock: true }])).mockResolvedValueOnce(page([]));
      await expect(check()).rejects.toThrow(/Incomplete TwinklPrint SKU list/);
    } finally {
      global.fetch = original;
    }
  });

  test('shares BurgerPrints stock checks across concurrent requests and leaves other vendors alone', async () => {
    const burgerprintsId = '660000000000000000000599';
    const burgerprints = { _id: burgerprintsId, code: 'BURGERPRINTS' };
    const settings = {
      vendorId: burgerprintsId, providerKey: 'BURGERPRINTS', baseUrl: 'https://api.burgerprints.com/v2',
    };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (update) => update);
    await service.updateVendorIntegrationConfig(burgerprintsId, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const cfg = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...cfg, ...settings, status: 'CONNECTED' });
    const fetchOutOfStockSkus = jest.fn().mockResolvedValue(new Set(['AS-XL']));
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchOutOfStockSkus });
    const choices = [{ sku: 'As-XL' }, { sku: 'ZI-XL' }];
    const results = await Promise.all([
      service.filterAvailableVendorCostCenters(burgerprints, choices),
      service.filterAvailableVendorCostCenters(burgerprints, choices),
      service.filterAvailableVendorCostCenters({ code: 'OTHER' }, choices),
    ]);
    expect(results).toEqual([[choices[1]], [choices[1]], choices]);
    expect(fetchOutOfStockSkus).toHaveBeenCalledTimes(1);
  });

  test('BurgerPrints dropdowns wait for stock, share the five-minute cache and keep any available facility', async () => {
    const id = '660000000000000000000597';
    const vendor = { _id: id, code: 'BURGERPRINTS', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId: vendor, status: 'ACTIVE' });
    const settings = { vendorId: id, providerKey: 'BURGERPRINTS', baseUrl: 'https://api.burgerprints.com/v2' };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async update => update);
    await service.updateVendorIntegrationConfig(id, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const config = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValue({ ...config, ...settings, status: 'CONNECTED' });
    const fetchOutOfStockSkus = jest.fn()
      .mockResolvedValueOnce(new Set(['GREEN-XL', 'GREEN-L', 'FOREST-1']))
      .mockResolvedValueOnce(new Set(['GREEN-XL', 'GREEN-L', 'FOREST-1', 'FOREST-2']));
    integrationAdapterRegistry.getAdapter.mockReturnValue({ fetchOutOfStockSkus });
    costCenterRepository.listOptionDimensionsByProduct.mockResolvedValue([
      { size: 'XL', color: 'Heather Dark Green', skus: ['green-xl'] },
      { size: 'L', color: 'Heather Dark Green', skus: ['GREEN-L'] },
      { size: 'XL', color: 'Forest', skus: ['FOREST-1', 'FOREST-2'] },
    ]);
    const dimensions = () => service.getVendorProductOptions(productId, { scope: 'dimensions' });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const result = await dimensions();
      expect(result.options).toEqual({ sizes: ['XL'], colors: ['Forest'] });
      expect(result.combinations).toEqual([{ size: 'XL', color: 'Forest' }]);
      expect(result.outOfStock).toBeUndefined();
      clock.mockReturnValue(300999);
      expect(await dimensions()).toEqual(result);
      expect(fetchOutOfStockSkus).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(301000);
      await expect(dimensions()).resolves.toMatchObject({
        options: { sizes: [], colors: [] }, combinations: [], outOfStock: true,
      });
      expect(fetchOutOfStockSkus).toHaveBeenCalledTimes(2);
      costCenterRepository.listOptionDimensionsByProduct.mockResolvedValueOnce([]);
      expect((await dimensions()).outOfStock).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  test('returns scoped quotes while refreshing cold stock, then removes unavailable SKUs', async () => {
    const burgerprintsId = '660000000000000000000598';
    const vendor = { _id: burgerprintsId, code: 'BURGERPRINTS', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId: vendor, status: 'ACTIVE' });
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      { _id: costCenterId, sku: 'FIRST', standardSize: 'L', standardColor: 'Blue' },
      { _id: 'second', sku: 'SECOND', standardSize: 'L', standardColor: 'Blue' },
    ]);
    const settings = {
      vendorId: burgerprintsId, providerKey: 'BURGERPRINTS', baseUrl: 'https://api.burgerprints.com/v2',
    };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (update) => update);
    await service.updateVendorIntegrationConfig(burgerprintsId, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const config = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...config, ...settings, status: 'CONNECTED' });
    let completeStock;
    const fetchOutOfStockSkus = jest.fn(() => new Promise(resolve => { completeStock = resolve; }));
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchOutOfStockSkus });

    const query = { scope: 'selection', size: 'L', color: 'Blue' };
    const first = await service.getVendorProductOptions(productId, query);
    expect(first.stockRefreshing).toBe(true);
    expect(first.outOfStock).toBeUndefined();
    expect(first.candidates.map(row => row.sku)).toEqual(['FIRST', 'SECOND']);
    await new Promise(resolve => setImmediate(resolve));
    completeStock(new Set(['FIRST']));
    await new Promise(resolve => setImmediate(resolve));

    const refreshed = await service.getVendorProductOptions(productId, query);
    expect(refreshed.stockRefreshing).toBeUndefined();
    expect(refreshed.candidates.map(row => row.sku)).toEqual(['SECOND']);
    expect(refreshed.outOfStock).toBeUndefined();

    costCenterRepository.listOptionsByProduct.mockResolvedValueOnce([
      { _id: costCenterId, sku: 'FIRST', standardSize: 'L', standardColor: 'Blue' },
    ]);
    await expect(service.getVendorProductOptions(productId, query)).resolves.toMatchObject({
      candidates: [], outOfStock: true,
    });
    costCenterRepository.listOptionsByProduct.mockResolvedValueOnce([]);
    expect((await service.getVendorProductOptions(productId, query)).outOfStock).toBeUndefined();
    expect(fetchOutOfStockSkus).toHaveBeenCalledTimes(1);
  });

  test('starts cold BurgerPrints stock lookup before the full quote rows arrive', async () => {
    const burgerprintsId = '660000000000000000000595';
    const vendor = { _id: burgerprintsId, code: 'BURGERPRINTS', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValueOnce({ _id: productId, vendorId: vendor, status: 'ACTIVE' });
    const settings = {
      vendorId: burgerprintsId, providerKey: 'BURGERPRINTS', baseUrl: 'https://api.burgerprints.com/v2',
    };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (update) => update);
    await service.updateVendorIntegrationConfig(burgerprintsId, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const config = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...config, ...settings, status: 'CONNECTED' });

    let resolveRows;
    costCenterRepository.listOptionsByProduct.mockReturnValueOnce(new Promise(resolve => { resolveRows = resolve; }));
    let resolveStock;
    const stock = new Promise(resolve => { resolveStock = resolve; });
    const fetchOutOfStockSkus = jest.fn(() => stock);
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchOutOfStockSkus });

    const reply = service.getVendorProductOptions(productId, {
      orderedAt: '2026-01-01T00:00:00.000Z', size: 'L', color: 'Blue',
    });
    let completed = false;
    void reply.then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    const startedEarly = fetchOutOfStockSkus.mock.calls.length;
    resolveRows([
      { _id: costCenterId, sku: 'FIRST', standardSize: 'L', standardColor: 'Blue' },
      { _id: 'second', sku: 'SECOND', standardSize: 'L', standardColor: 'Blue' },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    const completedBeforeStock = completed;
    resolveStock(new Set(['FIRST']));
    const options = await reply;

    expect(startedEarly).toBe(1);
    expect(completedBeforeStock).toBe(false);
    expect(fetchOutOfStockSkus).toHaveBeenCalledTimes(1);
    expect(options.allCandidates.map(row => row.sku)).toEqual(['SECOND']);
    expect(options.candidates).toEqual(options.allCandidates);
    expect(costCenterRepository.listOptionsByProduct).toHaveBeenCalledWith(productId, {
      quoteOnly: true, withHistory: true,
    });
  });

  test('resolves legacy BurgerPrints SKUs by product and preserves catalog case', async () => {
    const credential = { accessToken: 'test-key' };
    const fetchProduct = jest.fn()
      .mockResolvedValueOnce({ variations: [{ sku: 'SKU-Black-L' }, { sku: 'SKU-Blue-L' }] })
      .mockResolvedValueOnce({ variations: [{ sku: 'SKU-BLACK-L' }] });
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchProduct });

    await expect(service.resolveBurgerprintsCatalogSkus(credential, [
      { productId: 'SHIRT', sku: 'SKU-BLACK-L' },
      { productId: 'SWEATSHIRT', sku: 'SKU-BLACK-L' },
      { productId: 'SHIRT', sku: 'SKU-Blue-L' },
    ])).resolves.toEqual(['SKU-Black-L', 'SKU-BLACK-L', 'SKU-Blue-L']);
    expect(fetchProduct).toHaveBeenCalledTimes(2);
    expect(fetchProduct).toHaveBeenCalledWith({ credential, productId: 'SHIRT' });
  });

  test.each([
    [['OTHER-Black-L'], 'not found'],
    [['SKU-Black-L', 'SKU-black-L'], 'ambiguous'],
  ])('rejects unresolved BurgerPrints SKUs (%j)', async (skus, reason) => {
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({
      fetchProduct: jest.fn().mockResolvedValue({ variations: skus.map((sku) => ({ sku })) }),
    });
    await expect(service.resolveBurgerprintsCatalogSkus({}, [
      { productId: 'SHIRT', sku: 'SKU-BLACK-L' },
    ])).rejects.toThrow(reason);
  });

  test('returns only BurgerPrints sandbox metadata in the integration assignment', async () => {
    integrationRepository.findByVendorId.mockResolvedValueOnce({
      vendorId, mode: 'NATIVE', adapterKey: 'BURGERPRINTS', providerKey: 'BURGERPRINTS',
      status: 'CONNECTED', metadata: { sandbox: true, secret: 'private' },
    });
    await expect(service.getVendorIntegrationAssignment(vendorId)).resolves.toEqual({
      vendorId, mode: 'NATIVE', adapterKey: 'BURGERPRINTS', providerKey: 'BURGERPRINTS',
      status: 'CONNECTED', metadata: { sandbox: true },
    });
  });

  test('picker responses exclude pricing, metadata and credentials', async () => {
    const row = { _id: vendorId, code: 'A', name: 'Alpha', metadata: { secret: true }, baseCostAmount: 900 };
    vendorRepository.listActiveIntegrationBindings.mockResolvedValue([{
      ...row, integrations: [{ adapterKey: 'BEEFUL' }], providerKey: 'OLD',
    }]);
    const option = { id: vendorId, code: 'A', name: 'Alpha' };
    await expect(service.listVendorOptions()).resolves.toEqual({ items: [{ ...option, providerKey: 'BEEFUL' }] });
    catalogPublic.listActiveProductTypeGroupOptions.mockResolvedValue([option]);
    await expect(service.listVendorProductTypeOptions()).resolves.toEqual({ items: [option] });
    productRepository.list.mockResolvedValue({ items: [
      { ...row, vendorId: { code: 'BEEFUL' } },
      { ...row, vendorId: { providerKey: 'MANGOTEE' }, externalProductId: 'remote' },
    ], total: 102, page: 2, limit: 100 });
    await expect(service.listVendorProductOptions({ page: 2 })).resolves.toEqual({
      items: [{ ...option, syncProvider: null }, { ...option, syncProvider: 'MANGOTEE' }],
      pagination: { total: 102, page: 2, limit: 100 },
    });
    expect(productRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, status: 'ACTIVE', activeVendorsOnly: true,
    }));
  });

  test('clones to another vendor as inactive variants with no supplier data', async () => {
    productRepository.findById.mockResolvedValue({
      _id: productId,
      vendorId: { _id: vendorId, code: 'OLD', name: 'Old Vendor', status: 'ACTIVE' },
      productTypeGroupId: groupId,
      code: 'SHIRT',
      name: 'Shirt',
      externalProductId: 'legacy-product',
      productUrl: 'https://old.example', mangoteeProductionLineId: 'old-line',
      unitSurchargeAmount: 100, minProductionDays: 4,
      baseCostAmount: 1000,
      currency: 'USD',
      status: 'ACTIVE',
      metadata: { legacyId: 'do-not-copy', source: 'catalog' },
    });
    vendorRepository.findById.mockResolvedValue({ _id: '660000000000000000000502', code: 'NEW', name: 'New Vendor', status: 'ACTIVE' });
    productRepository.findByCode.mockResolvedValue(null);
    costCenterRepository.listByProduct.mockResolvedValue([{
      code: 'BLACK_L', name: 'Black L', vendorId, vendorProductId: productId,
      sku: 'SKU-1', vendorSize: 'large', standardSize: 'L', standardColor: 'Black',
      attributes: { material: 'cotton', production_line: 'old', vendorId: 'old' },
      status: 'ACTIVE', metadata: { legacyId: 'do-not-copy', vendorSync: { source: 'OLD' } },
      baseCostAmount: 1000, costRateHistory: [{ version: 1 }], shippingRateTableId: 'old',
      domesticShipping: { economyAmount: 100 }, shippingRates: [{ method: 'air' }],
    }]);
    productRepository.create.mockResolvedValue({ _id: '660000000000000000000602', vendorId: { _id: '660000000000000000000502' }, code: 'SHIRT-COPY', name: 'Shirt' });
    costCenterRepository.createMany.mockResolvedValue([]);

    const result = await service.cloneVendorProduct(productId, {
      vendorId: '660000000000000000000502',
    }, {});

    expect(productRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: '660000000000000000000502',
      code: 'SHIRT-COPY',
      externalProductId: null,
      status: 'INACTIVE',
      metadata: {},
    }));
    const product = productRepository.create.mock.calls.at(-1)[0];
    expect(product.baseCostAmount || 0).toBe(0);
    expect(product.unitSurchargeAmount || 0).toBe(0);
    expect(product.productUrl).toBeFalsy();
    expect(product.minProductionDays).toBeFalsy();
    expect(product.mangoteeProductionLineId).toBeFalsy();
    expect(costCenterRepository.createMany).toHaveBeenCalledWith([{
      vendorId: '660000000000000000000502',
      vendorProductId: '660000000000000000000602',
      code: 'BLACK_L',
      name: 'Black L', standardSize: 'L', standardColor: 'Black', attributes: { material: 'cotton' },
      status: 'INACTIVE',
      metadata: {},
    }]);
    expect(result).toEqual(expect.objectContaining({ code: 'SHIRT-COPY' }));
  });

  test('same-vendor clone preserves cost fields and original variant status', async () => {
    const vendor = { _id: vendorId, status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId: vendor, status: 'ACTIVE',
      name: 'Shirt', code: 'TEE', baseCostAmount: 500, metadata: { source: 'catalog' } });
    vendorRepository.findById.mockResolvedValue(vendor);
    productRepository.findByCode.mockResolvedValue(null);
    productRepository.create.mockResolvedValue({ _id: 'copy' });
    const fields = { sku: 'SKU', baseCostAmount: 1000, status: 'INACTIVE', costRateHistory: [{ version: 1 }] };
    costCenterRepository.listByProduct.mockResolvedValue([fields]);
    await service.cloneVendorProduct(productId, { vendorId }, {});
    expect(productRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      status: 'ACTIVE', baseCostAmount: 500, metadata: { source: 'catalog' },
    }));
    expect(costCenterRepository.createMany).toHaveBeenCalledWith([expect.objectContaining(fields)]);
  });

  test('explicit clone code and name are applied once and a collision is rejected', async () => {
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId: { _id: vendorId, status: 'ACTIVE' }, status: 'ACTIVE' });
    costCenterRepository.findById.mockResolvedValue({ vendorProductId: productId, code: 'TEE', name: 'Tee' });
    const payload = { code: 'NEW', name: 'New Tee' };
    costCenterRepository.findByProductAndCode.mockResolvedValueOnce(null).mockResolvedValueOnce(payload);
    costCenterRepository.create.mockResolvedValue(payload);
    await service.cloneVendorCostCenter(productId, costCenterId, {}, payload);
    expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining(payload));
    await expect(service.cloneVendorCostCenter(productId, costCenterId, {}, payload)).rejects.toMatchObject({ statusCode: 409 });
    expect(costCenterRepository.create).toHaveBeenCalledTimes(1);
  });

  test('clones one cost center with a unique editable code', async () => {
    productRepository.findById.mockResolvedValue({
      _id: productId,
      vendorId: { _id: vendorId, status: 'ACTIVE' },
      status: 'ACTIVE',
    });
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      name: 'Black L',
      sku: 'SKU-1',
      baseCostAmount: 1250,
      costRateHistory: [{ version: 1 }],
      metadata: { legacyId: 'remove-me' },
      status: 'ACTIVE',
    });
    costCenterRepository.findByProductAndCode.mockResolvedValue(null);
    costCenterRepository.create.mockResolvedValue({
      _id: '660000000000000000000702',
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L-COPY',
      name: 'Black L Copy',
      status: 'ACTIVE',
    });

    const result = await service.cloneVendorCostCenter(productId, costCenterId, {});

    expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L-COPY',
      name: 'Black L Copy',
      baseCostAmount: 1250,
      costRateHistory: [{ version: 1 }],
      metadata: {},
    }));
    expect(result.code).toBe('BLACK_L-COPY');
  });

  test('selects exactly one effective-dated rate and rejects overlap', () => {
    const costCenter = {
      costRateHistory: [
        { version: 1, effectiveFrom: new Date('2026-01-01'), effectiveTo: new Date('2026-06-30'), baseCostAmount: 800 },
        { version: 2, effectiveFrom: new Date('2026-07-01'), effectiveTo: null, baseCostAmount: 1000 },
      ],
    };

    expect(service.selectCostRate(costCenter, '2026-06-30')).toMatchObject({ version: 1, baseCostAmount: 800 });
    expect(service.selectCostRate(costCenter, '2026-07-01')).toMatchObject({ version: 2, baseCostAmount: 1000 });
    expect(() => service.selectCostRate({ costRateHistory: [
      { version: 1, effectiveFrom: new Date('2026-01-01'), effectiveTo: null },
      { version: 2, effectiveFrom: new Date('2026-06-01'), effectiveTo: null },
    ] }, '2026-06-15')).toThrow('COST_RATE_AMBIGUOUS');
  });

  test('appends a later cost rate and closes the preceding rate', async () => {
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId,
      __v: 3,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      name: 'Black L',
      baseCostAmount: 800,
      currency: 'USD',
      costRateHistory: [{
        version: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: null,
        baseCostAmount: 800,
        currency: 'USD',
      }],
    });
    costCenterRepository.updateIfVersion.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      code: 'BLACK_L',
      name: 'Black L',
      baseCostAmount: 1000,
      currency: 'USD',
      costRateHistory: [{
        version: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: new Date('2026-06-30T23:59:59.999Z'),
        baseCostAmount: 800,
        currency: 'USD',
      }, {
        version: 2,
        effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
        effectiveTo: null,
        baseCostAmount: 1000,
        currency: 'USD',
      }],
    });

    const result = await service.updateVendorCostCenter(productId, costCenterId, {
      costRate: { effectiveFrom: '2026-07-01', baseCostAmount: 1000 },
    });

    expect(costCenterRepository.updateIfVersion).toHaveBeenCalledWith(costCenterId, 3, expect.objectContaining({
      baseCostAmount: 1000,
      costRateHistory: expect.arrayContaining([
        expect.objectContaining({ version: 1, effectiveTo: new Date('2026-06-30T23:59:59.999Z') }),
        expect.objectContaining({ version: 2, effectiveFrom: new Date('2026-07-01T00:00:00.000Z'), baseCostAmount: 1000 }),
      ]),
    }));
    expect(result.costRateHistory).toHaveLength(2);
  });

  test('rejects direct cost changes outside an appended rate', async () => {
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      name: 'Black L',
      baseCostAmount: 800,
      currency: 'USD',
    });

    await expect(service.updateVendorCostCenter(productId, costCenterId, {
      baseCostAmount: 1000,
    })).rejects.toThrow('COST_RATE_APPEND_REQUIRED');
    expect(costCenterRepository.update).not.toHaveBeenCalled();
  });

  test('rejects an appended rate without a changed cost value', async () => {
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      name: 'Black L',
      baseCostAmount: 800,
      currency: 'USD',
      costRateHistory: [{
        version: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: null,
        baseCostAmount: 800,
        currency: 'USD',
      }],
    });
    costCenterRepository.update.mockResolvedValue({ _id: costCenterId });

    await expect(service.updateVendorCostCenter(productId, costCenterId, {
      costRate: { effectiveFrom: '2026-07-01', baseCostAmount: 800 },
    })).rejects.toThrow('COST_RATE_CHANGE_REQUIRED');
    expect(costCenterRepository.update).not.toHaveBeenCalled();
  });

  test('loads facility names in one batch without exposing vendor metadata', async () => {
    costCenterRepository.listFacilitiesByIds.mockResolvedValue([
      { _id: costCenterId, metadata: { burgerprints: { partnerName: 'Aspen', partnerId: 'private' } } },
    ]);
    await expect(service.listVendorCostCenterFacilitiesByIds([costCenterId, costCenterId])).resolves.toEqual([
      { id: costCenterId, facilityName: 'Aspen' },
    ]);
    expect(costCenterRepository.listFacilitiesByIds).toHaveBeenCalledWith([costCenterId]);
    await expect(service.listVendorCostCenterFacilitiesByIds(['invalid'])).rejects.toThrow();
    await expect(service.listVendorCostCenterFacilitiesByIds([])).resolves.toEqual([]);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.VENDOR_CREDENTIAL_SECRET = 'test-vendor-credential-secret';
    vendorRepository.findById.mockResolvedValue({
      _id: vendorId,
      code: 'PRINTWAY',
      name: 'Printway',
      providerKey: 'PRINTWAY',
      fulfillmentType: 'POD',
      status: 'ACTIVE',
    });
    catalogPublic.getProductTypeGroupById.mockResolvedValue({
      _id: groupId,
      code: 'SHIRT',
      name: 'Shirt',
      status: 'ACTIVE',
    });
    productRepository.findById.mockResolvedValue({
      _id: productId,
      vendorId: {
        _id: vendorId,
        code: 'PRINTWAY',
        name: 'Printway',
        status: 'ACTIVE',
      },
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      name: 'Premium Shirt',
      imageUrl: 'https://cdn.example.test/shirt.jpg',
      status: 'ACTIVE',
      baseCostAmount: 1200,
      currency: 'USD',
    });
    costCenterRepository.countByProduct.mockResolvedValue(0);
  });

  test('searchActiveVendors returns compact active vendors without an exact count', async () => {
    vendorRepository.listActive.mockResolvedValue([
      { _id: vendorId, code: 'MANGOTEE', name: 'MangoTee' },
    ]);

    await expect(service.searchActiveVendors({ q: 'mango tee', limit: 20 })).resolves.toEqual({
      items: [{ id: vendorId, code: 'MANGOTEE', name: 'MangoTee' }],
      hasMore: false,
    });
    expect(vendorRepository.listActive).toHaveBeenCalledWith({ q: 'mango tee', limit: 21 });
  });

  test('lists every unassigned vendor product for migration with its image and variant count', async () => {
    productRepository.listUnassignedForMigration.mockResolvedValue({
      items: [{
        _id: productId,
        vendorCode: 'PRINTWAY',
        vendorName: 'Printway',
        code: 'PREMIUM_SHIRT',
        name: 'Premium Shirt',
        externalProductId: 'PW-1',
        imageUrl: 'https://cdn.example.test/shirt.jpg',
        variantCount: 4,
      }],
      total: 1,
      page: 1,
      limit: 500,
    });
    migrationReviewRepository.countPending.mockResolvedValue(1);

    await expect(service.listVendorMigrationReviews({ page: 1, limit: 500 })).resolves.toEqual({
      items: [{
        id: productId,
        vendorCode: 'PRINTWAY',
        vendorName: 'Printway',
        code: 'PREMIUM_SHIRT',
        name: 'Premium Shirt',
        externalProductId: 'PW-1',
        imageUrl: 'https://cdn.example.test/shirt.jpg',
        variantCount: 4,
      }],
      pagination: { total: 1, page: 1, limit: 500 },
      summary: { pending: 1, ready: 0, orphaned: 1 },
    });
    expect(productRepository.listUnassignedForMigration).toHaveBeenCalledWith({ page: 1, limit: 500 });
  });

  test('exportVendorCatalog streams inactive products and their cost centers', async () => {
    productRepository.cursorAllForExport.mockReturnValue(mockCursor([{
      _id: productId,
      vendorId: { _id: vendorId, code: 'PRINTWAY' },
      productTypeGroupId: groupId,
      code: 'SHIRT',
      name: 'Shirt',
      status: 'INACTIVE',
      baseCostAmount: 1200,
      currency: 'USD',
    }]));
    costCenterRepository.cursorAllForExport.mockReturnValue(mockCursor([{
      _id: costCenterId,
      vendorProductId: productId,
      code: 'SHIRT-BLACK-L',
      name: 'Black L',
      status: 'INACTIVE',
      baseCostAmount: 1400,
      currency: 'USD',
      domesticShipping: { economyAmount: 500, additionalAmount: 100 },
      internationalShipping: {},
      priorityShipping: {},
      additionalCosts: {},
    }]));

    const csv = [];
    for await (const chunk of service.exportVendorCatalog()) csv.push(chunk);

    expect(csv.join('')).toContain('PRINTWAY');
    expect(csv.join('')).toContain('INACTIVE');
    expect(csv.join('')).toContain('SHIRT-BLACK-L');
    expect(catalogPublic.getProductTypeGroupById).not.toHaveBeenCalled();
  });

  const csvAccess = { canCreate: true, canUpdate: true, canCreateCostCenters: true, canUpdateCostCenters: true };
  const importCsv = (rows, access = csvAccess, options = {}) => service.importVendorProductCsv(
    { dryRun: false, rows, ...options }, { accountId: '660000000000000000000901' }, access,
  );

  test('importVendorProductCsv updates inactive product and cost center by exported IDs', async () => {
    productRepository.update.mockResolvedValue({
      _id: productId, vendorId, productTypeGroupId: groupId, code: 'SHIRT', name: 'Updated shirt', status: 'INACTIVE',
    });
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId, vendorProductId: productId, vendorId, code: 'SHIRT-BLACK-L', status: 'INACTIVE',
      __v: 4, baseCostAmount: 1100, domesticShipping: { economyAmount: 400, additionalAmount: 90 },
    });
    costCenterRepository.updateIfVersion.mockResolvedValue({
      _id: costCenterId, vendorProductId: productId, code: 'SHIRT-BLACK-L', status: 'INACTIVE',
    });

    const result = await importCsv([{
      productId,
      productName: 'Updated shirt',
      productStatus: 'INACTIVE',
      costCenterId,
      costCenterName: 'Updated Black L',
      baseCostAmount: '1400',
      domesticEconomyAmount: '500',
      costCenterStatus: 'INACTIVE',
    }]);

    expect(result).toEqual({
      total: 1, createdProducts: 0, updatedProducts: 1, createdCostCenters: 0, updatedCostCenters: 1, failed: [],
    });
    expect(productRepository.update).toHaveBeenCalledWith(productId, expect.objectContaining({
      name: 'Updated shirt', status: 'INACTIVE',
    }));
    expect(costCenterRepository.updateIfVersion).toHaveBeenCalledWith(costCenterId, 4, expect.objectContaining({
      name: 'Updated Black L', baseCostAmount: 1400,
      domesticShipping: { economyAmount: 500, additionalAmount: 90 },
      costRateHistory: [
        expect.objectContaining({ version: 1, baseCostAmount: 1100 }),
        expect.objectContaining({ version: 2, baseCostAmount: 1400 }),
      ],
    }));
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_CATALOG_IMPORTED', entityType: 'VENDOR_CATALOG_IMPORT',
      metadata: expect.objectContaining({ total: 1, updatedProducts: 1, updatedCostCenters: 1, failedCount: 0 }),
    }), {});
  });

  test('importVendorProductCsv skips unchanged rows without writing audit noise', async () => {
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId, vendorProductId: productId, vendorId, code: 'BLACK-L', name: 'Black L', status: 'ACTIVE',
      domesticShipping: { economyAmount: 500 },
    });

    await expect(importCsv([{
      productId, productName: 'Premium Shirt', productStatus: 'ACTIVE',
      costCenterId, costCenterName: 'Black L', costCenterStatus: 'ACTIVE', domesticEconomyAmount: '500',
    }], { canUpdate: true })).resolves.toEqual({
      total: 1, createdProducts: 0, createdCostCenters: 0, updatedProducts: 0, updatedCostCenters: 0, failed: [],
    });

    expect(productRepository.update).not.toHaveBeenCalled();
    expect(costCenterRepository.update).not.toHaveBeenCalled();
    expect(costCenterRepository.updateIfVersion).not.toHaveBeenCalled();
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  describe('importVendorProductCsv', () => {
    const createRow = { vendorCode: 'printway', productCode: 'new', productName: "'+Shirt", productTypeGroupCode: 'shirt' };
    const existing = { vendorCode: 'PRINTWAY', productCode: 'PREMIUM_SHIRT' };
    const center = { _id: costCenterId, vendorId, vendorProductId: productId, code: 'BLACK', sku: 'BLACK', baseCostAmount: 600 };

    beforeEach(() => {
      vendorRepository.findByCode.mockResolvedValue({ _id: vendorId, code: 'PRINTWAY', status: 'ACTIVE' });
      catalogPublic.findProductTypeGroupByCode.mockResolvedValue({ _id: groupId, status: 'ACTIVE', code: 'SHIRT' });
      productRepository.findByCode.mockImplementation(({ code }) =>
        code === 'PREMIUM_SHIRT' ? productRepository.findById(productId) : null);
      productRepository.create.mockResolvedValue({ _id: productId });
      costCenterRepository.findById.mockResolvedValue(center);
      costCenterRepository.findByProductAndCode.mockImplementation(({ code }) => code === 'BLACK' ? center : null);
      costCenterRepository.create.mockResolvedValue(center);
      costCenterRepository.update.mockResolvedValue(center);
    });

    function expectNoWrites() {
      for (const write of [productRepository.create, productRepository.update, costCenterRepository.create,
        costCenterRepository.createMany, costCenterRepository.update, costCenterRepository.updateIfVersion, auditPublic.record]) {
        expect(write).not.toHaveBeenCalled();
      }
    }

    test('previews without writes and applies one product with two cost centers, preserving minor units', async () => {
      const rows = [
        { ...createRow, costCenterCode: 's', baseCostAmount: '1250', productBaseCostAmount: '700' },
        { ...createRow, costCenterCode: 'm', sku: 'tee-m', baseCostAmount: '0' },
      ];
      const expected = { total: 2, createdProducts: 1, updatedProducts: 0, createdCostCenters: 2, updatedCostCenters: 0, failed: [] };
      await expect(importCsv(rows, csvAccess, { dryRun: true })).resolves.toEqual(expected);
      expectNoWrites();
      await expect(importCsv(rows)).resolves.toEqual(expected);
      expect(productRepository.create).toHaveBeenCalledTimes(1);
      expect(productRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        code: 'NEW', name: '+Shirt', vendorId, productTypeGroupId: groupId, baseCostAmount: 700,
      }));
      expect(costCenterRepository.createMany).toHaveBeenCalledWith([
        expect.objectContaining({ code: 'S', vendorId, vendorProductId: productId, baseCostAmount: 1250 }),
        expect.objectContaining({ code: 'M', sku: 'TEE-M', baseCostAmount: 0 }),
      ]);
    });

    test('matches mixed ID/code references once per product and changes only the intended records', async () => {
      costCenterRepository.listByProduct.mockResolvedValueOnce([center]);
      const rows = [
        { productId, productName: 'New name', costCenterId, sku: 'new-sku' },
        { ...existing, productName: 'Premium Shirt', costCenterCode: 'WHITE' },
      ];
      await expect(importCsv(rows)).resolves.toEqual({
        total: 2, createdProducts: 0, updatedProducts: 1, createdCostCenters: 1, updatedCostCenters: 1, failed: [],
      });
      expect(costCenterRepository.listByProduct).toHaveBeenCalledWith(productId);
      expect(productRepository.update).toHaveBeenCalledWith(productId, { name: 'New name' });
      expect(costCenterRepository.update).toHaveBeenCalledWith(costCenterId, { sku: 'NEW-SKU' });
      expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining({ code: 'WHITE' }));
    });

    test('rejects a repeated cost center referenced once by ID and once by code', async () => {
      costCenterRepository.listByProduct.mockResolvedValueOnce([center]);
      const result = await importCsv([{ productId, costCenterId }, { ...existing, costCenterCode: 'black' }]);
      expect(result.failed).toEqual([expect.stringContaining('Row 3: Duplicate')]);
      expectNoWrites();
    });

    test('adds a cost center to an unchanged product without update permission', async () => {
      await expect(importCsv([{ productCode: existing.productCode, productName: 'Premium Shirt', costCenterCode: 'NEW' }],
        { canCreate: true, canCreateCostCenters: true }, { vendorId }))
        .resolves.toMatchObject({ createdCostCenters: 1, updatedProducts: 0, failed: [] });
      expect(productRepository.update).not.toHaveBeenCalled();
    });

    test('rechecks the current database and permissions on apply even if the preview allowed creation', async () => {
      const rows = [{ ...existing, productName: 'Overwrite' }];
      productRepository.findByCode.mockResolvedValueOnce(null);
      await expect(importCsv(rows, { canCreate: true }, { dryRun: true })).resolves.toMatchObject({ createdProducts: 1, failed: [] });
      await expect(importCsv(rows, { canCreate: true })).rejects.toMatchObject({ statusCode: 403 });
      expectNoWrites();
    });

    test.each([
      [[createRow], { canUpdate: true }],
      [[{ ...existing, costCenterCode: 'BLACK', sku: 'change' }], { canUpdate: true }],
      [[{ ...existing, costCenterCode: 'BLACK', sku: 'change' }], { canCreate: true, canUpdateCostCenters: true }],
      [[{ ...existing, costCenterCode: 'NEW' }], { canCreate: true }],
      [[{ ...existing, costCenterCode: 'NEW' }], { canUpdate: true, canCreateCostCenters: true }],
      [[createRow, { productId, productName: 'Change' }], { canCreate: true }],
    ])('checks create/update permissions for each operation %#', async (rows, access) => {
      const preview = await importCsv(rows, access, { dryRun: true });
      expect(preview.failed).toEqual([expect.stringMatching(/Row \d+: .*permission/i)]);
      await expect(importCsv(rows, access)).rejects.toMatchObject({ statusCode: 403 });
      expectNoWrites();
    });

    test.each([
      [{ productId, vendorCode: 'OTHER' }],
      [{ productId, productCode: 'OTHER' }],
      [{ productId, costCenterId, costCenterCode: 'OTHER' }],
      [{ ...existing, costCenterCode: 'black', baseCostAmount: '12.50' }],
      [{ ...existing, costCenterCode: 'black', printMethod: 'invalid' }],
      [{ ...existing, sku: 'without-a-code' }],
      [{ ...existing, productTypeGroupId: vendorId, productTypeGroupCode: 'shirt' }],
      [{ ...existing, minProductionDays: '5', maxProductionDays: '1' }],
      [{ ...existing, prodctName: 'typo' }],
      [{ productCode: 'no-vendor' }],
      [{ vendorCode: 'PRINTWAY', productCode: 'NO-NAME' }],
    ])('rejects an invalid later row without partial writes %#', async (bad) => {
      const result = await importCsv([createRow, bad]);
      expect(result.failed).toEqual([expect.stringContaining('Row 3:')]);
      expectNoWrites();
    });

    test('rejects a selected vendor mismatch and a center belonging to another product', async () => {
      costCenterRepository.findById.mockResolvedValue({ ...center, vendorProductId: groupId });
      expect((await importCsv([{ productId, costCenterId }])).failed).toHaveLength(1);
      expect((await importCsv([createRow], csvAccess, { vendorId: groupId })).failed).toHaveLength(1);
      expectNoWrites();
    });

    test('reports a conflict when a concurrent cost change invalidates a versioned rate update', async () => {
      costCenterRepository.updateIfVersion.mockResolvedValueOnce(null);
      await expect(importCsv([{ productId, costCenterId, baseCostAmount: '1200' }]))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(costCenterRepository.update).not.toHaveBeenCalled();
    });
  });

  test('assignVendorMigrationProductTypeGroup requires an active group and audits the assignment', async () => {
    productRepository.assignProductTypeGroupByIds.mockResolvedValue(2);

    await expect(service.assignVendorMigrationProductTypeGroup(
      [productId, '660000000000000000000602'], groupId, { accountId: '660000000000000000000901' },
    )).resolves.toEqual({ updated: 2 });

    expect(catalogPublic.getProductTypeGroupById).toHaveBeenCalledWith(groupId);
    expect(productRepository.assignProductTypeGroupByIds).toHaveBeenCalledWith(
      [productId, '660000000000000000000602'], groupId,
    );
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_MIGRATION_PRODUCT_TYPE_GROUP_ASSIGNED',
      entityType: 'VENDOR_MIGRATION_REVIEW',
      actorAccountId: '660000000000000000000901',
    }), {});
  });

  test('listActiveVendorProductsByVendor skips per-product cost-center counts', async () => {
    const productTypeGroupId = '660000000000000000003001';
    productRepository.listActiveByVendor.mockResolvedValue([
      { _id: productId, code: '1717', name: 'Unisex T-shirt Comfort Color 1717' },
    ]);

    await expect(service.listActiveVendorProductsByVendor(vendorId, { productTypeGroupId })).resolves.toEqual([
      { id: productId, code: '1717', name: 'Unisex T-shirt Comfort Color 1717' },
    ]);
    expect(productRepository.listActiveByVendor).toHaveBeenCalledWith(vendorId, { productTypeGroupId });
    expect(costCenterRepository.countByProduct).not.toHaveBeenCalled();
  });

  test('getVendorProductOptions derives optional size and color dimensions from cost centers', async () => {
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      {
        _id: costCenterId,
        code: '1717-S-BLACK',
        sku: '1717-S-BLACK',
        standardSize: 'S',
        standardColor: 'Black',
        baseCostAmount: 1299,
        currency: 'USD',
      },
    ]);

    await expect(service.getVendorProductOptions(productId, { size: 'S', color: 'Black' })).resolves.toEqual({
      dimensions: { hasSize: true, hasColor: true },
      options: { sizes: ['S'], colors: ['Black'] },
      candidates: [{
        id: costCenterId,
        code: '1717-S-BLACK',
        sku: '1717-S-BLACK',
        size: 'S',
        color: 'Black',
        baseCostAmount: 1299,
        currency: 'USD',
      }],
      allCandidates: [{
        id: costCenterId,
        code: '1717-S-BLACK',
        sku: '1717-S-BLACK',
        size: 'S',
        color: 'Black',
        baseCostAmount: 1299,
        currency: 'USD',
      }],
    });
  });

  test('does not load historical rates for non-BurgerPrints options with an order date', async () => {
    costCenterRepository.listOptionsByProduct.mockResolvedValueOnce([
      { _id: costCenterId, sku: 'PRINTWAY-SKU', baseCostAmount: 1299, currency: 'USD' },
    ]);
    const result = await service.getVendorProductOptions(productId, { orderedAt: '2026-01-01T00:00:00.000Z' });

    expect(costCenterRepository.listOptionsByProduct).toHaveBeenCalledWith(productId, {
      quoteOnly: true, withHistory: false,
    });
    expect(result.candidates).toEqual([
      expect.objectContaining({ sku: 'PRINTWAY-SKU', baseCostAmount: 1299, currency: 'USD' }),
    ]);
  });

  test('product options use vendor dimensions when standard dimensions are missing', async () => {
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      { _id: costCenterId, vendorSize: '3,5 in', standardSize: null, vendorColor: null, standardColor: null },
      { _id: 'other', vendorSize: '1,9 in', standardSize: '', vendorColor: null },
    ]);
    const result = await service.getVendorProductOptions(productId, { size: '3,5 in' });
    expect(result.dimensions).toEqual({ hasSize: true, hasColor: false });
    expect(result.options).toEqual({ sizes: ['1,9 in', '3,5 in'], colors: [] });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ id: costCenterId, size: '3,5 in', color: null });
    expect(result.allCandidates).toHaveLength(2);
  });

  test('manual MangoTee options show the catalog line for each legacy SKU', async () => {
    const externalProductId = 'eb526723-52d3-41b3-894e-986eb99e856c';
    const vendor = { _id: vendorId, code: 'MANGOTEE', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId: vendor, externalProductId, status: 'ACTIVE' });
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      { _id: costCenterId, sku: 'ACSO2MT4', standardSize: '5,0 INCH', attributes: { production_line: 'ORM1' } },
      { _id: 'other', sku: 'CTS-AC-0008', standardSize: '5 INCHES' },
    ]);
    const settings = { vendorId, providerKey: 'MANGOTEE', baseUrl: 'https://v3.mangoteeprints.com/api/public/v1' };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (payload) => payload);
    await service.updateVendorIntegrationConfig(vendorId, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const encrypted = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...encrypted, ...settings, status: 'CONNECTED' });
    const fetchVariations = jest.fn().mockResolvedValue({
      items: [{ sku: 'cts-ac-0008', production_line: 'ALPHA' }],
      pagination: { pages: 1 },
    });
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchVariations });

    const options = await service.getVendorProductOptions(productId, { size: '5 INCHES' });
    expect(options.candidates).toEqual([expect.objectContaining({ sku: 'CTS-AC-0008', productionLine: 'ALPHA' })]);
    expect(options.allCandidates[0]).toEqual(expect.objectContaining({ sku: 'ACSO2MT4', productionLine: 'ORM1' }));
    expect(fetchVariations).toHaveBeenCalledWith(expect.objectContaining({ productId: externalProductId }));
  });

  test('manual candidate searches expose the stored MangoTee line without calling the catalog', async () => {
    costCenterRepository.search.mockResolvedValue({
      items: [{
        vendor: { _id: vendorId, code: 'MANGOTEE' },
        vendorProduct: { _id: productId, externalProductId: 'product-external-id' },
        vendorCostCenter: { _id: costCenterId, sku: 'CTS-AC-0008', attributes: { production_line: 'ALPHA' } },
      }],
      total: 1,
      page: 1,
      limit: 20,
    });

    const result = await service.searchVendorCostCenters({ sku: 'CTS-AC-0008' });
    expect(result.items[0].vendorCostCenter).toMatchObject({ sku: 'CTS-AC-0008', productionLine: 'ALPHA' });
    expect(integrationRepository.findByVendorId).not.toHaveBeenCalled();
  });

  test('manual MangoTee options and candidate search read only stored SKU lines', async () => {
    const vendor = { _id: vendorId, code: 'MANGOTEE', status: 'ACTIVE' };
    const product = { _id: productId, vendorId: vendor, externalProductId: 'mangotee-id', status: 'ACTIVE' };
    const variants = [
      { _id: costCenterId, sku: 'LOCAL', attributes: { production_line: ' US1 ' } },
      { _id: 'missing', sku: 'MISSING', attributes: {} },
    ];
    productRepository.findById.mockResolvedValue(product);
    costCenterRepository.listOptionsByProduct.mockResolvedValue(variants);
    costCenterRepository.search.mockResolvedValue({
      items: variants.map(vendorCostCenter => ({ vendor, vendorProduct: product, vendorCostCenter })),
      total: variants.length,
    });

    const preview = await service.getVendorProductOptions(productId, { localProductionLinesOnly: true });
    const search = await service.searchVendorCostCenters({ vendorProductId: productId, localProductionLinesOnly: true });
    expect(preview.allCandidates.map(row => row.productionLine)).toEqual(['US1', undefined]);
    expect(search.items.map(row => row.vendorCostCenter.productionLine)).toEqual(['US1', undefined]);
    expect(integrationRepository.findByVendorId).not.toHaveBeenCalled();
    expect(integrationAdapterRegistry.getAdapter).not.toHaveBeenCalled();
  });

  test('backfills missing MangoTee SKU lines from complete pages without persisting ambiguous matches', async () => {
    const id = '660000000000000000000597';
    const vendor = { _id: id, code: 'MANGOTEE', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({
      _id: productId, vendorId: vendor, externalProductId: 'external-uuid', status: 'ACTIVE',
    });
    const variants = [
      { _id: costCenterId, sku: ' sku-one ', attributes: { color: 'blue' } },
      { _id: 'ambiguous', sku: 'DUPE' },
      { _id: 'already', sku: 'EXISTING', attributes: { production_line: 'ORM1' } },
    ];
    costCenterRepository.listActiveMatchProbesByProducts.mockResolvedValue(variants);
    costCenterRepository.bulkSetMangoteeProductionLines.mockResolvedValue(1);
    const settings = { vendorId: id, providerKey: 'MANGOTEE', baseUrl: 'https://v3.mangoteeprints.com/api/public/v1' };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (payload) => payload);
    await service.updateVendorIntegrationConfig(id, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const encrypted = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValue({ ...encrypted, ...settings, status: 'CONNECTED' });
    const fetchVariations = jest.fn(async ({ page }) => ({
      items: page === 1
        ? [{ sku: 'SKU-ONE', production_line: ' US1 ' }, { sku: 'DUPE', production_line: 'ALPHA' }]
        : [{ sku: 'DUPE', production_line: 'ORM1' }, { sku: 'EXISTING', production_line: 'TIKTOK' }],
      pagination: { pages: 2 },
    }));
    integrationAdapterRegistry.getAdapter.mockReturnValue({ fetchVariations });
    try {
      const dryRun = await service.backfillMangoteeProductionLines(productId);
      expect(dryRun).toMatchObject({ scanned: 3, eligible: 1, unresolved: 1, updated: 0 });
      expect(costCenterRepository.bulkSetMangoteeProductionLines).not.toHaveBeenCalled();
      const applied = await service.backfillMangoteeProductionLines(productId, { apply: true });
      expect(applied).toMatchObject({ eligible: 1, unresolved: 1, updated: 1 });
      expect(costCenterRepository.bulkSetMangoteeProductionLines).toHaveBeenCalledWith(productId, [
        { ...variants[0], productionLine: 'US1' },
      ]);
    } finally {
      integrationRepository.findByVendorId.mockReset();
      integrationAdapterRegistry.getAdapter.mockReset();
    }
  });

  test('legacy MangoTee models resolve exact SKUs across catalog products and variation pages', async () => {
    const vendor = { _id: vendorId, code: 'MANGOTEE', status: 'ACTIVE' };
    productRepository.findById.mockResolvedValue({
      _id: productId, vendorId: vendor, code: 'PRODUCT_5000', externalProductId: '5000', status: 'ACTIVE',
    });
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      { _id: costCenterId, sku: 'UNGT5N00L' },
      { _id: 'tik', sku: 'TIK-SKU' },
      { _id: 'ambiguous', sku: 'DUPLICATE' },
    ]);
    const config = { vendorId, providerKey: 'MANGOTEE', baseUrl: 'https://v3.mangoteeprints.com/api/public/v1' };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (payload) => payload);
    await service.updateVendorIntegrationConfig(vendorId, { ...config, authType: 'API_KEY', accessToken: 'test-token' });
    const encrypted = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...encrypted, ...config, status: 'CONNECTED' });
    const fetchCatalog = jest.fn().mockResolvedValue({ items: [
      { id: 'canonical', name: 'Unisex T-shirt | Gildan 5000' },
      { id: 'other-line', name: 'T-shirt Gildan 5000' },
      { id: 'child-model', name: 'Youth T-shirt | Gildan 5000B' },
    ] });
    const variations = {
      canonical: {
        1: [{ sku: 'DUPLICATE', production_line: 'US1' }],
        2: [{ sku: 'ungt5n00l', production_line: 'US1' }],
      },
      'other-line': { 1: [
        { sku: 'TIK-SKU', production_line: 'TIKTOK' },
        { sku: 'DUPLICATE', production_line: 'TIKTOK' },
      ] },
    };
    const fetchVariations = jest.fn(async ({ productId: externalId, page }) => ({
      items: variations[externalId]?.[page] || [],
      pagination: { pages: externalId === 'canonical' ? 2 : 1 },
    }));
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchCatalog, fetchVariations });

    const results = await Promise.all([service.getVendorProductOptions(productId), service.getVendorProductOptions(productId)]);
    for (const { allCandidates } of results) {
      expect(allCandidates.map(({ sku, productionLine }) => [sku, productionLine])).toEqual([
        ['UNGT5N00L', 'US1'], ['TIK-SKU', 'TIKTOK'], ['DUPLICATE', undefined],
      ]);
    }
    expect(fetchCatalog).toHaveBeenCalledTimes(1);
    expect(fetchCatalog).toHaveBeenCalledWith(expect.objectContaining({ query: expect.objectContaining({ name: '5000' }) }));
    expect(fetchVariations.mock.calls.map(([r]) => [r.productId, r.page])).toEqual([
      ['canonical', 1], ['other-line', 1], ['canonical', 2],
    ]);
  });

  test('product options prefer standard dimensions and filter vendor color fallbacks consistently', async () => {
    costCenterRepository.listOptionsByProduct.mockResolvedValue([
      { _id: costCenterId, standardSize: 'M', vendorSize: 'Medium', standardColor: 'Black', vendorColor: 'BK' },
      { _id: 'other', vendorSize: 'L', vendorColor: 'Red' },
    ]);
    const result = await service.getVendorProductOptions(productId, { size: 'L', color: 'Red' });
    expect(result.dimensions).toEqual({ hasSize: true, hasColor: true });
    expect(result.options).toEqual({ sizes: ['L'], colors: ['Red'] });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ id: 'other', size: 'L', color: 'Red' });
    expect(result.allCandidates[0]).toMatchObject({ size: 'M', color: 'Black' });
  });

  test.each([
    ['UV', null],
    ['DTF', 'DTF'],
  ])('imports MangoTee variants with %s technology and links the existing product', async (technology, printMethod) => {
    const externalProductId = '8c14c598-5c90-42d0-ba1b-316e3aeb9e65';
    const sku = `PROD-${externalProductId}`;
    const product = { _id: productId, vendorId, code: sku.toUpperCase(), name: 'Acrylic Keychain' };
    vendorRepository.findById.mockResolvedValue({ _id: vendorId, code: 'MANGOTEE', status: 'ACTIVE' });
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (config) => config);
    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'MANGOTEE',
      authType: 'API_KEY',
      accessToken: 'test-token',
      baseUrl: 'https://v3.mangoteeprints.com/api/public/v1',
    });
    integrationRepository.findByVendorId.mockResolvedValue({
      ...integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0],
      status: 'CONNECTED',
    });

    const attributes = { print_areas: ['front'], print_tech: null };
    const fetchVariations = jest.fn().mockResolvedValue({
      items: [{ sku: 'AK002', size: '2 INCHES', price: '2.20', production_line: 'ORM1', attributes }],
    });
    integrationAdapterRegistry.getAdapter.mockReturnValue({ fetchVariations });
    productRepository.findByCode.mockResolvedValue(product);
    productRepository.update.mockImplementationOnce(async (id, patch) => ({ ...product, ...patch }));
    costCenterRepository.findByProductAndCode.mockResolvedValue(null);
    costCenterRepository.create.mockImplementationOnce(async (payload) => {
      const center = new VendorCostCenter(payload);
      await center.validate();
      return center.toObject();
    });

    const input = {
      vendorId,
      products: [{ id: externalProductId, sku, name: product.name, attributes: { print_technology: technology } }],
    };
    const result = await service.importMangoteeCatalogProducts(input);

    expect(result).toMatchObject({ createdProducts: 0, createdCostCenters: 1, failed: [] });
    expect(productRepository.update).toHaveBeenCalledWith(productId, expect.objectContaining({ externalProductId }));
    expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorProductId: productId,
      sku: 'AK002',
      baseCostAmount: 220,
      printMethod,
      attributes: { ...attributes, production_line: 'ORM1' },
    }));

    productRepository.findByCode.mockResolvedValue(await productRepository.update.mock.results[0].value);
    costCenterRepository.findByProductAndCode.mockResolvedValue(await costCenterRepository.create.mock.results[0].value);
    await expect(service.importMangoteeCatalogProducts(input)).resolves.toMatchObject({
      createdProducts: 0,
      createdCostCenters: 0,
      failed: [],
    });
    expect(costCenterRepository.create).toHaveBeenCalledTimes(1);
  });

  test('updateVendorIntegrationConfig stores encrypted secrets and returns masked DTO', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000801', ...payload };
      return storedConfig;
    });

    const result = await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'printway',
      baseUrl: 'https://apis.printway.io',
      authType: 'access_refresh',
      accessToken: 'plain-access-token',
      refreshToken: 'plain-refresh-token',
    });

    expect(integrationRepository.upsertByVendorAndProvider).toHaveBeenCalledWith(expect.objectContaining({
      vendorId,
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'DISCONNECTED',
    }));
    expect(storedConfig.accessTokenEncrypted).toBeTruthy();
    expect(storedConfig.accessTokenEncrypted).not.toContain('plain-access-token');
    expect(storedConfig.refreshTokenEncrypted).not.toContain('plain-refresh-token');
    expect(result).toMatchObject({
      id: '660000000000000000000801',
      providerKey: 'PRINTWAY',
      accessTokenConfigured: true,
      refreshTokenConfigured: true,
    });
    expect(JSON.stringify(result)).not.toContain('plain-access-token');
  });

  test('stores the normalized Native mode and adapterKey', async () => {
    integrationRepository.findByVendorId.mockResolvedValue(null);
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => ({
      _id: '660000000000000000000811', ...payload,
    }));

    const result = await service.updateVendorIntegrationConfig(vendorId, {
      mode: 'NATIVE',
      adapterKey: 'printway',
      baseUrl: 'https://apis.printway.io',
      authType: 'API_KEY',
      accessToken: 'plain-access-token',
    });

    expect(integrationRepository.upsertByVendorAndProvider).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'NATIVE',
      adapterKey: 'PRINTWAY',
      providerKey: 'PRINTWAY',
    }));
    expect(result).toMatchObject({ mode: 'NATIVE', adapterKey: 'PRINTWAY' });
  });

  test('stores Manual mode without endpoint or credentials', async () => {
    integrationRepository.findByVendorId.mockResolvedValue(null);
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => ({
      _id: '660000000000000000000812', ...payload,
    }));

    const result = await service.updateVendorIntegrationConfig(vendorId, { mode: 'MANUAL' });

    expect(integrationRepository.upsertByVendorAndProvider).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'MANUAL',
      adapterKey: null,
      providerKey: null,
      baseUrl: null,
      authType: null,
      status: 'DISCONNECTED',
    }));
    expect(result).toMatchObject({ mode: 'MANUAL', adapterKey: null, providerKey: null });
  });

  test('rejects a new integration without the credentials required by its auth type', async () => {
    await expect(service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      accessToken: 'plain-access-token',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    expect(integrationRepository.upsertByVendorAndProvider).not.toHaveBeenCalled();
  });

  test('records a sanitized vendor integration configuration change for an account', async () => {
    integrationRepository.upsertByVendorAndProvider.mockResolvedValue({
      _id: '660000000000000000000801',
      vendorId,
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'CONNECTED',
      accessTokenEncrypted: 'encrypted',
    });

    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'printway',
      baseUrl: 'https://apis.printway.io',
      authType: 'access_refresh',
      accessToken: 'plain-access-token',
      refreshToken: 'plain-refresh-token',
    }, { accountId: '660000000000000000000901' });

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'ACCOUNT',
      actorAccountId: '660000000000000000000901',
      action: 'VENDOR_INTEGRATION_CONFIG_UPDATED',
      entityType: 'VENDOR_INTEGRATION_CONFIG',
      entityId: '660000000000000000000801',
      source: 'HTTP',
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls[0][0])).not.toContain('plain-access-token');
  });

  test('does not audit integration-config reads', async () => {
    integrationRepository.findByVendorId.mockResolvedValue({
      _id: '660000000000000000000801',
      vendorId,
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'CONNECTED',
      accessTokenEncrypted: 'encrypted-access-token',
      refreshTokenEncrypted: 'encrypted-refresh-token',
    });

    await service.getVendorIntegrationConfig(vendorId, {
      accountId: '660000000000000000000901',
      auditContext: { requestId: 'request-vendor-read', ipAddress: '127.0.0.1' },
    });

    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('deletes an integration config and records the removal', async () => {
    const existing = {
      _id: '660000000000000000000801',
      vendorId,
      mode: 'NATIVE',
      adapterKey: 'PRINTWAY',
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'CONNECTED',
    };
    integrationRepository.findByVendorId.mockResolvedValue(existing);
    integrationRepository.deleteByVendorId.mockResolvedValue(existing);

    await expect(service.deleteVendorIntegrationConfig(vendorId, {
      accountId: '660000000000000000000901',
    })).resolves.toEqual({ deleted: true });

    expect(integrationRepository.deleteByVendorId).toHaveBeenCalledWith(vendorId);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'ACCOUNT',
      action: 'VENDOR_INTEGRATION_CONFIG_DELETED',
      entityId: existing._id,
      source: 'HTTP',
      metadata: { vendorId, providerKey: 'PRINTWAY' },
    }), {});
  });

  test('tests a native integration and marks it connected without exposing credentials', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000813', ...payload };
      return storedConfig;
    });
    await service.updateVendorIntegrationConfig(vendorId, {
      mode: 'NATIVE',
      adapterKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'API_KEY',
      accessToken: 'plain-access-token',
    });
    integrationRepository.findByVendorId.mockResolvedValue({ ...storedConfig, status: 'CONNECTED' });
    integrationRepository.update.mockImplementation(async (configId, patch) => ({
      ...storedConfig,
      _id: configId,
      ...patch,
    }));
    const testConnection = jest.fn().mockResolvedValue({ provider: 'PRINTWAY' });
    integrationAdapterRegistry.getAdapter.mockReturnValue({ provider: 'PRINTWAY', testConnection });

    const result = await service.testVendorIntegrationConnection(vendorId, {
      accountId: '660000000000000000000901',
    });

    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ accessToken: 'plain-access-token', providerKey: 'PRINTWAY' }),
    }));
    expect(integrationRepository.update).toHaveBeenCalledWith(storedConfig._id, expect.objectContaining({
      status: 'CONNECTED',
      lastCheckedAt: expect.any(Date),
      lastError: null,
    }));
    expect(result).toMatchObject({ status: 'CONNECTED', providerKey: 'PRINTWAY' });
    expect(JSON.stringify(result)).not.toContain('plain-access-token');
    integrationRepository.findByVendorId.mockReset();
  });

  test('getVendorIntegrationCredential decrypts configured access token for adapters', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000801', ...payload };
      return storedConfig;
    });

    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'printway',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      accessToken: 'runtime-token',
      refreshToken: 'runtime-refresh',
    });
    integrationRepository.findByVendorId.mockResolvedValue({ ...storedConfig, status: 'CONNECTED' });

    const credential = await service.getVendorIntegrationCredential(vendorId, 'printway');

    expect(credential).toMatchObject({
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      accessToken: 'runtime-token',
      authType: 'ACCESS_REFRESH',
    });
    expect(credential.refreshToken).toBeUndefined();
    expect(integrationRepository.findByVendorId).toHaveBeenCalledWith(vendorId);
  });

  test('limits verified BurgerPrints Standard shipping to eligible US orders', () => {
    const rate = { domesticShipping: { economyAmount: 515, additionalAmount: 229 } };
    const us = { shippingAddress: { countryCode: 'US' }, shippingService: { level: 'Standard' } };
    expect(service.getBurgerprintsStandardShipping(us, rate)).toEqual(rate.domesticShipping);
    expect(service.getBurgerprintsStandardShipping({ ...us, shippingService: { level: 'Express' } }, rate)).toBeNull();
    expect(service.getBurgerprintsStandardShipping({ shippingAddress: { countryCode: 'CA' } }, rate)).toBeNull();
    expect(service.getBurgerprintsStandardShipping(us, { domesticShipping: { economyAmount: 0, additionalAmount: 0 } })).toBeNull();
  });

  test('syncs BurgerPrints shipping once per facility and versions only changed rates', async () => {
    productRepository.findById.mockResolvedValue({
      _id: productId, code: 'USG18500', name: 'Hoodie', status: 'ACTIVE',
      vendorId: { _id: vendorId, code: 'BURGERPRINTS', status: 'ACTIVE' },
    });
    const shipping = { economyAmount: 805, additionalAmount: 299 };
    const rates = [{ countryCode: 'US', method: 'standard', ...shipping }];
    const fetchFacilityShipping = jest.fn().mockResolvedValueOnce(rates).mockResolvedValueOnce(null);
    integrationAdapterRegistry.getAdapter.mockReturnValue({ fetchFacilityShipping });
    const facility = (partnerId) => ({ burgerprints: { partnerId } });
    costCenterRepository.listByProduct.mockResolvedValue([
      { _id: costCenterId, __v: 3, sku: 'UPDATE', baseCostAmount: 1400, metadata: facility('Sierra') },
      { _id: 'same', __v: 4, sku: 'SAME', domesticShipping: shipping, shippingRates: rates, metadata: facility('Sierra') },
      { _id: 'missing', __v: 5, sku: 'MISSING', domesticShipping: shipping, metadata: facility('Spire') },
    ]);
    costCenterRepository.bulkAppendBurgerprintsShipping.mockResolvedValue(1);
    await expect(service.syncVendorProductFromIntegration(productId, {})).resolves.toMatchObject({
      total: 3, matched: 2, updated: 1, missing: ['MISSING'],
    });
    expect(fetchFacilityShipping.mock.calls).toEqual([['USG18500', 'Sierra'], ['USG18500', 'Spire']]);
    expect(costCenterRepository.bulkAppendBurgerprintsShipping).toHaveBeenCalledWith([
      expect.objectContaining({ id: costCenterId, version: 3, domesticShipping: shipping,
        costRateHistory: expect.arrayContaining([expect.objectContaining({
          version: 2, baseCostAmount: 1400, domesticShipping: shipping,
        })]),
      }),
    ]);
  });

  test('MangoTee product sync refreshes the SKU line without replacing other attributes', async () => {
    const externalProductId = 'eb526723-52d3-41b3-894e-986eb99e856c';
    productRepository.findById.mockResolvedValue({
      _id: productId, externalProductId, status: 'ACTIVE',
      vendorId: { _id: vendorId, code: 'MANGOTEE', status: 'ACTIVE' },
    });
    const settings = { vendorId, providerKey: 'MANGOTEE', baseUrl: 'https://v3.mangoteeprints.com/api/public/v1' };
    integrationRepository.upsertByVendorAndProvider.mockImplementationOnce(async (payload) => payload);
    await service.updateVendorIntegrationConfig(vendorId, { ...settings, authType: 'API_KEY', accessToken: 'test-token' });
    const encrypted = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1)[0];
    integrationRepository.findByVendorId.mockResolvedValueOnce({ ...encrypted, ...settings, status: 'CONNECTED' });
    const fetchVariations = jest.fn().mockResolvedValue({
      items: [{ sku: 'CTS-AC-0008', production_line: 'ALPHA', price: '2.20' }],
    });
    integrationAdapterRegistry.getAdapter.mockReturnValueOnce({ fetchVariations });
    costCenterRepository.listByProduct.mockResolvedValueOnce([{ _id: costCenterId, sku: 'CTS-AC-0008' }]);
    costCenterRepository.update.mockResolvedValueOnce({ _id: costCenterId });

    await expect(service.syncVendorProductFromIntegration(productId, {})).resolves.toMatchObject({ updated: 1 });
    const [, patch] = costCenterRepository.update.mock.calls[0];
    expect(patch['attributes.production_line']).toBe('ALPHA');
    expect(patch).not.toHaveProperty('attributes');
  });

  test('selects country and service rates without falling back to a different method', () => {
    const rates = { shippingRates: [
      { countryCode: 'US', method: 'standard', economyAmount: 500, additionalAmount: 150 },
      { countryCode: 'US', method: 'express', economyAmount: 1100, additionalAmount: 299 },
      { countryCode: 'CA', method: 'express', economyAmount: 1800, additionalAmount: 400 },
    ] };
    const order = (countryCode, level) => ({ shippingAddress: { countryCode }, shippingService: { level } });
    expect(service.getBurgerprintsShipping(order('US', 'Standard'), rates)).toEqual({ method: 'standard', economyAmount: 500, additionalAmount: 150 });
    expect(service.getBurgerprintsShipping(order('CA', 'Expedited'), rates)).toEqual({ method: 'express', economyAmount: 1800, additionalAmount: 400 });
    expect(service.getBurgerprintsShipping(order('CA', 'Standard'), rates)).toBeNull();
    expect(service.getBurgerprintsShipping(order('US', 'Priority'), rates)).toBeNull();
  });

  test('preserves the local outbound error when syncing BurgerPrints shipping', async () => {
    productRepository.findById.mockResolvedValue({
      _id: productId, code: 'USG18500', status: 'ACTIVE',
      vendorId: { _id: vendorId, code: 'BURGERPRINTS', status: 'ACTIVE' },
    });
    const blocked = Object.assign(new Error('Outbound integrations are disabled in this environment'), { code: 'OUTBOUND_BLOCKED' });
    integrationAdapterRegistry.getAdapter.mockReturnValue({
      fetchFacilityShipping: jest.fn().mockRejectedValue(blocked),
    });
    costCenterRepository.listByProduct.mockResolvedValue([
      { _id: costCenterId, sku: 'HOODIE', metadata: { burgerprints: { partnerId: 'Sierra' } } },
    ]);

    await expect(service.syncVendorProductFromIntegration(productId, {})).rejects.toBe(blocked);
    expect(costCenterRepository.bulkAppendBurgerprintsShipping).not.toHaveBeenCalled();
  });

  test('imports BurgerPrints variant price as dollars and preserves SKU', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000801', ...payload };
      return storedConfig;
    });
    await service.updateVendorIntegrationConfig(vendorId, { providerKey: 'BURGERPRINTS', baseUrl: 'https://api.burgerprints.com/v2', authType: 'API_KEY', accessToken: 'test-token' });
    integrationRepository.findByVendorId.mockResolvedValue({ ...storedConfig, status: 'CONNECTED' });
    const imageUrl = 'https://example.com/base.png';
    const variations = Array.from({ length: 1002 }, (_, i) => ({ sku: `BASE-${i}`, color: 'Black', size: 'L', price: '12', partner_id: 'p1', partner_name: 'Facility' }));
    integrationAdapterRegistry.getAdapter.mockReturnValue({
      fetchProduct: jest.fn().mockResolvedValue({ short_code: 'BASE', name: 'Shirt', url: imageUrl, variations }),
      fetchFacilityPrintMethods: jest.fn().mockResolvedValue(new Map([['p1', 'DTF']])),
      fetchFacilityShipping: jest.fn().mockResolvedValue([{ countryCode: 'US', method: 'standard', economyAmount: 805, additionalAmount: 299 }]),
    });
    productRepository.findByCode.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: productId, vendorId, name: 'Shirt' });
    productRepository.create.mockResolvedValue({ _id: productId, vendorId, name: 'Shirt', baseCostAmount: 1200 });
    productRepository.findById.mockResolvedValue({ _id: productId, vendorId, name: 'Shirt', imageUrl: null });
    productRepository.update.mockResolvedValue({ _id: productId, vendorId, name: 'Shirt', imageUrl });
    costCenterRepository.findByProductAndCode.mockResolvedValue(null);
    costCenterRepository.create.mockResolvedValue({ _id: costCenterId });
    costCenterRepository.bulkUpsertBurgerprints.mockImplementation(async (_vendor, _product, batch) => ({ upsertedCount: batch.length, modifiedCount: 0 }));
    costCenterRepository.listByProduct.mockResolvedValue([{
      _id: costCenterId, __v: 0, sku: 'BASE-0', baseCostAmount: 1200,
      metadata: { burgerprints: { partnerId: 'p1' } },
    }]);
    costCenterRepository.bulkAppendBurgerprintsShipping.mockResolvedValue(1);
    const result = await service.importBurgerprintsCatalogProducts({ vendorId, products: [{ id: 'BASE' }] }, {});
    expect(result.failed).toEqual([]);
    expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining({ sku: 'BASE-0', baseCostAmount: 1200 }));
    expect(result).toMatchObject({ total: 1002, createdCostCenters: 1002 });
    expect(costCenterRepository.bulkUpsertBurgerprints).toHaveBeenCalledTimes(3);
    expect(costCenterRepository.bulkUpsertBurgerprints.mock.calls[0][2][0]).toMatchObject({ sku: 'BASE-1', baseCostAmount: 1200 });
    expect(costCenterRepository.bulkAppendBurgerprintsShipping).toHaveBeenCalledWith([expect.objectContaining({
      id: costCenterId, domesticShipping: { economyAmount: 805, additionalAmount: 299 },
    })]);
    expect(productRepository.update).toHaveBeenCalledWith(productId, { imageUrl });
    expect(costCenterRepository.updateBurgerprintsFacilities).toHaveBeenCalledWith(vendorId, productId,
      expect.arrayContaining([expect.objectContaining({ sku: 'BASE-0', partnerId: 'p1', printMethod: 'DTF' })]));
  });

  test.each([
    ['LENFUL', 'getLenfulCatalog', 'fetchCatalog'],
    ['LENFUL', 'getLenfulOrder', 'fetchOrder'],
    ['LENFUL', 'getLenfulTracking', 'fetchTracking'],
    ['MANGOTEE', 'getVendorProductionLines', 'fetchProductionLines'],
  ])('%s %s maps a failed vendor request to a safe gateway error', async (providerKey, read, method) => {
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async payload => ({
      _id: '660000000000000000000814', ...payload,
    }));
    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey, baseUrl: 'https://vendor.test', authType: 'API_KEY', accessToken: 'test-only',
    });
    const [config] = integrationRepository.upsertByVendorAndProvider.mock.calls.at(-1);
    integrationRepository.findByVendorId.mockResolvedValue({ ...config, status: 'CONNECTED' });
    const failed = jest.fn().mockRejectedValue(new Error('private upstream response'));
    integrationAdapterRegistry.getAdapter.mockReturnValue({ provider: providerKey, [method]: failed });
    await expect(service[read](vendorId, providerKey)).rejects.toMatchObject({
      statusCode: 502, message: expect.not.stringContaining('private upstream response'),
    });
    expect(failed).toHaveBeenCalledTimes(1);
    const blocked = Object.assign(new Error('Outbound disabled'), { code: errorCodes.OUTBOUND_BLOCKED });
    failed.mockRejectedValueOnce(blocked);
    await expect(service[read](vendorId, providerKey)).rejects.toBe(blocked);
  });

  test('reads Lenful catalog and tracking without refreshing or persisting credentials', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000814', ...payload };
      return storedConfig;
    });
    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'LENFUL',
      baseUrl: 'https://s-lencam.lenful.com/api',
      authType: 'API_KEY',
      accessToken: 'lenful-read-token',
    });
    integrationRepository.findByVendorId.mockResolvedValue({ ...storedConfig, status: 'CONNECTED' });
    const fetchCatalog = jest.fn().mockResolvedValue({ items: [{ sku: 'LF-SHIRT-M' }], pagination: { page: 1, limit: 20 } });
    const fetchTracking = jest.fn().mockResolvedValue({ externalOrderId: 'AMZ-1', trackingNumber: '9400' });
    const fetchOrder = jest.fn().mockResolvedValue({ id: 'lenful-1', order_number: 'AMZ-1', status: 'Pending' });
    integrationAdapterRegistry.getAdapter.mockReturnValue({ provider: 'LENFUL', fetchCatalog, fetchTracking, fetchOrder });

    await expect(service.getLenfulCatalog(vendorId, { page: 1, limit: 20, q: 'shirt' })).resolves.toEqual({
      items: [{ sku: 'LF-SHIRT-M' }], pagination: { page: 1, limit: 20 },
    });
    await expect(service.getLenfulTracking(vendorId, 'AMZ-1')).resolves.toEqual({
      externalOrderId: 'AMZ-1', trackingNumber: '9400',
    });
    await expect(service.getLenfulOrder(vendorId, 'AMZ-1')).resolves.toMatchObject({
      id: 'lenful-1', orderNumber: 'AMZ-1', status: 'Pending',
    });

    expect(fetchCatalog).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ accessToken: 'lenful-read-token', providerKey: 'LENFUL' }),
      query: { page: 1, limit: 20, q: 'shirt' },
    }));
    expect(fetchTracking).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ accessToken: 'lenful-read-token', providerKey: 'LENFUL' }),
      externalOrderId: 'AMZ-1',
    }));
    expect(fetchOrder).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ accessToken: 'lenful-read-token', providerKey: 'LENFUL' }),
      orderNumber: 'AMZ-1',
    }));
    expect(integrationRepository.update).not.toHaveBeenCalled();
  });

  test('getVendorIntegrationCredential rejects a provider mismatch for the vendor', async () => {
    integrationRepository.findByVendorId.mockResolvedValue({
      vendorId,
      providerKey: 'PRINTWAY',
      status: 'CONNECTED',
    });

    await expect(service.getVendorIntegrationCredential(vendorId, 'MERCHIZE')).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  test('refreshVendorIntegrationCredential posts Lenful login with user_name field', async () => {
    let storedConfig;
    integrationRepository.upsertByVendorAndProvider.mockImplementation(async (payload) => {
      storedConfig = { _id: '660000000000000000000802', ...payload };
      return storedConfig;
    });
    integrationRepository.findByProviderKey.mockImplementation(async () => storedConfig);
    integrationRepository.update.mockImplementation(async (configId, patch) => ({
      ...storedConfig,
      _id: configId,
      ...patch,
    }));
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'lenful-token', expires: 1722222994 }),
    });

    await service.updateVendorIntegrationConfig(vendorId, {
      providerKey: 'LENFUL',
      baseUrl: 'https://s-lencam.lenful.com/api',
      authType: 'LOGIN_PASSWORD',
      username: 'seller@example.test',
      password: 'seller-password',
    });

    await service.refreshVendorIntegrationCredential('LENFUL');

    const [, requestOptions] = global.fetch.mock.calls[0];
    expect(String(requestOptions.body)).toContain('user_name=seller%40example.test');
    expect(String(requestOptions.body)).not.toContain('username=');
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM',
      actorAccountId: null,
      action: 'VENDOR_INTEGRATION_CREDENTIAL_ROTATED',
      source: 'SYSTEM',
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls.at(-1)[0])).not.toContain('lenful-token');
    global.fetch.mockResolvedValueOnce({
      ok: false, status: 503, json: async () => ({ message: 'private upstream response' }),
    });
    await expect(service.refreshVendorIntegrationCredential('LENFUL')).rejects.toMatchObject({
      statusCode: 502, message: expect.not.stringContaining('private upstream response'),
    });
    global.fetch.mockResolvedValueOnce({
      ok: false, status: 401, json: async () => ({ message: 'private upstream response' }),
    });
    await expect(service.refreshVendorIntegrationCredential('LENFUL')).rejects.toMatchObject({
      statusCode: 409, message: 'Lenful login failed',
    });
    expect(integrationRepository.update).toHaveBeenCalledTimes(1);
  });

  test('classifies import product and cost-center changes as system import events', async () => {
    productRepository.create.mockResolvedValue({
      _id: productId,
      vendorId,
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      status: 'ACTIVE',
    });
    costCenterRepository.create.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      status: 'ACTIVE',
    });
    const importContext = { import: true, accountId: '660000000000000000000901', source: 'HTTP' };

    await service.createVendorProduct({
      vendorId,
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      name: 'Premium Shirt',
    }, importContext);
    await service.createVendorCostCenter(productId, { code: 'BLACK_L', name: 'Black L' }, importContext);

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM',
      actorAccountId: null,
      action: 'VENDOR_PRODUCT_CREATED',
      source: 'IMPORT',
    }), {});
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM',
      actorAccountId: null,
      action: 'VENDOR_COST_CENTER_CREATED',
      source: 'IMPORT',
    }), {});
  });

  test('distinguishes same-millisecond vendor writes and reuses the key for exact persisted replay', async () => {
    const updatedAt = new Date('2026-07-29T01:00:00.000Z');
    vendorRepository.update
      .mockResolvedValueOnce({
        _id: vendorId,
        code: 'PRINTWAY',
        status: 'ACTIVE',
        updatedAt,
        __v: 8,
      })
      .mockResolvedValueOnce({
        _id: vendorId,
        code: 'PRINTWAY',
        status: 'ACTIVE',
        updatedAt,
        __v: 9,
      })
      .mockResolvedValueOnce({
        _id: vendorId,
        code: 'PRINTWAY',
        status: 'ACTIVE',
        updatedAt,
        __v: 9,
      });
    const authContext = {
      accountId: '660000000000000000000901',
      auditContext: { requestId: 'client-reused-request-id' },
    };

    await service.updateVendor(vendorId, { name: 'First' }, authContext);
    await service.updateVendor(vendorId, { name: 'Second' }, authContext);
    await service.updateVendor(vendorId, { name: 'Second replay' }, authContext);

    const keys = auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey);
    expect(keys).toHaveLength(3);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe(keys[2]);
    expect(keys.every((key) => !key.includes('client-reused-request-id'))).toBe(true);
  });

  test('createVendor normalizes code and maps duplicate code to conflict', async () => {
    vendorRepository.create.mockResolvedValue({
      _id: vendorId,
      code: 'PRINTWAY',
      name: 'Printway',
      fulfillmentType: 'POD',
      status: 'ACTIVE',
    });

    const result = await service.createVendor({ code: ' printway ', name: 'Printway', fulfillmentType: 'pod' });

    expect(vendorRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      code: 'PRINTWAY',
      fulfillmentType: 'POD',
    }));
    expect(result).toMatchObject({ id: vendorId, code: 'PRINTWAY', fulfillmentType: 'POD' });

    vendorRepository.create.mockRejectedValueOnce({ code: 11000 });
    await expect(service.createVendor({ code: 'PRINTWAY', name: 'Printway', fulfillmentType: 'POD' }))
      .rejects.toMatchObject({ code: errorCodes.CONFLICT_ERROR, statusCode: 409 });
  });

  test('updateVendor strips code changes', async () => {
    vendorRepository.update.mockResolvedValue({
      _id: vendorId,
      code: 'PRINTWAY',
      name: 'Updated',
      fulfillmentType: 'FBM',
      status: 'ACTIVE',
    });

    await service.updateVendor(vendorId, { code: 'OTHER', name: 'Updated', fulfillmentType: 'fbm' });

    expect(vendorRepository.update).toHaveBeenCalledWith(vendorId, { name: 'Updated', fulfillmentType: 'FBM' });
  });

  test('findVendorByCode returns active only by default', async () => {
    vendorRepository.findByCode.mockResolvedValueOnce({ _id: vendorId, code: 'PRINTWAY', status: 'INACTIVE' });
    vendorRepository.findByCode.mockResolvedValueOnce({ _id: vendorId, code: 'PRINTWAY', status: 'INACTIVE' });

    await expect(service.findVendorByCode(' printway ')).resolves.toBeNull();
    await expect(service.findVendorByCode(' printway ', { includeInactive: true }))
      .resolves.toMatchObject({ code: 'PRINTWAY' });
    expect(vendorRepository.findByCode).toHaveBeenCalledWith('PRINTWAY');
  });

  test('createVendorProduct validates active vendor and product type group', async () => {
    productRepository.create.mockResolvedValue({
      _id: productId,
      vendorId: { _id: vendorId, code: 'PRINTWAY', name: 'Printway', status: 'ACTIVE' },
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      name: 'Premium Shirt',
      imageUrl: 'https://cdn.example.test/shirt.jpg',
      status: 'ACTIVE',
      baseCostAmount: 1200,
      currency: 'USD',
    });

    const result = await service.createVendorProduct({
      vendorId,
      productTypeGroupId: groupId,
      code: ' premium_shirt ',
      name: 'Premium Shirt',
      imageUrl: 'https://cdn.example.test/shirt.jpg',
      baseCostAmount: 1200,
    });

    expect(vendorRepository.findById).toHaveBeenCalledWith(vendorId);
    expect(catalogPublic.getProductTypeGroupById).toHaveBeenCalledWith(groupId);
    expect(productRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      code: 'PREMIUM_SHIRT',
      imageUrl: 'https://cdn.example.test/shirt.jpg',
    }));
    expect(result).toMatchObject({
      id: productId,
      code: 'PREMIUM_SHIRT',
      imageUrl: 'https://cdn.example.test/shirt.jpg',
      costCenterCount: 0,
    });
  });

  test('createVendorProduct allows an unassigned product type group for imports', async () => {
    productRepository.create.mockResolvedValue({
      _id: productId,
      vendorId: { _id: vendorId, code: 'PRINTWAY', name: 'Printway', status: 'ACTIVE' },
      productTypeGroupId: null,
      code: 'UNASSIGNED_SHIRT',
      name: 'Unassigned Shirt',
      status: 'ACTIVE',
      baseCostAmount: 0,
      currency: 'USD',
    });

    await service.createVendorProduct({ vendorId, code: 'UNASSIGNED_SHIRT', name: 'Unassigned Shirt' }, { import: true });

    expect(catalogPublic.getProductTypeGroupById).not.toHaveBeenCalled();
    expect(productRepository.create).toHaveBeenCalledWith(expect.objectContaining({ productTypeGroupId: null }));
  });

  test('createVendorProduct rejects inactive vendor or inactive product type group', async () => {
    vendorRepository.findById.mockResolvedValueOnce({ _id: vendorId, status: 'INACTIVE' });
    await expect(service.createVendorProduct({
      vendorId,
      productTypeGroupId: groupId,
      code: 'SHIRT',
      name: 'Shirt',
    })).rejects.toMatchObject({ code: errorCodes.CONFLICT_ERROR, statusCode: 409 });

    vendorRepository.findById.mockResolvedValueOnce({ _id: vendorId, status: 'ACTIVE' });
    catalogPublic.getProductTypeGroupById.mockResolvedValueOnce({ _id: groupId, status: 'INACTIVE' });
    await expect(service.createVendorProduct({
      vendorId,
      productTypeGroupId: groupId,
      code: 'SHIRT',
      name: 'Shirt',
    })).rejects.toMatchObject({ code: errorCodes.CONFLICT_ERROR, statusCode: 409 });
  });

  test('create/update vendor product reject invalid production day range', async () => {
    await expect(service.createVendorProduct({
      vendorId,
      productTypeGroupId: groupId,
      code: 'SHIRT',
      name: 'Shirt',
      minProductionDays: 5,
      maxProductionDays: 3,
    })).rejects.toMatchObject({ code: errorCodes.VALIDATION_ERROR, statusCode: 400 });

    productRepository.findById.mockResolvedValueOnce({
      _id: productId,
      vendorId: { _id: vendorId, status: 'ACTIVE' },
      minProductionDays: 2,
      maxProductionDays: 4,
      status: 'ACTIVE',
    });
    await expect(service.updateVendorProduct(productId, {
      maxProductionDays: 0,
    })).rejects.toMatchObject({ code: errorCodes.VALIDATION_ERROR, statusCode: 400 });
    expect(productRepository.create).not.toHaveBeenCalled();
    expect(productRepository.update).not.toHaveBeenCalled();
  });

  test('updateVendorProduct strips vendorId/code and validates productTypeGroupId', async () => {
    productRepository.update.mockResolvedValue({
      _id: productId,
      vendorId: { _id: vendorId, code: 'PRINTWAY', name: 'Printway', status: 'ACTIVE' },
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      name: 'Updated',
      imageUrl: 'https://cdn.example.test/updated.jpg',
      status: 'ACTIVE',
      baseCostAmount: 1300,
      currency: 'USD',
    });

    await service.updateVendorProduct(productId, {
      vendorId: '660000000000000000000999',
      code: 'OTHER',
      name: 'Updated',
      imageUrl: 'https://cdn.example.test/updated.jpg',
      productTypeGroupId: groupId,
    });

    expect(catalogPublic.getProductTypeGroupById).toHaveBeenCalledWith(groupId);
    expect(productRepository.update).toHaveBeenCalledWith(productId, {
      productTypeGroupId: groupId,
      name: 'Updated',
      imageUrl: 'https://cdn.example.test/updated.jpg',
    });
  });

  test('audits a committed vendor product update before DTO enrichment can fail', async () => {
    productRepository.update.mockResolvedValue({
      _id: productId,
      vendorId,
      productTypeGroupId: groupId,
      code: 'PREMIUM_SHIRT',
      name: 'Updated',
      status: 'ACTIVE',
      updatedAt: new Date('2026-07-29T02:00:00.000Z'),
    });
    costCenterRepository.countByProduct.mockRejectedValueOnce(new Error('count unavailable'));

    await expect(service.updateVendorProduct(productId, { name: 'Updated' }, {
      accountId: '660000000000000000000901',
    })).rejects.toThrow('count unavailable');

    expect(productRepository.update).toHaveBeenCalled();
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'VENDOR_PRODUCT_UPDATED',
      entityId: productId,
    }), {});
  });

  test('public listActiveVendorProductsByProductTypeGroup filters inactive vendors', async () => {
    productRepository.listActiveByProductTypeGroup.mockResolvedValue([
      { _id: productId, status: 'ACTIVE', vendorId: { _id: vendorId, status: 'ACTIVE' } },
      { _id: '660000000000000000000602', status: 'ACTIVE', vendorId: { _id: vendorId, status: 'INACTIVE' } },
    ]);

    await expect(service.listActiveVendorProductsByProductTypeGroup(groupId))
      .resolves.toHaveLength(1);
  });

  test('public listActiveVendorCostCentersByProductIds filters inactive vendor products', async () => {
    productRepository.listActiveByIds.mockResolvedValue([
      { _id: productId, status: 'ACTIVE', vendorId: { _id: vendorId, status: 'ACTIVE' } },
      { _id: '660000000000000000000602', status: 'ACTIVE', vendorId: { _id: vendorId, status: 'INACTIVE' } },
    ]);
    costCenterRepository.listActiveByProducts.mockResolvedValue([
      { _id: costCenterId, vendorProductId: productId, vendorId },
      {
        _id: '660000000000000000000702',
        vendorProductId: productId,
        vendorId: '660000000000000000000999',
      },
    ]);

    const result = await service.listActiveVendorCostCentersByProductIds([
      productId,
      '660000000000000000000602',
    ]);

    expect(costCenterRepository.listActiveByProducts).toHaveBeenCalledWith([productId]);
    expect(result).toEqual([{ _id: costCenterId, vendorProductId: productId, vendorId }]);
  });

  test('match probes only load active cost centers for active vendor products', async () => {
    productRepository.listActiveByIds.mockResolvedValue([
      { _id: productId, status: 'ACTIVE', vendorId: { _id: vendorId, status: 'ACTIVE' } },
    ]);
    costCenterRepository.listActiveMatchProbesByProducts.mockResolvedValue([
      { _id: costCenterId, vendorProductId: productId, vendorId, sku: 'SHIRT-L' },
    ]);

    await expect(service.listActiveVendorCostCenterMatchProbesByProductIds([productId]))
      .resolves.toEqual([{ _id: costCenterId, vendorProductId: productId, vendorId, sku: 'SHIRT-L' }]);
    expect(costCenterRepository.listActiveMatchProbesByProducts).toHaveBeenCalledWith([productId]);
  });

  test('public listActiveVendorCostCenters filters cost centers that point to another vendor', async () => {
    costCenterRepository.listActiveByProduct.mockResolvedValue([
      { _id: costCenterId, vendorProductId: productId, vendorId },
      {
        _id: '660000000000000000000702',
        vendorProductId: productId,
        vendorId: '660000000000000000000999',
      },
    ]);

    await expect(service.listActiveVendorCostCenters(productId)).resolves.toEqual([
      { _id: costCenterId, vendorProductId: productId, vendorId },
    ]);
  });

  test('searchVendorCostCenters returns active enriched vendor cost center candidates', async () => {
    costCenterRepository.search.mockResolvedValue({
      items: [{
        vendor: { _id: vendorId, code: 'BEEFUL', name: 'Beeful', status: 'ACTIVE' },
        vendorProduct: { _id: productId, code: 'PRODUCT_1717', name: 'Heavyweight T-Shirt', status: 'ACTIVE' },
        vendorCostCenter: {
          _id: costCenterId,
          vendorProductId: productId,
          vendorId,
          code: 'PRODUCT_1717_M_PEPPER',
          name: 'M / PEPPER',
          sku: 'UT-1717-PER-M',
          standardSize: 'M',
          standardColor: 'PEPPER',
          baseCostAmount: 894,
          currency: 'USD',
          status: 'ACTIVE',
        },
      }],
      total: 1,
      page: 1,
      limit: 20,
    });

    const result = await service.searchVendorCostCenters({
      q: 'beeful',
      vendorId,
      size: 'M',
      color: 'PEPPER',
      page: 1,
      limit: 20,
    });

    expect(costCenterRepository.search).toHaveBeenCalledWith(expect.objectContaining({
      q: 'beeful',
      vendorId,
      size: 'M',
      color: 'PEPPER',
      status: 'ACTIVE',
    }));
    expect(result).toMatchObject({
      items: [{
        vendor: { id: vendorId, code: 'BEEFUL', name: 'Beeful' },
        vendorProduct: { id: productId, code: 'PRODUCT_1717', name: 'Heavyweight T-Shirt' },
        vendorCostCenter: {
          id: costCenterId,
          sku: 'UT-1717-PER-M',
          standardSize: 'M',
          standardColor: 'PEPPER',
          baseCostAmount: 894,
        },
      }],
      pagination: { total: 1, page: 1, limit: 20 },
    });
  });

  test('create/update cost centers validate parent and strip identity fields', async () => {
    costCenterRepository.create.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      name: 'Black L',
      vendorSize: 'L',
      vendorColor: 'Black',
      standardSize: 'L',
      standardColor: 'Black',
      status: 'ACTIVE',
      baseCostAmount: 1200,
      currency: 'USD',
    });
    costCenterRepository.findById.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      code: 'BLACK_L',
      name: 'Black L',
      status: 'ACTIVE',
    });
    costCenterRepository.update.mockResolvedValue({
      _id: costCenterId,
      vendorProductId: productId,
      code: 'BLACK_L',
      name: 'Updated',
      status: 'ACTIVE',
      baseCostAmount: 1300,
      currency: 'USD',
    });

    const created = await service.createVendorCostCenter(productId, {
      code: ' black_l ',
      name: 'Black L',
      vendorSize: 'L',
      vendorColor: 'Black',
      standardSize: 'L',
      standardColor: 'Black',
      domesticShipping: { economyAmount: 499 },
    });
    expect(costCenterRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorProductId: productId,
      vendorId,
      code: 'BLACK_L',
      domesticShipping: { economyAmount: 499 },
    }));
    expect(created).toMatchObject({ code: 'BLACK_L', vendorSize: 'L', standardColor: 'Black' });

    await service.updateVendorCostCenter(productId, costCenterId, {
      vendorProductId: '660000000000000000000999',
      code: 'OTHER',
      name: 'Updated',
      standardSize: 'XL',
    });
    expect(costCenterRepository.update).toHaveBeenCalledWith(costCenterId, { name: 'Updated', standardSize: 'XL' });
  });
});
