const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const repository = require('../../../src/modules/vendor/repositories/vendorCostCenter.repository');
const VendorCostCenter = require('../../../src/modules/vendor/models/vendorCostCenter.model');
const VendorProduct = require('../../../src/modules/vendor/models/vendorProduct.model');
const Vendor = require('../../../src/modules/vendor/models/vendor.model');
const { selectCostRate, getBurgerprintsShipping, getVendorProductOptions } = require('../../../src/modules/vendor/public');

const earlier = new Date('2026-01-01');
const change = new Date('2026-04-01');
const rate = (economyAmount) => ({ countryCode: 'US', method: 'standard', economyAmount, additionalAmount: 125 });
const oldRates = [rate(450)];
const newRates = [rate(675)];
const history = [
  { version: 1, effectiveFrom: earlier, effectiveTo: new Date(change.getTime() - 1), shippingRates: oldRates },
  { version: 2, effectiveFrom: change, effectiveTo: null, shippingRates: newRates },
];
const order = { shippingAddress: { countryCode: 'US' }, shippingService: { level: 'standard' } };
let mongo;
let vendor;
let product;
const originalWrites = process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES;
const originalPackedWrites = process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('vendor_shipping_storage_test'));
  vendor = await Vendor.create({ code: 'BURGERPRINTS', name: 'BurgerPrints', fulfillmentType: 'POD' });
  product = await VendorProduct.create({ vendorId: vendor._id, code: 'TEE', name: 'Tee' });
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES = 'true';
  delete process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE;
  await VendorCostCenter.deleteMany({});
  await mongoose.connection.db.collection('vendorshippingratetables').deleteMany({});
});

test('TwinklPrint refresh preserves manual mapping, shipping, and both service prices', async () => {
  const row = { sku: 'SKU1', name: 'Tee', vendorSize: 'M', vendorColor: 'Bay', status: 'ACTIVE',
    printMethod: 'DTF', baseCostAmount: 972, currency: 'USD',
    twinklprint: { printTech: 'DTF Print', printServices: [{ name: 'Second Side', print_tech: 'DTF Print', service_price: 0 }, { name: 'Second Side', print_tech: 'DTF Print', service_price: 3.6 }] } };
  await repository.bulkUpsertTwinklprint(vendor._id, product._id, [row]);
  const first = await VendorCostCenter.findOne({ sku: row.sku }).lean();
  expect(first.standardColor).toBe('Bay');
  const { toVendorCostCenterDto } = require('../../../src/modules/vendor/dtos/vendor.dto');
  expect(toVendorCostCenterDto(first).printSurcharges).toEqual([{ name: 'Second Side', amounts: [0, 360] }]);
  await VendorCostCenter.updateOne({ _id: first._id }, { $set: { standardColor: 'Green', 'metadata.custom': 1, 'domesticShipping.economyAmount': 500 } });
  await repository.bulkUpsertTwinklprint(vendor._id, product._id, [{ ...row, status: 'INACTIVE' }]);
  const rows = await VendorCostCenter.find({ sku: row.sku }).lean();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ standardColor: 'Green', status: 'INACTIVE', printMethod: 'DTF',
    metadata: { custom: 1, twinklprint: row.twinklprint }, domesticShipping: { economyAmount: 500 } });
});

afterEach(() => {
  if (originalWrites === undefined) delete process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES;
  else process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES = originalWrites;
  if (originalPackedWrites === undefined) delete process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE;
  else process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE = originalPackedWrites;
});

function createLegacy(code, fields = {}) {
  return VendorCostCenter.create({
    vendorId: vendor._id,
    vendorProductId: product._id,
    code,
    sku: code,
    name: code,
    ...fields,
  });
}

test('shares rate tables across variants and prices orders using the historical effective dates', async () => {
  const legacy = await Promise.all([createLegacy('ONE'), createLegacy('TWO')]);
  const updates = legacy.map((center) => ({
    id: center._id,
    version: center.__v,
    domesticShipping: { economyAmount: 675, additionalAmount: 125 },
    shippingRates: newRates,
    costRateHistory: history,
  }));

  expect(await repository.bulkAppendBurgerprintsShipping(updates)).toBe(2);
  const raw = await VendorCostCenter.collection.find({ _id: { $in: legacy.map((row) => row._id) } }).toArray();
  expect(raw[0].shippingRates).toBeUndefined();
  expect(raw[0].shippingRateTableId).toEqual(expect.any(String));
  expect(raw[0].shippingRateTableId).toBe(raw[1].shippingRateTableId);
  expect(raw[0].costRateHistory[0].shippingRateTableId).not.toBe(raw[0].shippingRateTableId);
  expect(raw[0].costRateHistory[1].shippingRateTableId).toBe(raw[0].shippingRateTableId);
  expect(raw.flatMap((row) => row.costRateHistory).every((row) => row.shippingRates === undefined)).toBe(true);
  expect(await mongoose.connection.db.collection('vendorshippingratetables').countDocuments()).toBe(2);

  const row = await repository.findById(legacy[0]._id);
  expect(row.shippingRates).toEqual(newRates);
  expect(row.shippingRateTableId).toBeUndefined();
  expect(getBurgerprintsShipping(order, selectCostRate(row, new Date(change.getTime() - 1))).economyAmount).toBe(450);
  expect(getBurgerprintsShipping(order, selectCostRate(row, change)).economyAmount).toBe(675);
  const page = await repository.search({ q: 'ONE' });
  expect(page.items[0].vendorCostCenter.costRateHistory[0].shippingRates).toEqual(oldRates);
  expect((await repository.listOptionsByProduct(product._id))[0].shippingRates).toEqual(newRates);
  expect(await repository.bulkAppendBurgerprintsShipping(updates)).toBe(0);
});

test('migrates only the selected vendor and restores inline arrays without changing historical prices', async () => {
  const legacy = await createLegacy('MIGRATE', { shippingRates: newRates, costRateHistory: history });
  const noRates = await createLegacy('ABSENT');
  const empty = await createLegacy('EMPTY', { shippingRates: [] });
  const otherVendor = new mongoose.Types.ObjectId();
  const other = await VendorCostCenter.create({
    vendorId: otherVendor, vendorProductId: product._id, code: 'OTHER', name: 'Other', shippingRates: oldRates,
  });
  const readRaw = (center) => VendorCostCenter.collection.findOne({ _id: center._id });

  expect(await repository.migrateShippingRateTables([vendor._id])).toMatchObject({ candidates: 2, updated: 0 });
  expect((await readRaw(legacy)).shippingRates).toEqual(newRates);
  expect(await repository.migrateShippingRateTables([vendor._id], { apply: true })).toMatchObject({ candidates: 2, updated: 2 });
  expect(await repository.migrateShippingRateTables([vendor._id], { apply: true })).toMatchObject({ candidates: 0, updated: 0 });
  expect((await readRaw(legacy)).shippingRates).toBeUndefined();
  expect((await readRaw(other)).shippingRates).toEqual(oldRates);
  expect((await repository.findById(empty._id)).shippingRates).toEqual([]);
  expect((await repository.findById(noRates._id)).shippingRates).toBeUndefined();
  expect(selectCostRate(await repository.findById(legacy._id), earlier).shippingRates).toEqual(oldRates);
  await repository.update(other._id, { shippingRates: oldRates });
  const { updated } = await repository.migrateShippingRateTables(undefined, { apply: true, restoreInline: true });
  expect(updated).toBe(3);
  expect((await readRaw(other)).shippingRates).toEqual(oldRates);
  const restored = await readRaw(legacy);
  expect(restored.shippingRates).toEqual(newRates);
  expect(restored.shippingRateTableId).toBeUndefined();
  expect(restored.costRateHistory.map((value) => value.shippingRates)).toEqual([oldRates, newRates]);
  expect(restored.costRateHistory.map((value) => value.effectiveFrom)).toEqual([earlier, change]);
});

test('uses the historical domestic fee when that version predates detailed shipping tables', async () => {
  const legacy = await createLegacy('DOMESTIC_FALLBACK', {
    shippingRates: newRates,
    costRateHistory: [
      { ...history[0], shippingRates: undefined, domesticShipping: { economyAmount: 399, additionalAmount: 99 } },
      history[1],
    ],
  });
  await repository.migrateShippingRateTables([vendor._id], { apply: true });
  const row = await repository.findById(legacy._id);
  const atOrder = { ...row, ...selectCostRate(row, earlier) };

  expect(getBurgerprintsShipping(order, atOrder)).toEqual({
    method: 'standard', economyAmount: 399, additionalAmount: 99,
  });
  expect(getBurgerprintsShipping(order, { ...row, ...selectCostRate(row, change) }).economyAmount).toBe(675);
});

test('keeps writes inline until all deployed readers can resolve shared tables', async () => {
  delete process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES;
  const row = await repository.create({
    vendorId: vendor._id, vendorProductId: product._id, code: 'ROLLOUT', name: 'Rollout', shippingRates: oldRates,
  });
  await repository.bulkAppendBurgerprintsShipping([{
    id: row._id, version: row.__v, shippingRates: newRates, costRateHistory: history,
  }]);
  const raw = await VendorCostCenter.collection.findOne({ _id: row._id });
  expect(raw.shippingRates).toEqual(newRates);
  expect(raw.costRateHistory[0].shippingRates).toEqual(oldRates);
  expect(raw.shippingRateTableId).toBeUndefined();
  expect(await mongoose.connection.db.collection('vendorshippingratetables').countDocuments()).toBe(0);
});

test('rewrites and restores legacy history with shipping references and date-based fees intact', async () => {
  const legacy = await repository.create({
    vendorId: vendor._id, vendorProductId: product._id, code: 'LEGACY', name: 'Legacy',
    shippingRates: newRates, costRateHistory: history,
  });
  const raw = () => VendorCostCenter.collection.findOne({ _id: legacy._id });
  const before = await raw();
  const dry = await repository.rewriteCostRateHistory();
  expect(dry).toMatchObject({ eligible: 1, written: 0, conflicts: 0 });
  expect(dry.afterBytes).toBeLessThan(dry.beforeBytes);
  expect(await raw()).toEqual(before);
  expect(await repository.rewriteCostRateHistory({ apply: true })).toMatchObject({ written: 1, conflicts: 0 });
  const packed = await raw();
  expect(packed._packedBson).toBeDefined();
  expect(packed.costRateHistory).toBeUndefined();
  expect(packed.updatedAt).toEqual(before.updatedAt);
  expect(packed.__v).toBe(before.__v);
  expect((await repository.findById(legacy._id)).costRateHistory).toEqual(legacy.costRateHistory);
  expect((await repository.listOptionsByProduct(product._id))[0].costRateHistory).toEqual(legacy.costRateHistory);
  expect((await repository.search({ q: 'LEGACY' })).items[0].vendorCostCenter.costRateHistory).toEqual(legacy.costRateHistory);
  expect(getBurgerprintsShipping(order, selectCostRate(await repository.findById(legacy._id), earlier)).economyAmount).toBe(450);
  expect(await repository.rewriteCostRateHistory({ apply: true })).toMatchObject({ written: 0, conflicts: 0 });
  await expect(repository.migrateShippingRateTables(undefined, { restoreInline: true }))
    .rejects.toThrow('Restore inline cost rate history');
  expect(await repository.rewriteCostRateHistory({ apply: true, restoreInline: true }))
    .toMatchObject({ written: 1, conflicts: 0 });
  expect(await raw()).toEqual(before);
});

test('packs validated writes and switches to inline safely with the flag disabled', async () => {
  process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE = 'true';
  const fields = { vendorId: vendor._id, vendorProductId: product._id, shippingRates: oldRates, costRateHistory: history };
  const row = await repository.create({ ...fields, code: 'PACK', name: 'Packed' });
  const [clone] = await repository.createMany([{ ...fields, code: 'CLONE', name: 'Clone' }]);
  const raw = (center = row) => VendorCostCenter.collection.findOne({ _id: center._id });
  expect((await raw())._packedBson).toBeDefined();
  expect((await raw()).costRateHistory).toBeUndefined();
  expect((await raw(clone))._packedBson).toBeDefined();
  expect(clone.costRateHistory).toEqual(row.costRateHistory);

  const updated = await repository.updateIfVersion(row._id, row.__v, { costRateHistory: [history[0]] });
  expect(updated.costRateHistory[0].effectiveFrom).toEqual(earlier);
  expect((await raw()).costRateHistory).toBeUndefined();
  await expect(repository.updateIfVersion(row._id, updated.__v, {
    costRateHistory: [{ version: 1, effectiveFrom: earlier, baseCostAmount: -1 }],
  })).rejects.toThrow('baseCostAmount');

  expect(await repository.bulkAppendBurgerprintsShipping([{
    id: row._id, version: updated.__v, costRateHistory: history, shippingRates: newRates,
  }])).toBe(1);
  expect((await repository.findById(row._id)).costRateHistory).toEqual(row.costRateHistory);
  const packed = await raw();
  await repository.update(row._id, { name: 'Renamed' });
  expect((await raw())._packedBson).toEqual(packed._packedBson);

  delete process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE;
  await repository.update(row._id, { costRateHistory: history });
  const restored = await raw();
  expect(restored._packedBson).toBeUndefined();
  expect(restored.costRateHistory).toHaveLength(2);
});

test('groups active facility SKUs by effective size and color for stock filtering', async () => {
  const fields = { vendorId: vendor._id, vendorProductId: product._id, status: 'ACTIVE', vendorSize: 'XL', vendorColor: 'Forest' };
  await VendorCostCenter.collection.insertMany([
    { ...fields, code: 'A', sku: 'ONE' },
    { ...fields, code: 'B', sku: 'TWO', vendorSize: 'L', standardSize: 'XL' },
    { ...fields, code: 'C', sku: 'THREE', status: 'INACTIVE' },
  ]);
  const rows = await repository.listOptionDimensionsByProduct(product._id, { includeSkus: true });
  expect(rows).toEqual([{ size: 'XL', color: 'Forest', skus: expect.arrayContaining(['ONE', 'TWO']) }]);
  expect(rows[0].skus).toHaveLength(2);
});

test('reads a shared packed quote history once and preserves inline and legacy rates', async () => {
  const { packBsonFields } = require('../../../src/shared/utils/packedBson');
  const quoteHistory = history.map((row, index) => ({
    ...row, baseCostAmount: 800 + index * 100, currency: 'USD',
    domesticShipping: { economyAmount: 450 + index * 225, additionalAmount: 125 },
  }));
  const packed = packBsonFields({ costRateHistory: quoteHistory }, ['costRateHistory']);
  expect(packed._packedBson).toBeDefined();
  const fields = { vendorId: vendor._id, vendorProductId: product._id, status: 'ACTIVE', vendorSize: 'L', vendorColor: 'Blue' };
  await VendorCostCenter.collection.insertMany([
    { ...fields, code: 'Z-PACKED', ...packed },
    { ...fields, code: 'A-PACKED', ...packed },
    { ...fields, code: 'B-INLINE', costRateHistory: quoteHistory },
    { ...fields, code: 'C-LEGACY', baseCostAmount: 700, currency: 'USD', domesticShipping: { economyAmount: 500, additionalAmount: 100 } },
    { ...fields, code: 'D-INACTIVE', status: 'INACTIVE', ...packed },
  ]);
  const aggregation = jest.spyOn(VendorCostCenter, 'aggregate');
  try {
    const rows = await repository.listOptionsByProduct(product._id, { quoteOnly: true, withHistory: true });
    expect(aggregation).toHaveBeenCalledTimes(1);
    expect(rows.map(row => row.code)).toEqual(['A-PACKED', 'B-INLINE', 'C-LEGACY', 'Z-PACKED']);
    expect(rows.map(row => selectCostRate(row, earlier).baseCostAmount)).toEqual([800, 800, 700, 800]);
    expect(rows.map(row => selectCostRate(row, change).domesticShipping.economyAmount)).toEqual([675, 675, 500, 675]);
    expect(rows.every(row => row.vendorSize === 'L' && row.vendorColor === 'Blue')).toBe(true);
    expect(rows.some(row => row._packedBson || row.packedSourceId)).toBe(false);
    expect((await repository.listOptionsByProduct(product._id, { quoteOnly: true })).every(row => !row.costRateHistory)).toBe(true);
    const preview = await getVendorProductOptions(String(product._id), {
      size: 'L', color: 'Blue', orderedAt: earlier, countryCode: 'US', shippingService: 'Standard',
    });
    expect(preview.dimensions).toEqual({ hasSize: true, hasColor: true });
    expect(preview.options).toEqual({ sizes: ['L'], colors: ['Blue'] });
    expect(preview.candidates).toEqual(preview.allCandidates);
    expect(preview.allCandidates.map(row => [row.code, row.baseCostAmount, row.standardShipping.economyAmount]))
      .toEqual([['A-PACKED', 800, 450], ['B-INLINE', 800, 450], ['C-LEGACY', 700, 500], ['Z-PACKED', 800, 450]]);
    await createLegacy('DIFFERENT-SIZE', { standardSize: 'M', vendorSize: 'L', vendorColor: 'Blue' });
    const dimensions = await getVendorProductOptions(String(product._id), { scope: 'dimensions' });
    expect(dimensions.candidates).toEqual([]);
    expect(dimensions.combinations).toEqual(expect.arrayContaining([
      { size: 'L', color: 'Blue' }, { size: 'M', color: 'Blue' },
    ]));
    expect(dimensions.combinations).toHaveLength(2);
    const selected = await getVendorProductOptions(String(product._id), {
      scope: 'selection', size: 'L', color: 'Blue', orderedAt: earlier, countryCode: 'US', shippingService: 'Standard',
    });
    expect(selected.allCandidates).toEqual(preview.allCandidates);
  } finally {
    aggregation.mockRestore();
  }
});

test('production-line backfill preserves attributes and skips rows edited after the read', async () => {
  const [eligible, changed] = await Promise.all([
    createLegacy('LINE-A', { attributes: { material: 'wood' } }),
    createLegacy('LINE-B', { attributes: { material: 'metal' } }),
  ]);
  const candidates = await repository.listActiveMatchProbesByProducts([product._id]);
  await VendorCostCenter.updateOne({ _id: changed._id }, { $set: { 'attributes.production_line': 'ORM1' } });
  const updates = candidates.map(row => ({ ...row, productionLine: 'US1' }));

  expect(await repository.bulkSetMangoteeProductionLines(product._id, updates)).toBe(1);
  expect((await VendorCostCenter.findById(eligible._id).lean()).attributes)
    .toEqual({ material: 'wood', production_line: 'US1' });
  expect((await VendorCostCenter.findById(changed._id).lean()).attributes)
    .toEqual({ material: 'metal', production_line: 'ORM1' });
});
