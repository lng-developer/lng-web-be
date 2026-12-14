const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Vendor = require('../../../src/modules/vendor/models/vendor.model');
const Product = require('../../../src/modules/vendor/models/vendorProduct.model');
const Center = require('../../../src/modules/vendor/models/vendorCostCenter.model');
const service = require('../../../src/modules/vendor/services/vendor.service');
const adapter = require('../../../src/modules/vendor/services/beeful.adapter');

jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

test('BeeFul sync joins existing SKUs, preserves rates, and gates mapping on prices and live stock', async () => {
  const mongo = await MongoMemoryServer.create();
  const original = process.env.VENDOR_CREDENTIAL_SECRET;
  process.env.VENDOR_CREDENTIAL_SECRET = 'fixture';
  const variant = (sku, id, stock) => ({ sku, variant_id: id, name: 'Tee', style: '1717',
    brand: 'CC', productCode: 'UT', size: 'M', color: sku, stock });
  const rows = [variant('BLUE', 1, 2), variant('RED', 2, 0), { ...variant('GRAY', 3, 1), name: 'T ee' },
    { ...variant('GREEN', 4, 5), style: '5000' }];
  const request = jest.spyOn(global, 'fetch').mockImplementation(async (_url, options) => {
    expect(options.method).toBe('GET');
    return { ok: true, json: async () => rows };
  });
  try {
    await mongoose.connect(mongo.getUri());
    const vendor = await Vendor.create({ code: 'BEEFUL', name: 'BeeFul', providerKey: 'BEEFUL', fulfillmentType: 'POD' });
    const vendorId = vendor.id;
    await service.updateVendorIntegrationConfig(vendorId, { adapterKey: 'BEEFUL', mode: 'NATIVE',
      baseUrl: adapter.baseUrl, authType: 'API_KEY', accessToken: 'fixture' }, { system: true });
    await service.testVendorIntegrationConnection(vendorId, { system: true });
    const product = await Product.create({ vendorId, code: 'PRODUCT_1717', externalProductId: '1717',
      name: 'My tee', baseCostAmount: 894 });
    const blue = await Center.create({ vendorId, vendorProductId: product.id, code: 'LEGACY_BLUE', sku: 'BLUE',
      name: 'Blue tee', baseCostAmount: 1094, standardColor: 'Azure', domesticShipping: { economyAmount: 500 } });
    const catalog = await service.getBeefulProducts(vendorId);
    expect(catalog.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: '1717', total: 3, inStock: 2 })]));
    const run = () => service.importBeefulCatalogProducts({ vendorId, styles: ['1717', '5000'] }, { system: true });
    expect(await run()).toMatchObject({ createdProducts: 1, createdCostCenters: 3, updatedCostCenters: 1 });
    expect(await run()).toMatchObject({ createdProducts: 0, createdCostCenters: 0 });
    expect(await Product.countDocuments()).toBe(2);
    expect(await Center.countDocuments()).toBe(4);
    expect(await Center.findById(blue.id).lean()).toMatchObject({ code: 'LEGACY_BLUE', baseCostAmount: 1094,
      domesticShipping: { economyAmount: 500 }, standardColor: 'Azure', metadata: { beeful: { stock: 2, variantId: 1 } } });
    const list = await service.listVendorCostCenters(product.id);
    expect(list.items.find(r => r.sku === 'GRAY')).toMatchObject({ stock: 1, priceMissing: true });
    expect(list.items.find(r => r.sku === 'RED')).toMatchObject({ stock: 0 });
    const available = async () => (await service.getVendorProductOptions(product.id)).allCandidates.map(r => r.sku);
    expect(await available()).toEqual(['BLUE']);
    expect((await service.getVendorProductOptions(product.id, { scope: 'dimensions' })).options.colors).toEqual(['Azure']);
    expect((await service.searchVendorCostCenters({ vendorId })).pagination.total).toBe(1);
    expect((await service.searchVendorCostCenters({ q: 'GRAY' })).items).toHaveLength(0);
    for (const sku of ['GRAY', 'RED']) {
      await service.updateVendorCostCenter(product.id, list.items.find(row => row.sku === sku).id, {
        costRate: { effectiveFrom: '2026-01-01', baseCostAmount: 1299 },
      }, { system: true });
    }
    expect((await available()).sort()).toEqual(['BLUE', 'GRAY']);
    const gray = await Center.findOne({ sku: 'GRAY' }).lean();
    const oldOrder = { orderedAt: '2025-12-31', fresh: true };
    await expect(service.filterAvailableVendorCostCenters(vendor, [gray], oldOrder)).rejects.toThrow(/price effective/);
    const options = await service.getVendorProductOptions(product.id, { orderedAt: oldOrder.orderedAt });
    expect(options.allCandidates.map(row => row.sku)).toEqual(['BLUE']);
    const before = request.mock.calls.length;
    rows[0].stock = 0;
    expect(await service.filterAvailableVendorCostCenters(vendor, [blue], { fresh: true })).toEqual([]);
    expect(request).toHaveBeenCalledTimes(before + 1);
    expect(await available()).toEqual(['GRAY']);
    rows[1].stock = 4;
    const refreshed = await service.listVendorCostCenters(product.id, { freshStock: true });
    expect(refreshed.items.find(row => row.sku === 'RED').stock).toBe(4);
    expect(await service.filterAvailableVendorCostCenters(vendor, [{ sku: 'RED', baseCostAmount: 1200 }], { quantity: 5 })).toEqual([]);
    await service.syncVendorProductFromIntegration(product.id, { system: true });
    expect((await available()).sort()).toEqual(['GRAY', 'RED']);
    expect((await Center.findOne({ sku: 'GRAY' }).lean()).costRateHistory.at(-1).baseCostAmount).toBe(1299);
    const manual = await Product.create({ vendorId, code: '5000', name: 'Manual' });
    await expect(service.syncVendorProductFromIntegration(manual.id, { system: true })).rejects.toThrow(/external product ID/);
    rows.push(rows[0]);
    await expect(run()).rejects.toThrow(/duplicate/i);
    expect(await available()).toEqual([]);
    expect(await Center.countDocuments()).toBe(4);
  } finally {
    if (original == null) delete process.env.VENDOR_CREDENTIAL_SECRET;
    else process.env.VENDOR_CREDENTIAL_SECRET = original;
    jest.restoreAllMocks();
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 60000);
