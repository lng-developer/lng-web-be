const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const ProductionTask = require('../../../src/modules/production/models/productionTask.model');
const DesignTask = require('../../../src/modules/design/models/designTask.model');
const production = require('../../../src/modules/production/repositories/productionTask.repository');
const design = require('../../../src/modules/design/repositories/designTask.repository');

let server;
test('scale file totals retain shop boundaries and the first match for competing legacy listing IDs', async () => {
  const id = () => new mongoose.Types.ObjectId();
  const shopA = id(), shopB = id(), first = id(), second = id();
  const task = { status: 'NEED_SCALE', scaleStatus: 'NEED_SCALE', orderId: id(), orderItemId: id() };
  await ProductionTask.collection.insertMany([
    { ...task, shopId: shopA, listingSnapshot: { id: String(second), _id: first } },
    { ...task, shopId: shopB, listingSnapshot: { _id: String(first) } },
    { ...task, shopId: id(), listingSnapshot: { id: String(first) } },
  ]);
  const rows = await production.summarizeScaleFilesByListings([
    { asin: 'FIRST', listings: [{ shopId: shopA, listingId: first }] },
    { asin: 'SECOND', listings: [{ shopId: shopA, listingId: second }, { shopId: shopB, listingId: first }] },
  ], { includeOrderCount: true });
  expect(rows.sort((a, b) => a.asin.localeCompare(b.asin))).toEqual(['FIRST', 'SECOND'].map(asin => ({
    asin, productionTaskCount: 1, totalFileCount: 1, scaledFileCount: 0,
    orderCount: 1, orderItemCount: 1, pendingOrderItemCount: 1,
  })));
  await ProductionTask.collection.deleteMany({ orderItemId: task.orderItemId });
});
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('production urgency orders the entire queue before page boundaries and ignores recent edits', async () => {
  const row = (name, due, ordered, status = 'NEED_SCALE') => ({ _id: new mongoose.Types.ObjectId(), designNote: name, orderItemSnapshot: { externalOrderId: name }, status,
    createdAt: new Date('2026-11-25'), updatedAt: new Date('2026-11-25'),
    orderSnapshot: { shipByDate: due ? new Date(due) : null, orderedAt: new Date(ordered) } });
  await ProductionTask.collection.insertMany([
    row('no deadline', null, '2026-11-01'),
    row('later', '2026-11-28', '2026-11-01'),
    row('same deadline newer order', '2026-11-24', '2026-11-20'),
    row('same deadline older order', '2026-11-24', '2026-11-10'),
    row('oldest overdue', '2026-11-21', '2026-11-15'),
    row('completed', '2026-11-01', '2026-11-01', 'SENT_TO_VENDOR'),
  ]);
  const first = await production.list({ sort: 'urgency', page: 1, limit: 2 });
  const second = await production.list({ sort: 'urgency', page: 2, limit: 2 });
  const third = await production.list({ sort: 'urgency', page: 3, limit: 2 });
  expect([...first.items, ...second.items, ...third.items].map(x => x.designNote)).toEqual([
    'oldest overdue', 'same deadline older order', 'same deadline newer order', 'later', 'no deadline', 'completed',
  ]);
  expect(first.total).toBe(6);
  await ProductionTask.collection.insertOne(row('blocked', '2026-11-01', '2026-11-01', 'BLOCKED'));
  const counts = await production.summarizeQueueCounts({});
  expect(counts.unassigned).toBe(5);
  expect(counts.blocked).toBe(1);
});

test('design ranks urgency explicitly and keeps older pending work ahead of recently edited work', async () => {
  await DesignTask.collection.insertMany([
    { brief: 'normal', priority: 'NORMAL', status: 'REQUESTED', createdAt: new Date('2026-11-01') },
    { brief: 'urgent newer', priority: 'URGENT', status: 'REQUESTED', createdAt: new Date('2026-11-20') },
    { brief: 'urgent older', priority: 'URGENT', status: 'IN_PROGRESS', createdAt: new Date('2026-11-10'), updatedAt: new Date('2026-11-25') },
    { brief: 'high', priority: 'HIGH', status: 'ASSIGNED', createdAt: new Date('2026-11-02') },
    { brief: 'completed', priority: 'URGENT', status: 'APPROVED', createdAt: new Date('2026-11-01') },
  ]);
  const result = await design.list({ sortBy: 'urgency', page: 1, limit: 10 });
  expect(result.items.map(x => x.brief)).toEqual(['urgent older', 'urgent newer', 'high', 'normal', 'completed']);
});

test('task filtering and export match filename and QC on the same output file inside the readable shop', async () => {
  const id = () => new mongoose.Types.ObjectId();
  const shop = id();
  const asset = id();
  const output = (outputAssetId, qcStatus) => ({ _id: id(), outputAssetId, qcStatus });
  const task = (shopId, fileChecks) => ({
    _id: id(), shopId, status: 'QC_PENDING',
    orderItemSnapshot: { salesChannelCode: 'ETSY', sku: 'FILE-TEST' }, fileChecks,
  });
  const matching = task(shop, [output(asset, 'PASSED')]);
  const missing = task(shop, [{ _id: id(), inputAssetId: id(), outputAssetId: null }]);
  await ProductionTask.collection.insertMany([
    matching, missing,
    task(shop, [output(asset, 'REJECTED'), output(id(), 'PASSED')]),
    task(id(), [output(asset, 'PASSED')]),
  ]);
  const scope = { shopIds: [shop], salesChannelCode: 'ETSY' };
  const query = { ...scope, outputAssetIds: [String(asset)], fileQcStatus: 'PASSED' };
  const page = await production.list(query);
  const exported = await production.listForExport(query);
  expect(page.total).toBe(1);
  expect(page.items.map((row) => row._id)).toEqual([matching._id]);
  expect(exported.map((row) => row._id)).toEqual([matching._id]);
  expect((await production.summarize(query)).total).toBe(1);
  expect((await production.list({ ...scope, fileOutput: 'MISSING' })).items.map((row) => row._id))
    .toEqual([missing._id]);
});

test('PSD file links include legacy submissions and keep requester scope in the export', async () => {
  const id = () => new mongoose.Types.ObjectId();
  const requester = id();
  const submitter = id();
  const asset = id();
  const task = (requestedByAccountId, submittedAssetIds, taskType = 'PSD_TEMPLATE') => ({
    _id: id(), taskType, requestedByAccountId, submittedAssetIds,
    submittedBy: submitter, submittedAt: new Date('2026-12-02'),
    listingSnapshot: { salesChannelCode: 'ETSY' },
  });
  const ideaAsset = id();
  await DesignTask.collection.insertMany([task(requester, [asset]), task(id(), [id()]), task(requester, [ideaAsset], 'IDEA')]);
  const query = { requestedByAccountIds: [requester], salesChannelCode: 'ETSY', submitterId: submitter };
  const list = await design.listTaskFileLinks(query);
  const exportedPsd = await design.listTaskFileLinks({ ...query, taskType: 'PSD_TEMPLATE' }, { exportLimit: 5001 });
  expect(list).toMatchObject({ total: 2, byRole: { SUBMISSION: 2 }, submitterIds: [submitter] });
  expect(list.items.map((row) => row.fileLinks.assetId)).toEqual(expect.arrayContaining([asset, ideaAsset]));
  expect(exportedPsd.items.map((row) => row.fileLinks.assetId)).toEqual([asset]);
});
