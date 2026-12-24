const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Writable } = require('stream');
jest.mock('cloudinary', () => ({ v2: { config: jest.fn(), uploader: { upload_stream: jest.fn() } } }));
const cloudinary = require('cloudinary').v2;
const integration = require('../../src/modules/integration/public');
const catalog = require('../../src/modules/catalog/public');
const Listing = require('../../src/modules/catalog/models/listing.model');
const OrderItem = require('../../src/modules/order/models/orderItem.model');
const OrderWorkbenchProjection = require('../../src/modules/order/models/orderWorkbenchProjection.model');
const Agent = require('../../src/modules/integration/extensionCommand/models/extensionAgent.model');
const Command = require('../../src/modules/integration/extensionCommand/models/extensionCommand.model');
const extension = integration.extensionCommand;
const sync = integration.listingImageSync;
const oid = () => new mongoose.Types.ObjectId();
const admin = { permissions: ['CATALOG:READ', 'CATALOG:WRITE'] };
const image = { buffer: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), mimetype: 'image/png' };
const sourceUrl = 'https://m.media-amazon.com/images/I/test.png';
let mongo, shopId, tokenId, agent, extAuth;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: '7.0.24' }, instance: { dbName: 'listing_image_sync_test' } });
  await mongoose.connect(mongo.getUri());
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
  shopId = oid(); tokenId = oid();
  extAuth = { tokenType: 'EXTENSION', extensionTokenId: String(tokenId), scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['ORDERS:WRITE'] }] };
  agent = await Agent.create({ shopId, extensionTokenId: tokenId, clientId: 'test', label: 'Test', lastSeenAt: new Date(), listingImageSync: true });
  process.env.CLOUDINARY_CLOUD_NAME = 'test'; process.env.CLOUDINARY_API_KEY = 'test'; process.env.CLOUDINARY_API_SECRET = 'test';
  cloudinary.uploader.upload_stream.mockReset().mockImplementation((options, callback) => new Writable({
    write(chunk, encoding, done) { done(); },
    final(done) { callback(null, { public_id: options.public_id, secure_url: `https://res.cloudinary.com/test/${options.public_id}`, resource_type: 'image' }); done(); },
  }));
});
async function listing(patch = {}, quantitySold = 1) {
  const row = await Listing.create({ shopId, sku: 'SKU', salesChannelCode: 'AMAZON', marketplaceCode: 'US', asin: `B${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, title: 'Test', createdAt: new Date('2026-01-01'), ...patch });
  if (quantitySold !== null) await OrderItem.collection.insertOne({ listingId: row._id, shopId: row.shopId, orderId: oid(), quantity: quantitySold, createdAt: new Date('2025-01-01') });
  return row;
}
async function request() { return sync.createJob({ shopId: String(shopId), agentId: String(agent._id) }, admin); }
async function claim() {
  const result = await extension.claimNext({ clientId: 'test' }, extAuth);
  const lease = { clientId: 'test', leaseToken: result.leaseToken };
  await extension.startCommand(result.command._id, lease, extAuth);
  const batch = await sync.getCommandItems(result.command._id, lease, extAuth);
  return { commandId: result.command._id, lease, batch };
}
async function acknowledge(batch, item, fields = {}, file = image) {
  return sync.recordResult(batch.commandId, item.id, { ...batch.lease, asin: item.asin, sourceUrl, ...fields }, file, extAuth);
}

test.each(['IMPORTED', 'AMAZON_SYNC'])('sets %s fields atomically on a legacy null imageSync', async (source) => {
  const row = await listing();
  await Listing.collection.updateOne({ _id: row._id }, { $set: { imageSync: null } });
  const legacy = await Listing.findById(row._id).lean();
  const patch = { productImageUrl: sourceUrl, 'imageSync.source': source };
  if (source === 'AMAZON_SYNC') patch['imageSync.hash'] = 'hash';
  const updated = await catalog.applySyncedListingImage(legacy, patch);
  expect(updated).toMatchObject({ productImageUrl: sourceUrl, imageSync: { source } });
  if (source === 'AMAZON_SYNC') expect(updated.imageSync.hash).toBe('hash');
});

test('a legacy image write cannot replace concurrent manual metadata', async () => {
  const row = await listing();
  const legacy = await Listing.findById(row._id).lean();
  await Listing.collection.updateOne({ _id: row._id }, { $set: { imageSync: { source: 'MANUAL' } } });
  expect(await catalog.applySyncedListingImage(legacy, { productImageUrl: sourceUrl, 'imageSync.source': 'IMPORTED' })).toBeNull();
  expect((await Listing.findById(row._id).lean()).imageSync.source).toBe('MANUAL');
});

test.each([true, false])('image candidates exclude zero and absent sales, retaining all-time positive sales (manual=%s)', async (manual) => {
  const sold = await listing({}, 2);
  await listing({}, 0);
  await listing({}, null);
  expect((await catalog.findImageSyncCandidates({ shopId, manual })).map(row => String(row._id))).toEqual([String(sold._id)]);
});

test('manual ASIN request cannot dispatch a zero-sold listing', async () => {
  const zero = await listing({}, 0);
  await expect(sync.createJob({ shopId: String(shopId), agentId: String(agent._id), asins: [zero.asin] }, admin)).rejects.toThrow('NO_ELIGIBLE_LISTINGS');
  expect(await Command.countDocuments()).toBe(0);
});

test('older unsold listings cannot hide a sold listing beyond the discovery page', async () => {
  await Listing.collection.insertMany(Array.from({ length: 10001 }, (_, index) => ({
    shopId, sku: 'UNSOLD', asin: `B${String(index).padStart(9, '0')}`,
    salesChannelCode: 'AMAZON', marketplaceCode: 'US', createdAt: new Date('2020-01-01'),
  })));
  const sold = await listing({ asin: 'B999999999' });
  expect((await catalog.findImageSyncCandidates({ shopId, manual: true })).map(row => String(row._id))).toEqual([String(sold._id)]);
});

test('sales lookup failure aborts discovery instead of treating every listing as zero-sold', async () => {
  await listing();
  const sales = jest.spyOn(require('../../src/modules/order/public'), 'summarizeSalesByAsins').mockRejectedValue(new Error('Sales unavailable'));
  try {
    await expect(request()).rejects.toThrow('Sales unavailable');
    expect(await Command.countDocuments()).toBe(0);
  } finally { sales.mockRestore(); }
});

test('manual ASIN allowlist cannot include other listings from the same shop', async () => {
  const asins = ['B0HDSWTSPD', 'B0HFM6K1GX', 'B0HJ2F5RQQ'];
  for (const asin of [...asins, 'B000000001']) await listing({ asin });
  const job = await sync.createJob({ shopId: String(shopId), agentId: String(agent._id), asins }, admin);
  expect(job.total).toBe(3);
  expect((await claim()).batch.items.map(item => item.asin).sort()).toEqual([...asins].sort());
});

test('imported ASINs create one 100-item job and dispatch its first batch of 25', async () => {
  const asins = Array.from({ length: 100 }, (_, index) => `B${String(index).padStart(9, '0')}`);
  for (const asin of asins) await listing({ asin, createdAt: new Date() });

  const job = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins });

  expect(job).toMatchObject({ total: 100 });
  expect((await claim()).batch.items).toHaveLength(25);
  expect(await Command.countDocuments({ type: 'SYNC_LISTING_IMAGES' })).toBe(1);
});

test('a later import appends new ASINs to the active shop job instead of dropping them', async () => {
  const first = await listing({ asin: 'B000000001', createdAt: new Date() });
  const second = await listing({ asin: 'B000000002', createdAt: new Date() });

  const active = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [first.asin] });
  const merged = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [second.asin] });

  expect(merged).toMatchObject({ id: active.id, total: 2 });
  expect(await Command.countDocuments({ type: 'SYNC_LISTING_IMAGES' })).toBe(1);
});

test('persists imported ASINs while the extension is offline and dispatches when it reconnects', async () => {
  await Agent.updateOne({ _id: agent._id }, { lastSeenAt: new Date(Date.now() - 120000) });
  const row = await listing({ asin: 'B000000001' });

  const job = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] });

  expect(job).toMatchObject({ status: 'QUEUED', agentId: null, total: 1 });
  expect(await Command.countDocuments()).toBe(0);

  await Agent.updateOne({ _id: agent._id }, { lastSeenAt: new Date() });
  await sync.dispatch();
  expect((await claim()).batch.items.map((item) => item.asin)).toEqual([row.asin]);
});

test('lists a queued import job for an authorized manager before any extension has registered', async () => {
  await Agent.deleteOne({ _id: agent._id });
  const row = await listing({ asin: 'B000000001' });
  const job = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] });

  expect((await sync.listJobs({}, admin)).items).toEqual([job]);
  expect((await sync.listJobs({ shopId: String(shopId) }, { permissions: [] })).items).toEqual([]);
});

test.each([
  { type: 'IMPORT_NEW_ORDERS', status: 'QUEUED' },
  { type: 'UPLOAD_TRACKING', status: 'WAITING_AMAZON' },
])('dispatches automatic image sync to an idle extension when the freshest is busy with $status $type', async (busyCommand) => {
  const row = await listing({ asin: 'B000000001' });
  const idle = await Agent.create({
    shopId, extensionTokenId: tokenId, clientId: 'idle', label: 'Idle',
    listingImageSync: true, lastSeenAt: new Date(Date.now() - 1000),
  });
  await Command.create({
    shopId, agentId: agent._id, activeOrderKey: String(agent._id), ...busyCommand,
  });

  const job = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] });

  expect(job).toMatchObject({ status: 'RUNNING', agentId: String(idle._id) });
  expect(await Command.countDocuments({ imageSyncJobId: job.id, agentId: idle._id })).toBe(1);
});

test('moves an unclaimed automatic batch to another same-shop extension if its agent goes offline', async () => {
  const row = await listing({ asin: 'B000000001' });
  const job = await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] });
  const original = await Command.findOne({ imageSyncJobId: job.id }).lean();
  expect(original.status).toBe('QUEUED');
  await Agent.updateOne({ _id: agent._id }, { lastSeenAt: new Date(Date.now() - 120000) });
  const replacement = await Agent.create({
    shopId, extensionTokenId: tokenId, clientId: 'replacement', label: 'Replacement',
    listingImageSync: true, lastSeenAt: new Date(),
  });

  await sync.dispatch();

  expect(await Command.findById(original._id).lean()).toMatchObject({ status: 'FAILED' });
  const command = await Command.findOne({ imageSyncJobId: job.id, status: 'QUEUED' }).lean();
  expect(command.agentId).toEqual(replacement._id);
  expect(command.imageSyncItemIds).toEqual(original.imageSyncItemIds);

  const claimed = await extension.claimNext({ clientId: 'replacement' }, extAuth);
  await extension.startCommand(command._id, { clientId: 'replacement', leaseToken: claimed.leaseToken }, extAuth);
  await Agent.updateOne({ _id: replacement._id }, { lastSeenAt: new Date(Date.now() - 120000) });
  await Agent.updateOne({ _id: agent._id }, { lastSeenAt: new Date() });
  await sync.dispatch();

  expect(await Command.findById(command._id).lean()).toMatchObject({ status: 'RUNNING' });
  expect(await Command.countDocuments({ imageSyncJobId: job.id })).toBe(2);
});

test('concurrent imports append one item for the same ASIN', async () => {
  const first = await listing({ asin: 'B000000001' });
  const next = await listing({ asin: 'B000000002' });
  const enqueue = (asin) => sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [asin] });
  const job = await enqueue(first.asin);

  await Promise.all([enqueue(next.asin), enqueue(next.asin), enqueue(next.asin)]);

  const saved = await mongoose.model('ListingImageSyncJob').findById(job.id).lean();
  expect(saved.items.map((item) => item.asin)).toEqual([first.asin, next.asin]);
});

test('reimporting an ASIN with a successful Amazon image does not create another sync job', async () => {
  const row = await listing({ asin: 'B000000001', createdAt: new Date() });
  await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] });
  const batch = await claim();
  await acknowledge(batch, batch.batch.items[0]);
  await extension.completeCommand(batch.commandId, { ...batch.lease, success: true }, extAuth);
  await sync.dispatch();

  expect(await sync.enqueueImportedOrderImages({ shopId: String(shopId), asins: [row.asin] })).toBeNull();
  expect(await Command.countDocuments({ type: 'SYNC_LISTING_IMAGES' })).toBe(1);
});

test.each([false, true])('manual jobs exclude synced ASINs with explicit selection=%s', async (selected) => {
  const synced = await listing({ asin: 'B000000001', productImageUrl: 'https://res.cloudinary.com/test/synced.jpg', imageSync: { source: 'AMAZON_SYNC', resultStatus: 'SUCCEEDED' } });
  const unchanged = await listing({ asin: 'B000000002', productImageUrl: 'https://res.cloudinary.com/test/unchanged.jpg', imageSync: { source: 'AMAZON_SYNC', resultStatus: 'UNCHANGED' } });
  const pending = await listing({ asin: 'B000000003', imageSync: { source: 'IMPORTED' } });
  const failed = await listing({ asin: 'B000000004', imageSync: { source: 'IMPORTED' } });
  await mongoose.model('ListingImageSyncJob').create({ shopId, agentId: agent._id, status: 'COMPLETED_WITH_ERRORS',
    items: [{ listingId: failed._id, asin: failed.asin, status: 'FAILED', errorCode: 'IMAGE_NOT_FOUND' }],
  });
  const job = await sync.createJob({ shopId: String(shopId), agentId: String(agent._id),
    ...(selected ? { asins: [synced.asin, unchanged.asin, pending.asin, failed.asin] } : {}),
  }, admin);
  expect(job.total).toBe(2);
  const batch = await claim();
  expect(batch.batch.items.map(item => item.asin).sort()).toEqual([pending.asin, failed.asin]);
});

test('resyncs an unchanged listing from an old Cloudinary cloud', async () => {
  const hash = require('crypto').createHash('sha256').update(image.buffer).digest('hex');
  const row = await listing({ productImageUrl: 'https://res.cloudinary.com/old-cloud/image/upload/old.png', imageSync: { source: 'AMAZON_SYNC', hash } });
  await sync.createJob({ shopId: String(shopId), agentId: String(agent._id), asins: [row.asin] }, admin);
  const batch = await claim();
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
  const updated = await Listing.findById(row._id).lean();
  expect(updated.productImageUrl).toMatch(/^https:\/\/res\.cloudinary\.com\/test\//);
  expect(cloudinary.uploader.upload_stream).toHaveBeenCalledTimes(1);
});

test('manual request with only synced listings creates no job or command', async () => {
  await listing({ imageSync: { source: 'AMAZON_SYNC' }, productImageUrl: sourceUrl });
  await expect(request()).rejects.toThrow('NO_ELIGIBLE_LISTINGS');
  expect(await mongoose.model('ListingImageSyncJob').countDocuments()).toBe(0);
  expect(await Command.countDocuments()).toBe(0);
});

test('legacy Amazon seller-import images can refresh, but explicit manual and unrelated URLs stay protected', async () => {
  const legacyUrl = 'https://m.media-amazon.com/images/S/gestalt-seller-images-prod-us-east-1/market/seller/image.png';
  const row = await listing({ asin: 'B0HDSWTSPD', productImageUrl: legacyUrl });
  await listing({ productImageUrl: legacyUrl, imageSync: { source: 'MANUAL' } });
  await listing({ productImageUrl: legacyUrl.replace('m.media-amazon.com', 'm.media-amazon.com.evil.test') });
  await listing({ productImageUrl: 'https://m.media-amazon.com/images/S/unrecognized/image.png' });
  expect((await catalog.findImageSyncCandidates({ shopId, manual: true })).map(value => String(value._id))).toEqual([String(row._id)]);
  expect(catalog.isAmazonImageUrl(legacyUrl)).toBe(true);
  await request();
  const batch = await claim();
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
  expect((await Listing.findById(row._id).lean()).productImageUrl).toMatch(/^https:\/\/res.cloudinary.com/);
});

test.each([[[]], [['invalid']], [['B0HDSWTSPD', 'B0HDSWTSPD']]])('rejects invalid ASIN selection rather than running the whole shop: %j', (asins) => {
  const schema = require('../../src/modules/integration/listingImageSync/validators/listingImageSync.validator').create;
  expect(schema.validate({ shopId: String(shopId), agentId: String(agent._id), asins }, { stripUnknown: true }).error).toBeDefined();
});

test('candidate lookup no longer delays a valid listing for seven days', async () => {
  const now = new Date('2026-09-17T00:00:00Z');
  const boundary = await listing({ createdAt: new Date('2026-09-10T00:00:00Z') });
  const newListing = await listing({ createdAt: new Date('2026-09-10T00:00:00.001Z') });
  const recentlyChecked = await listing({ imageSync: { lastCheckedAt: new Date('2026-09-10T00:00:00.001Z') } });
  await listing({ productImageUrl: sourceUrl, imageSync: { source: 'MANUAL' } });
  await listing({ productImageUrl: 'https://example.com/legacy.jpg' });
  const imported = await listing({ productImageUrl: sourceUrl, imageSync: { lastCheckedAt: new Date('2026-09-10T00:00:00Z') } });
  expect((await catalog.findImageSyncCandidates({ shopId, now })).map((x) => String(x._id)).sort()).toEqual([boundary, newListing, recentlyChecked, imported].map((x) => String(x._id)).sort());
});
test('request now bypasses time gates; batches at most 25, concurrency creates one active shop job', async () => {
  for (let index = 0; index < 27; index++) await listing({ createdAt: new Date() });
  const results = await Promise.allSettled([request(), request()]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const batch = await claim();
  expect(batch.batch.items).toHaveLength(25);
  expect(await Command.countDocuments({ type: 'SYNC_LISTING_IMAGES' })).toBe(1);
});
test.each([
  'https://m.media-amazon.com/images/W/BW_MEDIAX_AVIF_MEASUREMENT_1306696-T2/images/I/61GdTTezDrL._AC_SX679_.jpg',
  'https://m.media-amazon.com/future-layout/main-image',
])('accepts trusted CDN upload without interpreting its path: %s', async (sourceUrl) => {
  const row = await listing(); await request(); const batch = await claim();
  expect(await acknowledge(batch, batch.batch.items[0], { sourceUrl })).toEqual({ status: 'SUCCEEDED' });
  const saved = await Listing.findById(row._id).lean();
  expect(saved.productImageUrl).toMatch(/^https:\/\/res.cloudinary.com/);
  expect(saved.imageSync.sourceUrl).toBe(sourceUrl);
});

test.each(['http://m.media-amazon.com/a', 'https://u:p@m.media-amazon.com/a', 'https://m.media-amazon.com:8443/a', 'https://m.media-amazon.com.evil.test/a', 'https://evil.test/m.media-amazon.com/a'])('rejects untrusted CDN authority: %s', (value) => {
  expect(catalog.isAmazonImageUrl(value)).toBe(false);
});

test('valid result stores Cloudinary URL, duplicate acknowledgement is idempotent and unchanged bytes skip upload', async () => {
  const row = await listing(); await request(); const batch = await claim();
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
  const saved = await Listing.findById(row._id).lean();
  expect(saved.productImageUrl).toMatch(/^https:\/\/res.cloudinary.com/);
  expect(saved.imageSync).toMatchObject({ source: 'AMAZON_SYNC', hash: expect.any(String), mediaAssetId: expect.anything(), sourceUrl, lastCheckedAt: expect.any(Date) });
  await extension.completeCommand(batch.commandId, { ...batch.lease, success: true }, extAuth);
  // Jobs queued before this filter change can still return an unchanged image.
  const queued = await require('../../src/modules/integration/listingImageSync/repositories/listingImageSync.repository')
    .createJob({ shopId, agentId: agent._id, candidates: [saved] });
  await sync.dispatchJob(queued._id);
  const next = await claim();
  expect(await acknowledge(next, next.batch.items[0])).toEqual({ status: 'UNCHANGED' });
  expect(cloudinary.uploader.upload_stream).toHaveBeenCalledTimes(1);
});

test('syncing a listing image refreshes matching Order workbench projection snapshots', async () => {
  const row = await listing();
  const orderId = oid();
  const orderItemId = oid();
  await OrderWorkbenchProjection.create({
    orderId,
    shopId,
    externalOrderId: '111-4881801-4522610',
    order: { _id: orderId, externalOrderId: '111-4881801-4522610' },
    items: [{
      orderItemId,
      item: { _id: orderItemId, listingId: row._id },
      listing: { id: row._id, productImageUrl: 'https://m.media-amazon.com/images/S/legacy.png' },
    }],
  });

  await request();
  const batch = await claim();
  await acknowledge(batch, batch.batch.items[0]);

  const projection = await OrderWorkbenchProjection.findOne({ orderId }).lean();
  expect(projection.items[0].listing).toMatchObject({
    productImageUrl: expect.stringMatching(/^https:\/\/res\.cloudinary\.com/),
  });
});

test('manual edit during upload wins CAS and is not overwritten', async () => {
  const row = await listing(); await request(); const batch = await claim();
  cloudinary.uploader.upload_stream.mockImplementation((options, callback) => new Writable({ write(chunk, encoding, done) { done(); }, final(done) {
    Listing.updateOne({ _id: row._id }, { $set: { productImageUrl: 'https://example.com/manual.png', 'imageSync.source': 'MANUAL' } }).then(() => {
      callback(null, { public_id: options.public_id, secure_url: 'https://res.cloudinary.com/test/image', resource_type: 'image' }); done();
    }).catch(done);
  } }));
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SKIPPED' });
  expect((await Listing.findById(row._id).lean()).productImageUrl).toBe('https://example.com/manual.png');
});
test.each([
  [{ buffer: Buffer.from('<svg></svg>'), mimetype: 'image/png' }, sourceUrl],
  [{ buffer: Buffer.alloc(10 * 1024 * 1024 + 1), mimetype: 'image/png' }, sourceUrl],
  [image, 'https://m.media-amazon.com.evil.test/a.png'],
])('records untrusted images as failed before upload without redispatching them', async (file, url) => {
  await listing(); await request(); const batch = await claim();
  await expect(acknowledge(batch, batch.batch.items[0], { sourceUrl: url }, file)).resolves.toEqual({ status: 'FAILED' });
  expect(cloudinary.uploader.upload_stream).not.toHaveBeenCalled();
  expect((await sync.getCommandItems(batch.commandId, batch.lease, extAuth)).items).toHaveLength(0);
});
test('requires scoped user and exact extension ownership, ASIN, command item and unexpired running lease', async () => {
  await listing();
  await expect(sync.createJob({ shopId, agentId: agent._id }, { permissions: ['ORDERS:WRITE'] })).rejects.toMatchObject({ statusCode: 403 });
  await request(); const batch = await claim(); const item = batch.batch.items[0];
  await expect(acknowledge(batch, item, { asin: 'B000000BAD' })).rejects.toMatchObject({ statusCode: 409 });
  await expect(sync.getCommandItems(batch.commandId, batch.lease, { ...extAuth, extensionTokenId: String(oid()) })).rejects.toMatchObject({ statusCode: 403 });
  await expect(sync.recordResult(batch.commandId, String(oid()), { ...batch.lease, asin: item.asin, sourceUrl }, image, extAuth)).rejects.toMatchObject({ statusCode: 409 });
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  await expect(acknowledge(batch, item)).rejects.toMatchObject({ statusCode: 409 });
});
test('offline agent expires its command and queues remaining work until reconnect', async () => {
  await listing(); await listing(); const job = await request(); const batch = await claim();
  await acknowledge(batch, batch.batch.items[0]);
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  await Agent.updateOne({ _id: agent._id }, { $set: { lastSeenAt: new Date(0) } });
  await sync.dispatch();
  expect((await Command.findById(batch.commandId).lean()).status).toBe('FAILED');
  expect(await Command.countDocuments()).toBe(1);
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).items[0]).toMatchObject({ status: 'QUEUED', updated: 1 });
  await Agent.updateOne({ _id: agent._id }, { $set: { lastSeenAt: new Date() } });
  await sync.dispatch();
  expect((await claim()).batch.items.map(item => item.id)).toEqual([batch.batch.items[1].id]);
});

test('lease loss resumes only unacknowledged items and explicit retry resets only failed items', async () => {
  await listing(); await listing(); await listing(); const job = await request(); const batch = await claim();
  await acknowledge(batch, batch.batch.items[0]);
  await acknowledge(batch, batch.batch.items[1], { errorCode: 'MISSING_IMAGE', errorMessage: 'Missing image' }, null);
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  await sync.dispatch(); const resumed = await claim();
  expect(resumed.batch.items.map((x) => x.id)).toEqual([batch.batch.items[2].id]);
  await acknowledge(resumed, resumed.batch.items[0]);
  await extension.completeCommand(resumed.commandId, { ...resumed.lease, success: true }, extAuth);
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).items[0]).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', processed: 3, updated: 2, failed: 1 });
  await sync.changeJob(job.id, 'retry', admin); const retried = await claim();
  expect(retried.batch.items.map((x) => x.id)).toEqual([batch.batch.items[1].id]);
});
test('pause hides pending items, accepts in-flight result, resume retains pending checkpoint', async () => {
  await listing(); await listing(); const job = await request(); const batch = await claim();
  await sync.changeJob(job.id, 'pause', admin);
  expect(await sync.getCommandItems(batch.commandId, batch.lease, extAuth)).toMatchObject({ status: 'PAUSED', items: [] });
  await acknowledge(batch, batch.batch.items[0]);
  await extension.completeCommand(batch.commandId, { ...batch.lease, success: true }, extAuth);
  await sync.changeJob(job.id, 'resume', admin); const resumed = await claim();
  expect(resumed.batch.items.map((x) => x.id)).toEqual([batch.batch.items[1].id]);
});
test('daily empty eligibility creates no jobs; unsupported agents are not dispatched', async () => {
  await sync.upsertSchedule(String(agent._id), { enabled: true }, admin);
  await sync.dispatch();
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).total).toBe(0);
  await listing(); await Agent.updateOne({ _id: agent._id }, { $set: { listingImageSync: false } });
  await expect(request()).rejects.toMatchObject({ statusCode: 409 });
  expect(await Command.countDocuments()).toBe(0);
});
test('concurrent acknowledgements produce one durable successful result', async () => {
  await listing(); await request(); const batch = await claim();
  const results = await Promise.allSettled([acknowledge(batch, batch.batch.items[0]), acknowledge(batch, batch.batch.items[0])]);
  expect(results.filter((result) => result.status === 'fulfilled').map((result) => result.value.status)).not.toContain('SKIPPED');
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).items[0]).toMatchObject({ updated: 1, skipped: 0 });
  expect(await mongoose.model('MediaAsset').countDocuments()).toBe(1);
  expect(cloudinary.uploader.upload_stream).toHaveBeenCalledTimes(1);
});
test('an acknowledged result clears its item lock in the checkpoint write', async () => {
  const repo = require('../../src/modules/integration/listingImageSync/repositories/listingImageSync.repository');
  await listing();
  const job = await request();
  const batch = await claim();
  const release = jest.spyOn(repo, 'releaseItem');
  try {
    await expect(acknowledge(batch, batch.batch.items[0])).resolves.toEqual({ status: 'SUCCEEDED' });
    const saved = await mongoose.model('ListingImageSyncJob').findById(job.id).lean();
    expect(saved.items[0]).toMatchObject({ status: 'SUCCEEDED', resultToken: null, resultUntil: null });
    expect(release).not.toHaveBeenCalled();
  } finally { release.mockRestore(); }
});
test.each([
  { port: require('../../src/modules/media/public'), operation: 'storeListingImage', source: null },
  { port: catalog, operation: 'syncListingDisplayImage', source: 'AMAZON_SYNC' },
])('revalidates the lease after $operation and releases an unacknowledged item', async ({ port, operation, source }) => {
  const row = await listing();
  const job = await request();
  const batch = await claim();
  const original = port[operation];
  const expire = jest.spyOn(port, operation).mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
    return result;
  });
  try {
    await expect(acknowledge(batch, batch.batch.items[0])).rejects.toMatchObject({ statusCode: 409 });
    const saved = await mongoose.model('ListingImageSyncJob').findById(job.id).lean();
    expect(saved.items[0]).toMatchObject({ status: 'PENDING', resultToken: null, resultUntil: null });
    expect((await Listing.findById(row._id).lean()).imageSync?.source ?? null).toBe(source);
  } finally { expire.mockRestore(); }
});
test('image-result recovery after checkpoint write failure preserves successful result without another upload', async () => {
  const repo = require('../../src/modules/integration/listingImageSync/repositories/listingImageSync.repository');
  await listing(); await request(); const batch = await claim();
  const fail = jest.spyOn(repo, 'acknowledge').mockRejectedValueOnce(new Error('checkpoint unavailable'));
  await expect(acknowledge(batch, batch.batch.items[0])).rejects.toThrow('checkpoint unavailable');
  fail.mockRestore();
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
  expect(cloudinary.uploader.upload_stream).toHaveBeenCalledTimes(1);
});
test('unsupported heartbeat cannot claim a previously queued image command', async () => {
  await listing(); await request();
  await extension.heartbeat({ clientId: 'test', label: 'Old client' }, extAuth);
  expect(await extension.claimNext({ clientId: 'test' }, extAuth)).toBeNull();
});
test('missing Cloudinary configuration pauses without storing a local asset or acknowledging item', async () => {
  await listing(); await request(); const batch = await claim();
  delete process.env.CLOUDINARY_API_SECRET;
  await expect(acknowledge(batch, batch.batch.items[0])).rejects.toMatchObject({ statusCode: 503 });
  expect(await mongoose.model('MediaAsset').countDocuments()).toBe(0);
  expect(await sync.getCommandItems(batch.commandId, batch.lease, extAuth)).toMatchObject({ status: 'PAUSED', items: [] });
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).items[0].processed).toBe(0);
});
test('concurrent dispatch and expired dispatch lock recovery never create competing batches', async () => {
  for (let index = 0; index < 26; index++) await listing();
  const job = await request(); const batch = await claim();
  await Promise.all([sync.dispatchJob(job.id), sync.dispatchJob(job.id)]);
  expect(await Command.countDocuments()).toBe(1);
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  await Promise.all([sync.dispatchJob(job.id), sync.dispatchJob(job.id)]);
  expect(await Command.countDocuments({ status: 'QUEUED' })).toBe(1);
  const resumed = await claim();
  expect(resumed.batch.items.map((x) => x.id)).toEqual(batch.batch.items.map((x) => x.id));
});
test('saved per-item errors are bounded so a large checkpoint remains below the BSON document limit', async () => {
  await listing(); const job = await request(); const batch = await claim();
  await acknowledge(batch, batch.batch.items[0], { errorCode: 'FAILED', errorMessage: '界'.repeat(1000) }, null);
  const saved = await mongoose.model('ListingImageSyncJob').findById(job.id).lean();
  expect(saved.items[0].errorMessage).toHaveLength(300);
});
test('catalog manual editing the same URL or clearing it opts out of future sync', async () => {
  const listingService = require('../../src/modules/catalog/services/listing.service');
  const row = await listing({ qcStatus: 'APPROVED', productImageUrl: sourceUrl, imageSync: { source: 'IMPORTED' } });
  await listingService.updateListing(String(row._id), { productImageUrl: sourceUrl }, admin);
  expect((await Listing.findById(row._id).lean()).imageSync.source).toBe('MANUAL');
  await listingService.updateListing(String(row._id), { productImageUrl: null }, admin);
  await catalog.findOrCreateListingForOrderItem({ shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', asin: row.asin, sku: row.sku, productImageUrl: sourceUrl });
  expect((await Listing.findById(row._id).lean()).productImageUrl).toBeNull();
  expect(await catalog.findImageSyncCandidates({ shopId, manual: true })).toHaveLength(0);
});
test('a legacy daily schedule cannot create a recurring image-sync job', async () => {
  await listing(); await sync.upsertSchedule(String(agent._id), { enabled: true }, admin);
  const now = new Date(); await sync.dispatch(now);
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).total).toBe(0);
});
test.each([{ http_code: 400 }, { code: 'ETIMEDOUT' }])('Cloudinary rejection or network failure is durable FAILED until explicit retry', async (failure) => {
  await listing(); await request(); const batch = await claim();
  cloudinary.uploader.upload_stream.mockImplementation((options, callback) => new Writable({ write(chunk, encoding, done) { done(); }, final(done) { callback(failure); done(); } }));
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'FAILED' });
  await extension.completeCommand(batch.commandId, { ...batch.lease, success: true }, extAuth);
  await sync.dispatch();
  expect(await extension.claimNext({ clientId: 'test' }, extAuth)).toBeNull();
  expect((await sync.listJobs({ page: 1, limit: 20 }, admin)).items[0]).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failed: 1 });
});
test('legacy empty-string image is eligible and preserves its exact value in the CAS filter', async () => {
  await listing({ productImageUrl: '' }); await request(); const batch = await claim();
  expect(await acknowledge(batch, batch.batch.items[0])).toEqual({ status: 'SUCCEEDED' });
});


test('preview override survives Amazon sync and clearing it restores the latest synced image', async () => {
  const row = await listing({ previewImageUrl: 'https://cdn.example/manual.jpg' });
  const ProductionTask = require('../../src/modules/production/models/productionTask.model');
  await ProductionTask.collection.insertOne({ orderItemId: oid(), listingSnapshot: { id: String(row._id), productImageUrl: 'old' } });
  await OrderWorkbenchProjection.collection.insertOne({ orderId: oid(), items: [{ item: { listingId: row._id }, listing: { productImageUrl: 'old' } }] });
  const { toListingDto } = require('../../src/modules/catalog/dtos/listing.dto');
  expect(toListingDto(row).productImageUrl).toBe('https://cdn.example/manual.jpg');
  await request();
  const batch = await claim();
  await acknowledge(batch, batch.batch.items[0]);
  const synced = await Listing.findById(row._id).lean();
  expect(synced.productImageUrl).not.toBe('https://cdn.example/manual.jpg');
  expect(synced.imageSync.source).toBe('AMAZON_SYNC');
  expect(toListingDto(synced).productImageUrl).toBe('https://cdn.example/manual.jpg');
  expect((await ProductionTask.findOne().lean()).listingSnapshot.productImageUrl).toBe('https://cdn.example/manual.jpg');
  expect((await OrderWorkbenchProjection.findOne().lean()).items[0].listing.productImageUrl).toBe('https://cdn.example/manual.jpg');
  const result = await require('../../src/modules/catalog/services/listing.service').updateListing(String(row._id), { previewImageUrl: null }, admin);
  expect(result.productImageUrl).toBe(synced.productImageUrl);
  expect((await ProductionTask.findOne().lean()).listingSnapshot.productImageUrl).toBe(synced.productImageUrl);
  expect((await OrderWorkbenchProjection.findOne().lean()).items[0].listing.productImageUrl).toBe(synced.productImageUrl);
});

test('job detail paginates actual item progress ahead of unstarted rows and retains the result timestamps', async () => {
  const waiting = await listing({ asin: 'B000000001' });
  const row = await listing({ asin: 'B000000002' });
  const another = await listing({ asin: 'B000000003' });
  const job = await request();
  const batch = await claim();
  const item = batch.batch.items.find((candidate) => candidate.asin === row.asin);
  const start = () => sync.startItem(batch.commandId, item.id, batch.lease, extAuth);
  const detail = (page) => sync.getJob(job.id, { page, limit: 1 }, admin);

  expect(batch.batch.itemProgress).toBe(true);
  expect((await detail(1)).items[0]).toMatchObject({ status: 'PENDING', startedAt: null });
  expect(await Promise.all([start(), start()])).toEqual([{ status: 'IN_PROGRESS' }, { status: 'IN_PROGRESS' }]);
  const first = await detail(1);
  expect(first).toMatchObject({ job: { id: job.id, processed: 0 }, total: 3, page: 1, limit: 1 });
  expect(first.items).toEqual([{
    ...item, status: 'IN_PROGRESS', startedAt: expect.any(Date), completedAt: null, errorCode: null, errorMessage: null,
  }]);
  expect((await detail(2)).items[0]).toMatchObject({ status: 'PENDING', startedAt: null });
  expect((await sync.getCommandItems(batch.commandId, batch.lease, extAuth)).items).toContainEqual(item);

  await start();
  expect((await detail(1)).items[0].startedAt).toEqual(first.items[0].startedAt);
  const otherItem = batch.batch.items.find((candidate) => candidate.asin === another.asin);
  await expect(sync.startItem(batch.commandId, otherItem.id, batch.lease, extAuth)).resolves.toEqual({ status: 'IN_PROGRESS' });
  const parallel = await sync.getJob(job.id, { page: 1, limit: 20 }, admin);
  expect(parallel.items).toEqual([
    expect.objectContaining({ id: item.id, status: 'IN_PROGRESS' }),
    expect.objectContaining({ id: otherItem.id, status: 'IN_PROGRESS' }),
    expect.objectContaining({ asin: waiting.asin, status: 'PENDING', startedAt: null }),
  ]);

  await acknowledge(batch, item, { errorCode: 'MISSING_IMAGE', errorMessage: 'Missing image' }, null);
  const finished = await sync.getJob(job.id, { page: 1, limit: 20 }, admin);
  expect(finished.items.find((candidate) => candidate.id === item.id)).toMatchObject({
    status: 'FAILED', startedAt: first.items[0].startedAt, completedAt: expect.any(Date), errorCode: 'MISSING_IMAGE', errorMessage: 'Missing image',
  });

  await sync.changeJob(job.id, 'pause', admin);
  await sync.changeJob(job.id, 'retry', admin);
  const retry = await sync.getJob(job.id, { page: 1, limit: 20 }, admin);
  expect(retry.items.find((candidate) => candidate.id === item.id)).toMatchObject({
    status: 'PENDING', startedAt: null, completedAt: null, errorCode: null, errorMessage: null,
  });
});

test('item progress requires a matching live batch and a running job', async () => {
  await listing();
  await listing();
  const job = await request();
  const batch = await claim();
  const [first, second] = batch.batch.items;
  const start = (itemId, lease = batch.lease) => sync.startItem(batch.commandId, itemId, lease, extAuth);
  const detail = () => sync.getJob(job.id, { page: 1, limit: 20 }, admin);

  await expect(start(first.id, { ...batch.lease, leaseToken: 'wrong-lease' })).rejects.toMatchObject({ statusCode: 409 });
  await expect(start(String(oid()))).rejects.toMatchObject({ statusCode: 409 });
  expect((await detail()).items.every((item) => !item.startedAt)).toBe(true);
  await start(first.id);
  const command = await Command.findById(batch.commandId).lean();
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  expect((await detail()).items.map((item) => item.status)).toEqual(['PENDING', 'PENDING']);
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: command.leaseExpiresAt } });

  await sync.changeJob(job.id, 'pause', admin);
  await expect(start(second.id)).rejects.toMatchObject({ statusCode: 409 });
  expect((await detail()).items.map((item) => item.status)).toEqual(['PENDING', 'PENDING']);
  const paused = await mongoose.model('ListingImageSyncJob').findById(job.id).lean();
  expect(paused.items.find((item) => String(item._id) === second.id).startedAt).toBeUndefined();
  await Command.updateOne({ _id: batch.commandId }, { $set: { leaseExpiresAt: new Date(0) } });
  await expect(start(second.id)).rejects.toMatchObject({ statusCode: 409 });

  await sync.changeJob(job.id, 'resume', admin);
  const reassigned = await claim();
  expect(String(reassigned.commandId)).not.toBe(String(batch.commandId));
  expect((await detail()).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.id, status: 'PENDING', startedAt: null }),
    expect.objectContaining({ id: second.id, status: 'PENDING', startedAt: null }),
  ]));
});

test('job detail requires a user with Catalog read or write for its shop', async () => {
  await listing();
  const job = await request();
  const detail = (auth) => sync.getJob(job.id, { page: 1, limit: 20 }, auth);
  const scoped = (scopeId, permission) => ({ scopes: [{ scopeType: 'shop', scopeId: String(scopeId), permissions: [permission] }] });
  await expect(detail(scoped(shopId, 'CATALOG:READ'))).resolves.toMatchObject({ job: { id: job.id } });
  await expect(detail(scoped(shopId, 'CATALOG:WRITE'))).resolves.toMatchObject({ job: { id: job.id } });
  await expect(detail(scoped(oid(), 'CATALOG:READ'))).rejects.toMatchObject({ statusCode: 403 });
  await expect(detail({ ...scoped(shopId, 'CATALOG:READ'), tokenType: 'EXTENSION' })).rejects.toMatchObject({ statusCode: 403 });
});

test('a paused machine cannot re-enable itself, claim new work or change another client on the same token', async () => {
  const operator = { permissions: ['ORDERS:WRITE'] };
  const peer = await Agent.create({ shopId, extensionTokenId: tokenId, clientId: 'peer', label: 'Peer', lastSeenAt: new Date() });
  const Schedule = require('../../src/modules/integration/extensionCommand/models/extensionOrderSchedule.model');
  const due = await Schedule.create({ shopId, agentId: agent._id, enabled: true, nextRunAt: new Date(Date.now() - 60000) });
  const command = await extension.createCommand({ shopId, agentId: agent._id, type: 'TEST_CONNECTION' }, operator);
  await extension.setAgentPaused(agent._id, true, operator);
  const heartbeat = await extension.heartbeat({ clientId: 'test', label: 'Test', paused: false }, extAuth);
  expect(heartbeat.paused).toBe(true);
  expect((await Agent.findById(peer._id).lean()).paused).toBe(false);
  await expect(request()).rejects.toMatchObject({ statusCode: 409 });
  await expect(extension.claimNext({ clientId: 'test' }, extAuth)).resolves.toBeNull();
  await extension.dispatchDueOrderSchedules();
  expect(await Schedule.findById(due._id).lean()).toMatchObject({ nextRunAt: due.nextRunAt, enabled: true, lastError: null });
  expect(await Command.countDocuments({ agentId: agent._id })).toBe(1);
  await extension.setAgentPaused(agent._id, false, operator);
  const claimResult = await extension.claimNext({ clientId: 'test' }, extAuth);
  expect(String(claimResult.command._id)).toBe(String(command._id));
  await extension.setAgentPaused(agent._id, true, operator);
  await extension.completeCommand(command._id, { clientId: 'test', leaseToken: claimResult.leaseToken, success: true }, extAuth);
  expect((await Command.findById(command._id).lean()).status).toBe('SUCCEEDED');
});
