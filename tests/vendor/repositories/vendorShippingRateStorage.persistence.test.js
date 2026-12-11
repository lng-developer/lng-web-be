const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const repository = require('../../../src/modules/vendor/repositories/vendorCostCenter.repository');
const VendorCostCenter = require('../../../src/modules/vendor/models/vendorCostCenter.model');
const VendorProduct = require('../../../src/modules/vendor/models/vendorProduct.model');
const Vendor = require('../../../src/modules/vendor/models/vendor.model');
const { selectCostRate, getBurgerprintsShipping } = require('../../../src/modules/vendor/public');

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
  await VendorCostCenter.deleteMany({});
  await mongoose.connection.db.collection('vendorshippingratetables').deleteMany({});
});

afterEach(() => {
  if (originalWrites === undefined) delete process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES;
  else process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES = originalWrites;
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
