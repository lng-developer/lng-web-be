const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
jest.mock('../../../src/modules/order/services/orderTimeline.service', () => ({ appendTimeline: jest.fn() }));
jest.mock('../../../src/modules/order/services/orderNotification.service', () => ({
  notifyAssignedStaff: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderProductionRecheck.service', () => ({
  recheckProductionForOrder: jest.fn(),
}));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));
const Order = require('../../../src/modules/order/models/order.model');
const Case = require('../../../src/modules/order/models/orderCase.model');
const {
  prepareManifest,
  applyManifest,
  parseOptions,
} = require('../../../src/modules/order/scripts/backfillAutoCases');
const { rollbackPlan } = require('../../../src/modules/order/scripts/planAutoCaseRollback');
const { inspectIndexes } = require('../../../src/modules/order/scripts/ensureAutoCaseIndexes');
const notifications = require('../../../src/modules/order/services/orderNotification.service');
jest.setTimeout(120000);
const shopId = new mongoose.Types.ObjectId().toString();
const orderId = new mongoose.Types.ObjectId();
const staleId = new mongoose.Types.ObjectId();
const options = { shopId, runId: 'fixture-01', limit: 2, now: new Date('2026-12-15') };
const originalEnv = process.env;
let db;
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
  await Case.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
  process.env = originalEnv;
});

test('CLI requires a named shop, bounded page and manifest for apply', () => {
  const args = ['--shop', shopId, '--run-id', options.runId];
  expect(parseOptions(args).apply).toBe(false);
  expect(() => parseOptions([...args, '--limit', '0'])).toThrow();
  expect(() => parseOptions([...args, '--apply'])).toThrow();
  expect(() => parseOptions(['--run-id', 'test'])).toThrow();
});
test('hourly scan limits candidates to active orders and orders with a still-open case even if the summary is stale', async () => {
  const { listOrderIds } = require('../../../src/modules/order/repositories/autoCaseScan.repository');
  const shop = new mongoose.Types.ObjectId();
  const ids = Array.from({ length: 4 }, () => new mongoose.Types.ObjectId());
  await Order.collection.insertMany(
    ids.map((_id, index) => ({
      _id,
      shopId: shop,
      status: index === 1 ? 'PROCESSING' : 'CANCELLED',
      caseStatus: 'NONE',
    })),
  );
  await Case.collection.insertOne({ orderId: ids[3], shopId: shop, status: 'OPEN', caseType: 'ADDRESS' });
  const selected = await listOrderIds({ shopId: shop, activeOnly: true, limit: 20 });
  expect(selected.map((row) => String(row._id))).toEqual([String(ids[1]), String(ids[3])]);
  await Case.deleteMany({ shopId: shop });
});

test('preview exposes internal IDs only, preserves legacy/manual rows and compares versions before silent apply', async () => {
  process.env = { ...originalEnv, AUTO_CASE_MODE: 'off', AUTO_CASE_SHOP_IDS: '' };
  const sample = {
    shopId: new mongoose.Types.ObjectId(shopId),
    status: 'PROCESSING',
    caseStatus: 'OPEN',
    updatedAt: new Date('2026-12-01'),
    addressValidationStatus: 'INVALID',
    shippingAddress: { countryCode: 'US', city: 'secret-city' },
  };
  await Order.collection.insertMany([orderId, staleId].map((_id) => ({ ...sample, _id })));
  const legacyId = new mongoose.Types.ObjectId();
  await Case.collection.insertMany([
    { _id: legacyId, orderId, shopId: sample.shopId, status: 'OPEN', title: 'private', caseType: 'OTHER' },
    {
      orderId,
      shopId: sample.shopId,
      status: 'OPEN',
      source: 'MANUAL',
      title: 'private',
      caseType: 'ADDRESS',
    },
  ]);
  const plan = await prepareManifest(options);
  expect(plan.legacyReview).toEqual([String(legacyId)]);
  expect(plan.counts.wouldOpen).toBe(2);
  expect(JSON.stringify(plan)).not.toMatch(/secret-city|private/);
  expect(await Case.countDocuments()).toBe(2);
  expect((await inspectIndexes()).duplicates).toEqual([]);
  expect((await inspectIndexes()).existing).toContain('unique_open_system_case');
  process.env.AUTO_CASE_MODE = 'live';
  const altered = JSON.parse(JSON.stringify(plan));
  altered.orders[0].version = 'edited';
  await expect(applyManifest(altered, options)).rejects.toThrow();
  await expect(applyManifest(plan, { ...options, runId: 'other' })).rejects.toThrow();
  await Order.updateOne({ _id: staleId }, { $set: { status: 'CANCELLED' } });
  const applied = await applyManifest(JSON.parse(JSON.stringify(plan)), options);
  expect(applied.applied).toEqual([String(orderId)]);
  expect(applied.skipped).toContain(String(staleId));
  expect(await Case.countDocuments({ source: 'SYSTEM' })).toBe(1);
  expect(await Case.countDocuments({ status: 'OPEN' })).toBe(3);
  expect(await Order.findById(orderId).lean()).toMatchObject({ hasBlockingCase: true, blockingCaseCount: 3 });
  expect(notifications.notifyAssignedStaff).not.toHaveBeenCalled();
  expect((await applyManifest(plan, options)).applied).toEqual([]);
  const opened = await Case.findOne({ source: 'SYSTEM' }).lean();
  expect((await rollbackPlan(options)).candidates).toEqual([String(opened._id)]);
  await Case.updateOne({ _id: opened._id }, { $push: { comments: { body: 'reviewed' } } });
  expect((await rollbackPlan(options)).candidates).toEqual([]);
  expect(await Case.countDocuments()).toBe(3);
});

test('summary-only manifest cannot update a shop excluded from live writes', async () => {
  const shop = new mongoose.Types.ObjectId();
  const id = new mongoose.Types.ObjectId();
  process.env = { ...originalEnv, AUTO_CASE_MODE: 'live', AUTO_CASE_SHOP_IDS: shopId };
  await Order.collection.insertOne({ _id: id, shopId: shop, status: 'PROCESSING', caseStatus: 'OPEN' });
  const opts = { ...options, shopId: String(shop) };
  const plan = await prepareManifest(opts);
  expect((await applyManifest(plan, opts)).skipped).toEqual([String(id)]);
  expect((await Order.findById(id).lean()).caseStatus).toBe('OPEN');
});
test('live snapshots isolate split packages, resolve confirmed tracking and keep a separate manual case', async () => {
  const Item = require('../../../src/modules/order/models/orderItem.model');
  const Submission = require('../../../src/modules/vendorSubmission/models/vendorSubmission.model');
  const Shipment = require('../../../src/modules/shipment/models/shipment.model');
  const { runAutoCaseScan } = require('../../../src/modules/order/services/autoCaseReconciliation.service');
  const oid = () => new mongoose.Types.ObjectId();
  const scope = { orderId: oid(), shopId: oid(), orderItemId: oid(), vendorSubmissionId: oid() };
  const { orderId, shopId, orderItemId, vendorSubmissionId } = scope;
  process.env = { ...originalEnv, AUTO_CASE_SHOP_IDS: String(shopId), AUTO_CASE_MODE: 'live' };
  const now = new Date();
  const submittedAt = new Date(+now - 72 * 3600000);
  await Order.collection.insertOne({
    _id: orderId,
    shopId,
    status: 'PROCESSING',
    salesChannelCode: 'ETSY',
    shipByDate: new Date(+now - 3600000),
  });
  await Item.collection.insertOne({ _id: orderItemId, orderId, shopId, status: 'SENT_TO_VENDOR' });
  await Submission.collection.insertOne({
    _id: vendorSubmissionId,
    orderItemId,
    orderId,
    shopId,
    status: 'SUBMITTED',
    submittedAt,
  });
  const ids = [oid(), oid()];
  await Shipment.collection.insertMany(
    ids.map((_id) => ({ ...scope, _id, status: 'TRACKING_PENDING', createdAt: submittedAt })),
  );
  await Case.collection.insertOne({
    orderId,
    shopId,
    caseType: 'OTHER',
    source: 'MANUAL',
    status: 'OPEN',
    blocking: false,
  });
  async function run() {
    const page = await runAutoCaseScan({ shopId: String(shopId), mode: 'live', now: new Date() });
    expect(page.counts.errors).toBe(0);
  }
  await run();
  await run();
  expect(await Case.countDocuments({ orderId, status: 'OPEN' })).toBe(5);
  expect((await Order.findById(orderId).lean()).hasBlockingCase).toBe(false);
  await Shipment.collection.updateOne(
    { _id: ids[0] },
    { $set: { carrier: 'USPS', trackingNumber: '9214490000000000000000', updatedAt: new Date() } },
  );
  await run();
  expect(await Case.countDocuments({ orderId, status: 'OPEN', shipmentId: ids[0] })).toBe(3);
  for (const [i, id] of ids.entries()) {
    await Shipment.collection.updateOne(
      { _id: id },
      {
        $set: {
          carrier: 'USPS',
          trackingNumber: ['9214490000000000000003', '9214490000000000000010'][i],
          updatedAt: new Date(),
        },
      },
    );
    await run();
    expect(await Case.countDocuments({ orderId, status: 'OPEN', shipmentId: id })).toBe(0);
    expect(await Case.countDocuments({ orderId, status: 'OPEN' })).toBe(i === 0 ? 3 : 1);
  }
  expect(await Case.countDocuments({ orderId, status: 'RESOLVED' })).toBe(5);
});
