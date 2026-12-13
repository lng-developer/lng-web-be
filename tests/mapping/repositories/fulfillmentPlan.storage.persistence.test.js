const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const FulfillmentPlan = require('../../../src/modules/mapping/models/fulfillmentPlan.model');
const repository = require('../../../src/modules/mapping/repositories/fulfillmentPlan.repository');
const { toFulfillmentPlanDto } = require('../../../src/modules/mapping/dtos/fulfillmentPlan.dto');
const { missingCostEstimateFilter } = require('../../../src/modules/mapping/scripts/backfillFulfillmentCostEstimates');

const flag = 'FULFILLMENT_PLAN_SNAPSHOT_PACKED_WRITE';
const id = () => new mongoose.Types.ObjectId();
let server;

jest.setTimeout(60000);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri('lng_web_be_develop'));
  await FulfillmentPlan.init();
});

afterEach(() => {
  delete process.env[flag];
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

test('packs only the frozen cost center and preserves Workbench reads, cost backfill and rollback', async () => {
  const orderItemId = id();
  const orderId = id();
  const orderItems = mongoose.connection.db.collection('orderitems');
  await orderItems.insertOne({ _id: orderItemId });
  const storedCost = {
    currency: 'USD',
    totalAmount: 1615,
    lines: [{ code: 'BASE', amount: 1150 }, { code: 'SHIPPING', amount: 465 }],
    signals: { shippingRateVersion: 2, baseRateVersion: 1 },
  };
  const snapshot = {
    orderItem: { id: String(orderItemId), sku: 'STORE-CFG-123', externalOrderId: 'OLD-ORDER-42' },
    listing: { id: String(id()), sku: 'LISTING-OLD' },
    vendor: { id: String(id()), code: 'BURGERPRINTS' },
    vendorProduct: { vendor: { id: String(id()) } },
    vendorCostCenter: {
      id: String(id()), sku: 'VENDOR-OLD', baseCostAmount: 1150, currency: 'usd',
      matchReasons: Array.from({ length: 20 }, () => 'Selected by current merchant routing rule'),
      costEstimate: storedCost,
      source: { effectiveFrom: new Date('2026-11-20T00:00:00Z'), rateVersion: 2 },
    },
    costEstimate: null,
  };
  const plan = await repository.upsertByOrderItem(orderItemId, {
    orderItemId, orderId, shopId: id(), salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US',
    status: 'BLOCKED', selectionMode: 'AUTO', vendorProductId: id(), vendorCostCenterId: id(), snapshot,
  });

  const raw = () => FulfillmentPlan.collection.findOne({ _id: plan._id });
  const before = await raw();
  const batchBefore = (await repository.listByOrderItemIds([orderItemId])).map(toFulfillmentPlanDto);
  const unmatched = await repository.listUnmatched({ q: 'OLD-ORDER-42' });
  const stats = () => mongoose.connection.db.command({ collStats: FulfillmentPlan.collection.name });
  const originalSize = (await stats()).size;
  await expect(repository.rewriteSnapshotCostCenters({ mode: 'pack' })).resolves.toMatchObject({
    scanned: 1, eligible: 1, written: 0,
  });
  expect(await raw()).toEqual(before);
  await expect(repository.rewriteSnapshotCostCenters({ mode: 'pack', dryRun: false })).resolves.toMatchObject({
    written: 1, conflicts: 0,
  });
  await expect(repository.rewriteSnapshotCostCenters({ mode: 'pack', dryRun: false })).resolves.toMatchObject({ written: 0 });
  const packed = await raw();
  expect(packed._packedBson).toBeDefined();
  expect(packed.snapshot).toEqual({ ...before.snapshot, vendorCostCenter: null });
  expect(packed.updatedAt).toEqual(before.updatedAt);
  expect((await stats()).size).toBeLessThan(originalSize);
  await expect(repository.findByOrderItem(orderItemId)).resolves.toEqual(before);
  await expect(repository.listByOrder(orderId)).resolves.toEqual([before]);
  await expect(repository.listUnmatched({ q: 'OLD-ORDER-42' })).resolves.toEqual(unmatched);
  await expect(repository.listBlockedOrderItemIdsForRuleScope({ configCode: 'CFG' }))
    .resolves.toEqual([{ _id: before._id, orderItemId }]);
  expect((await repository.listByOrderItemIds([orderItemId])).map(toFulfillmentPlanDto)).toEqual(batchBefore);

  await expect(repository.rewriteSnapshotCostCenters({ mode: 'inline', dryRun: false })).resolves.toMatchObject({ written: 1 });
  expect(await raw()).toEqual(before);
  expect((await stats()).size).toBe(originalSize);

  process.env[flag] = 'true';
  const ready = await repository.upsertByOrderItem(orderItemId, { status: 'READY', selectionMode: 'MANUAL', snapshot });
  expect((await raw())._packedBson).toBeDefined();
  expect(ready.snapshot).toEqual(before.snapshot);
  const missingCost = { _id: before._id, ...missingCostEstimateFilter() };
  expect(await FulfillmentPlan.countDocuments(missingCost)).toBe(1);
  await FulfillmentPlan.updateOne(missingCost, { $set: { 'snapshot.costEstimate': storedCost } }, { runValidators: true });
  const afterCost = await repository.findByOrderItem(orderItemId);
  expect(toFulfillmentPlanDto(afterCost).costEstimate).toMatchObject(storedCost);
  expect(afterCost.snapshot.vendorCostCenter).toEqual(before.snapshot.vendorCostCenter);
  const changed = await repository.updateSnapshot(orderItemId, {
    ...afterCost.snapshot, orderItem: { ...afterCost.snapshot.orderItem, quantity: 2 },
  });
  expect(changed.snapshot.orderItem.quantity).toBe(2);
  expect((await raw())._packedBson).toBeDefined();

  delete process.env[flag];
  const rematched = await repository.upsertByOrderItem(orderItemId, {
    status: 'BLOCKED',
    snapshot: { ...changed.snapshot, vendor: null, vendorProduct: null, vendorCostCenter: null, costEstimate: null },
  });
  expect(rematched.snapshot.vendorCostCenter).toBeNull();
  expect((await raw())._packedBson).toBeUndefined();
});

test('stage badges count blocked plans and match the workbench queue', async () => {
  const shopId = id();
  const plans = [
    {
      shopId,
      orderItemId: id(),
      status: 'BLOCKED',
      blockingReasons: ['LISTING_NOT_FOUND', 'NO_VENDOR_PRODUCT_CANDIDATE'],
    },
    {
      shopId,
      orderItemId: id(),
      status: 'READY',
      blockingReasons: ['LISTING_NOT_FOUND', 'NO_VENDOR_COST_CENTER_CANDIDATE'],
    },
  ];
  const orderId = id();
  await mongoose.connection.db.collection('orderitems').insertMany(
    plans.map(({ orderItemId }) => ({ _id: orderItemId, orderId, externalItemId: String(orderItemId) })),
  );
  await FulfillmentPlan.collection.insertMany(plans);

  const [summary, productQueue, valueAliasesQueue] = await Promise.all([
    repository.summarize({ shopId }),
    repository.listUnmatched({ shopId, blockers: ['LISTING_NOT_FOUND'] }),
    repository.listUnmatched({ shopId, blockers: ['NO_VENDOR_COST_CENTER_CANDIDATE'] }),
  ]);

  expect(summary.byStatus).toEqual({ BLOCKED: 1, READY: 1 });
  expect(summary.byStage).toEqual({ PRODUCT_MAPPING: 1, VENDOR_ROUTING: 1 });
  expect(summary.byStage.PRODUCT_MAPPING).toBe(productQueue.pagination.total);
  expect(summary.byStage.VALUE_ALIASES || 0).toBe(valueAliasesQueue.pagination.total);
});
