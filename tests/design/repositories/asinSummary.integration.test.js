const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const DesignTask = require('../../../src/modules/design/models/designTask.model');
const ProductionTask = require('../../../src/modules/production/models/productionTask.model');
const design = require('../../../src/modules/design/repositories/designTask.repository');
const production = require('../../../src/modules/production/repositories/productionTask.repository');

let server;
const id = () => new mongoose.Types.ObjectId();
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('batch matches visible design tasks, grouped ASINs and files before paging and after role filters', async () => {
  const shopId = id(); const listingId = id();
  const task = (sku, asin, extra = {}) => ({ shopId, listingId: id(), taskType: 'PSD_TEMPLATE', status: 'OPEN',
    listingSnapshot: { sku, asin, salesChannelCode: 'AMAZON' }, referenceAssetIds: [id()], ...extra });
  await DesignTask.collection.insertMany([
    task('A-01', 'B1', { listingId }), task('A-02', 'B2', { referenceAssetIds: [], submittedAssetIds: [id()] }),
    task('A-03', 'B3', { shopId: id() }), task('A-04', null),
  ]);
  const query = { shopId, limit: 1, batchSearch: { field: 'sku', values: ['A-01', 'A-02', 'A-03', 'A-04'] } };
  expect(await design.list(query)).toMatchObject({ total: 3, batchMatched: ['A-01', 'A-02', 'A-04'] });
  expect(await design.listAsinGroups(query)).toMatchObject({ total: 2, batchMatched: ['A-01', 'A-02'] });
  expect(await design.listTaskFileLinks({ ...query, role: 'REFERENCE' }))
    .toMatchObject({ total: 2, batchMatched: ['A-01', 'A-04'] });
  expect(await design.list({ ...query, batchSearch: { field: 'listingId', values: [String(listingId)] } }))
    .toMatchObject({ total: 1, batchMatched: [String(listingId)] });
});

test('counts non-cancelled orders and order items separately across listings', async () => {
  const shopId = id(); const listingId = id(); const secondListingId = id(); const orderId = id();
  const task = (order, listing, extra = {}) => ({ orderId: order, orderItemId: id(), shopId, status: 'NEED_SCALE',
    scaleStatus: 'NEED_SCALE', listingSnapshot: { id: String(listing) }, ...extra });
  const beforeNovember = new Date('2026-10-31T16:59:59.999Z');
  const dateFrom = '2026-10-31T17:00:00.000Z';
  const dateTo = '2026-11-30T16:59:59.999Z';
  const afterNovember = new Date('2026-11-30T17:00:00.000Z');
  await ProductionTask.collection.insertMany([
    task(orderId, listingId, { createdAt: new Date(dateFrom) }),
    task(String(orderId), secondListingId, { createdAt: new Date(dateTo) }),
    task(id(), listingId, { createdAt: beforeNovember }), task(id(), listingId, { createdAt: afterNovember }),
    task(id(), listingId, { orderSnapshot: { status: 'CANCELLED' } }),
    task(id(), secondListingId, { status: 'CANCELLED' }),
  ]);
  const listings = [listingId, secondListingId].map((listing) => ({ listingId: listing, shopId }));

  expect(await production.summarizeScaleFilesByListings([{ asin: 'URGENT', listings }], { includeOrderCount: true }))
    .toEqual([{ asin: 'URGENT', productionTaskCount: 4, totalFileCount: 4, scaledFileCount: 0, orderCount: 3, orderItemCount: 4, pendingOrderItemCount: 4 }]);
  const period = await production.summarizeScaleFilesByListings([{ asin: 'URGENT', listings }],
    { includeOrderCount: true, dateFrom, dateTo });
  expect(period).toEqual([
    { asin: 'URGENT', productionTaskCount: 2, totalFileCount: 2, scaledFileCount: 0, orderCount: 1, orderItemCount: 2, pendingOrderItemCount: 2 },
  ]);
});

test('counts two order items for four required slots even if a production task is repeated', async () => {
  const shopId = id(); const listingId = id(); const orderId = id();
  const firstItem = id(); const secondItem = id();
  const output = () => ({ sourceType: 'CUSTOMER_IMAGE', required: true, outputAssetId: id() });
  const task = (orderItemId, fileChecks) => ({ orderId, orderItemId, shopId, fileChecks,
    status: 'NEED_SCALE', scaleStatus: 'NEED_SCALE', listingSnapshot: { id: String(listingId) } });
  await ProductionTask.collection.insertMany([
    task(firstItem, [output(), output()]), task(secondItem, [output(), { ...output(), qcStatus: 'REJECTED' }]),
  ]);
  const groups = [{ asin: 'ITEMS', listings: [{ listingId, shopId }] }];
  const summarize = () => production.summarizeScaleFilesByListings(groups, { includeOrderCount: true });
  const counts = { asin: 'ITEMS', orderCount: 1, orderItemCount: 2, pendingOrderItemCount: 1 };
  expect(await summarize()).toMatchObject([{ ...counts, totalFileCount: 4 }]);
  await ProductionTask.collection.insertOne(task(String(secondItem), [output(), output()]));
  expect(await summarize()).toMatchObject([{ ...counts, totalFileCount: 6 }]);
});

test('lists and counts only matching tasks with an ASIN when required', async () => {
  const shopId = id();
  const task = (listingSnapshot) => ({ shopId, taskType: 'PSD_TEMPLATE', status: 'REQUESTED',
    listingSnapshot: { salesChannelCode: 'AMAZON', ...listingSnapshot } });
  await DesignTask.collection.insertMany([
    task({ asin: 'B001' }), task({ asin: 'B002' }), task({ asin: null }), task({ asin: '' }),
    task({ asin: '   ' }), task({}),
  ]);
  const query = { shopId: String(shopId), salesChannelCode: 'AMAZON', requireAsin: true };

  expect(await design.list({ ...query, page: 2, limit: 1, sortBy: 'urgency' }))
    .toMatchObject({ total: 2, items: [{ listingSnapshot: { asin: 'B002' } }] });
  expect(await design.getWorkload(query)).toMatchObject({ totals: { byStatus: { REQUESTED: 2 } } });
  expect(await design.list({ ...query, asin: 'B001' })).toMatchObject({ total: 1 });
});

test('groups all matching design tasks before pagination and counts actual output slots within listing/shop/seller scope', async () => {
  const listingId = id(); const shopId = id(); const otherShop = id(); const sourceListing = id();
  const task = (asin, extra = {}) => ({ listingId, shopId, taskType: 'PSD_TEMPLATE', status: 'OPEN',
    listingSnapshot: { asin, salesChannelCode: 'AMAZON' }, ...extra });
  await DesignTask.collection.insertMany([
    task('B002'), task('B001'), task('B001', { listingId: sourceListing, targetListingId: listingId }),
    task('B000', { taskType: 'MOCKUP' }), task(null),
    task('B000', { listingSnapshot: { asin: 'B000', salesChannelCode: 'ETSY' } }),
    task('B001', { shopId: otherShop }), task('B001', { status: 'CANCELLED' }),
  ]);
  const result = await design.listAsinGroups({ shopIds: [String(shopId)], status: 'OPEN', limit: 1 });
  expect(result).toMatchObject({ total: 2, page: 1, limit: 1, items: [{ _id: 'B001', taskCount: 2 }] });
  expect(result.items[0].listings).toHaveLength(1);
  const check = (extra = {}) => ({ sourceType: 'CUSTOMER_IMAGE', required: true, ...extra });
  const row = (extra = {}) => ({ shopId, listingSnapshot: { id: String(listingId) },
    orderItemSnapshot: { sku: 'J2502-ABC' }, status: 'NEED_SCALE', fulfillQty: 20,
    fileChecks: [check({ slotKey: 'front', outputAssetId: id() }), check({ slotKey: 'back' })], ...extra });
  await ProductionTask.collection.insertMany([
    row(), row({ listingSnapshot: { _id: listingId }, fileChecks: [
      check({ required: false, outputAssetId: id(), scaleStatus: 'SCALED' }),
      check({ outputAssetId: id(), qcStatus: 'REJECTED' }),
      check({ outputAssetId: id(), blockers: ['QC_REJECTED'] }),
      check({ scaleStatus: 'NOT_REQUIRED' }),
      check({ required: false, scaleStatus: 'NOT_REQUIRED' }),
      { sourceType: 'PSD_TEMPLATE', required: true, inputAssetId: id() },
    ] }), row({ fileChecks: [] }), row({ shopId: otherShop }),
    row({ status: 'CANCELLED' }), row({ orderSnapshot: { status: 'CANCELLED' } }),
    row({ orderItemSnapshot: { sku: 'OTHER-ABC' } }), row({ orderItemSnapshot: { sku: 'J25020-ABC' } }),
  ]);
  const groups = result.items.map((group) => ({ asin: group._id, listings: group.listings }));
  expect(await production.summarizeScaleFilesByListings(groups, { sellerCode: 'J2502' })).toEqual([
    { asin: 'B001', productionTaskCount: 3, totalFileCount: 6, scaledFileCount: 2 },
  ]);
  expect(await production.summarizeScaleFilesByListings(groups, { sellerCode: '' })).toEqual([]);
  expect(await design.listAsinGroups({ shopIds: [] })).toMatchObject({ items: [], total: 0 });
  expect(await design.listAsinGroups({ shopId: String(shopId), status: 'OPEN', page: 2, limit: 1 }))
    .toMatchObject({ items: [{ _id: 'B002', taskCount: 1 }], total: 2 });
  expect(await design.listAsinGroups({ shopId: String(shopId), status: 'OPEN', sortOrder: 'desc', limit: 1 }))
    .toMatchObject({ items: [{ _id: 'B002', taskCount: 1 }], total: 2 });
  const allGroups = await design.listAsinGroups({ shopId: String(shopId), status: 'OPEN', limit: 1 }, { paginate: false });
  expect(allGroups.items.map((group) => group._id)).toEqual(['B001', 'B002']);
  const visibleGroups = await design.listAsinGroups({ shopId: String(shopId), status: 'OPEN', asins: ['B001'], page: 2, limit: 1 }, { paginate: false });
  expect(visibleGroups.items.map((group) => group._id)).toEqual(['B001']);
  expect(visibleGroups.items[0].taskCount).toBe(2);
  const unpagedTasks = await design.list({ shopId: String(shopId), status: 'OPEN', taskType: 'PSD_TEMPLATE',
    salesChannelCode: 'AMAZON', sortBy: 'totalFileCount', page: 2, limit: 1 }, { paginate: false });
  expect(unpagedTasks.items).toHaveLength(unpagedTasks.total);
  expect(unpagedTasks.items.length).toBeGreaterThan(1);
  expect(unpagedTasks).toMatchObject({ page: 2, limit: 1 });
  expect(await design.listAsinGroups({ asins: ['B001'], asin: 'B002' }, { paginate: false }))
    .toMatchObject({ items: [], total: 0 });
});


test('Etsy grouping uses its own external id and preserves shop, seller and status filters', async () => {
  const shopId = id(); const otherShop = id(); const listingId = id(); const amazonListing = id();
  const task = (extra = {}) => ({ listingId, shopId, taskType: 'PSD_TEMPLATE', status: 'OPEN',
    listingSnapshot: { etsyListingId: '123', salesChannelCode: 'ETSY' }, ...extra });
  await DesignTask.collection.insertMany([
    task(), task(), task({ shopId: otherShop }), task({ status: 'CANCELLED' }),
    task({ listingId: amazonListing, listingSnapshot: { asin: '123', salesChannelCode: 'AMAZON' } }),
  ]);
  const query = { shopIds: [String(shopId)], sellerListingIds: [String(listingId)], status: 'OPEN' };
  const options = { paginate: false, salesChannelCode: 'ETSY', externalIds: ['123'] };
  const groups = await design.listListingGroups(query, options);
  expect(groups).toMatchObject({ total: 1, items: [{ _id: '123', taskCount: 2 }] });
  expect(groups.items[0].listings).toEqual([{ listingId, shopId }]);
  expect(await design.listListingGroups({ ...query, etsyListingId: 'different' }, options)).toMatchObject({ total: 0 });
  await ProductionTask.collection.insertMany([
    { shopId, listingSnapshot: { id: String(listingId) }, status: 'NEED_SCALE', orderItemSnapshot: { sku: 'J2502-X' },
      fileChecks: [{ sourceType: 'CUSTOMER_IMAGE', required: true, outputAssetId: id() },
        { sourceType: 'CUSTOMER_IMAGE', required: true }] },
    { shopId, listingSnapshot: { id: String(amazonListing) }, status: 'NEED_SCALE', orderItemSnapshot: { sku: 'J2502-X' },
      fileChecks: [{ sourceType: 'CUSTOMER_IMAGE', required: true }] },
  ]);
  expect(await production.summarizeScaleFilesByListings(groups.items.map((group) => ({ asin: group._id, listings: group.listings })),
    { sellerCode: 'J2502' })).toEqual([{ asin: '123', productionTaskCount: 1, totalFileCount: 2, scaledFileCount: 1 }]);
});


test('counts one pending minimum for NEED_SCALE tasks without output checks, without changing explicit slots', async () => {
  const listingId = id(); const shopId = id();
  const row = (extra = {}) => ({ shopId, listingSnapshot: { id: String(listingId) },
    status: 'NEED_SCALE', scaleStatus: 'NEED_SCALE', templateSnapshot: null, fulfillQty: 20,
    fileChecks: [{ sourceType: 'PSD_TEMPLATE', required: true, inputAssetId: id() }], ...extra });
  const summarize = () => production.summarizeScaleFilesByListings([
    { asin: 'MISSING-SLOTS', listings: [{ listingId, shopId }] },
  ]);
  await ProductionTask.collection.insertMany([
    row(), row({ status: 'CANCELLED' }), row({ orderSnapshot: { status: 'CANCELLED' } }),
    row({ scaleStatus: 'NOT_REQUIRED' }), row({ scaleStatus: 'SCALED' }),
  ]);
  expect(await summarize()).toEqual([{ asin: 'MISSING-SLOTS', productionTaskCount: 3, totalFileCount: 1, scaledFileCount: 0 }]);
  await ProductionTask.collection.insertOne(row({ fileChecks: [
    { sourceType: 'CUSTOMER_IMAGE', slotKey: 'front', required: true, outputAssetId: id() },
    { sourceType: 'CUSTOMER_IMAGE', slotKey: 'back', required: true },
  ] }));
  expect(await summarize()).toEqual([{ asin: 'MISSING-SLOTS', productionTaskCount: 4, totalFileCount: 3, scaledFileCount: 1 }]);
});

test.each(['urgency', 'createdAt'])('workbench %s projects the visible assets without reviving removed submissions', async (sortBy) => {
  const shopId = id();
  const assetId = id();
  const visible = { version: 2, status: 'APPROVED', assetIds: [assetId], approvedAssetId: assetId, note: 'visible' };
  const removed = { version: 3, status: 'REMOVED', assetIds: [id()] };
  const base = { shopId, updatedAt: new Date(), taskType: 'PSD_TEMPLATE', status: 'APPROVED', brief: 'detail only',
    referenceAssetIds: [assetId, id()], submittedAssetIds: [assetId], note: 'legacy' };
  await DesignTask.collection.insertMany([
    { ...base, createdAt: new Date(1), submissions: [visible, removed, { ...visible, version: 1 }] },
    { ...base, createdAt: new Date(2), submissions: [removed] },
    { ...base, createdAt: new Date(3) },
  ]);
  const query = { view: 'workbench', shopId: String(shopId), sortBy, sortOrder: 'asc', limit: 100 };
  const { items, total } = await design.list(query);
  expect(total).toBe(3);
  expect(items[0].submissions).toEqual([visible]);
  expect(items[0].referenceAssetIds).toEqual([assetId]);
  expect(items[0]).not.toHaveProperty('brief');
  expect(items[1].submissions).toEqual([]);
  expect(items[1]).not.toHaveProperty('submittedAssetIds');
  expect(items[2]).toMatchObject({ note: 'legacy', submittedAssetIds: [assetId] });
});
