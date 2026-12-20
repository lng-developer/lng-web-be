const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  rebuildOrderWorkbenchProjection: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({ listEmployeeProfilesByEmployeeCodes: jest.fn() }));
const hrPublic = require('../../../src/modules/hr/public');
const Order = require('../../../src/modules/order/models/order.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const sellerBackfill = require('../../../src/modules/order/services/orderSellerBackfill.service');
const projection = require('../../../src/modules/order/services/orderWorkbenchProjection.service');

const from = new Date('2026-12-02T17:00:00.000Z');
const before = new Date(from.getTime() - 1);
const newId = () => new mongoose.Types.ObjectId();
const shopId = newId();
const scope = { shopId: String(shopId), salesChannelCode: 'AMAZON', marketplaceCode: 'US' };

let mongodb;
beforeAll(async () => {
  mongodb = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongodb.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongodb) await mongodb.stop();
});

beforeEach(async () => {
  await Promise.all([Order.deleteMany({}), OrderItem.deleteMany({})]);
  jest.clearAllMocks();
});

async function insertItem(sku, orderedAt, { externalData = {}, ...overrides } = {}) {
  const itemId = newId();
  const orderId = newId();
  const externalOrderId = String(orderId);
  const identity = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', ...overrides, externalOrderId };
  await Order.collection.insertOne({ _id: orderId, ...identity, orderedAt, createdAt: from });
  await OrderItem.collection.insertOne({
    _id: itemId, externalItemId: '1', orderId, ...identity, sku, externalData, price: { itemPriceAmount: 850 },
  });
  return { itemId, orderId };
}

test('pages matching current and original SKU only for eligible orders in scope', async () => {
  await insertItem('J2605-PRODUCT', before);
  await insertItem('J2605-PRODUCT', null);
  const first = await insertItem('j2605-PRODUCT', from);
  const second = await insertItem('J2504-PRODUCT', from, { externalData: { originalSku: 'J2605-PRODUCT' } });
  await insertItem('J26050-PRODUCT', from);
  await insertItem('J2605-PRODUCT', from, { shopId: newId() });
  await insertItem('J2605-PRODUCT', from, { salesChannelCode: 'ETSY' });
  await insertItem('J2605-PRODUCT', from, { marketplaceCode: 'UK' });

  const query = { scope, sourceCodes: ['J2605'], from, limit: 1 };
  const firstPage = await sellerBackfill.pageSellerBackfillItems(query);
  expect(firstPage).toEqual([expect.objectContaining({ _id: first.itemId, orderId: first.orderId, orderedAt: from })]);
  const secondPage = await sellerBackfill.pageSellerBackfillItems({ ...query, afterId: String(first.itemId) });
  expect(secondPage).toEqual([expect.objectContaining({
    _id: second.itemId, externalData: { originalSku: 'J2605-PRODUCT' },
  })]);
  expect(await sellerBackfill.pageSellerBackfillItems({ ...query, afterId: second.itemId })).toEqual([]);
});

test('updates all SKU assignments atomically and repairs projection on retry', async () => {
  const { itemId, orderId } = await insertItem('J2605-PRODUCT', from, {
    externalData: { originalSku: 'J2522-PRODUCT', platform: { value: 'preserved' } },
  });
  const request = {
    orderItemId: itemId,
    expectedSku: 'J2605-PRODUCT',
    nextSku: 'J2504-PRODUCT',
    originalSku: 'J2605-PRODUCT',
    scope,
    from,
    jobId: String(newId()),
    ruleId: String(newId()),
    sourceSeller: 'J2605',
  };
  const previous = newId();
  const next = newId();
  const other = newId();
  await Order.updateOne({ _id: orderId }, { assignedStaffIds: [previous, other] });
  const sibling = await OrderItem.findById(itemId).lean();
  await OrderItem.collection.insertOne({ ...sibling, _id: newId(), externalItemId: '2', sku: 'J2511-OTHER' });
  hrPublic.listEmployeeProfilesByEmployeeCodes.mockRejectedValueOnce(new Error('HR unavailable'))
    .mockResolvedValue([{ accountId: next }, { accountId: other }, { accountId: next }]);
  await expect(sellerBackfill.applySellerBackfillSku(request)).rejects.toThrow('HR unavailable');
  expect((await OrderItem.findById(itemId).lean()).sku).toBe(request.expectedSku);
  expect((await Order.findById(orderId).lean()).assignedStaffIds).toEqual([previous, other]);
  expect(projection.rebuildOrderWorkbenchProjection).not.toHaveBeenCalled();
  projection.rebuildOrderWorkbenchProjection.mockRejectedValueOnce(new Error('projection unavailable'));
  await expect(sellerBackfill.applySellerBackfillSku(request)).rejects.toThrow('projection unavailable');
  expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledWith(expect.arrayContaining(['J2504', 'J2511']));
  expect((await Order.findById(orderId).lean()).assignedStaffIds).toEqual([next, other]);
  const saved = await OrderItem.findById(itemId).lean();
  expect(saved).toMatchObject({
    sku: 'J2504-PRODUCT',
    externalData: {
      originalSku: 'J2522-PRODUCT',
      platform: { value: 'preserved' },
      sellerMapping: { jobId: request.jobId, ruleId: request.ruleId, sourceSeller: 'J2605' },
    },
    price: { itemPriceAmount: 850 },
  });
  expect(await sellerBackfill.pageSellerBackfillItems({ scope, from, sourceCodes: [], jobId: request.jobId }))
    .toEqual([expect.objectContaining({ _id: itemId })]);
  expect(await sellerBackfill.applySellerBackfillSku(request)).toBe(true);
  expect(await OrderItem.findById(itemId).lean()).toEqual(saved);
  expect(projection.rebuildOrderWorkbenchProjection).toHaveBeenNthCalledWith(
    2, orderId, { system: true, permissions: ['ORDERS:READ'] }, { source: 'SELLER_MAPPING_BACKFILL' },
  );
});

test('does not update a pre-cutoff order or overwrite a different SKU', async () => {
  const oldItem = await insertItem('J2605-PRODUCT', before);
  const changedItem = await insertItem('J2608-PRODUCT', from);
  const request = {
    expectedSku: 'J2605-PRODUCT', nextSku: 'J2504-PRODUCT', originalSku: 'J2605-PRODUCT',
    scope, from, jobId: String(newId()), ruleId: String(newId()), sourceSeller: 'J2605',
  };
  expect(await sellerBackfill.applySellerBackfillSku({ ...request, orderItemId: oldItem.itemId })).toBe(false);
  expect(await sellerBackfill.applySellerBackfillSku({ ...request, orderItemId: changedItem.itemId })).toBe(false);
  expect((await OrderItem.findById(oldItem.itemId).lean()).sku).toBe('J2605-PRODUCT');
  expect((await OrderItem.findById(changedItem.itemId).lean()).sku).toBe('J2608-PRODUCT');
  expect(projection.rebuildOrderWorkbenchProjection).not.toHaveBeenCalled();
});
