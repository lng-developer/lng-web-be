const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Workbench = require('../../src/modules/order/models/orderWorkbenchProjection.model');
const workbench = require('../../src/modules/order/repositories/orderWorkbenchProjection.repository');
const { toOrderWorkbenchRow } = require('../../src/modules/order/dtos/orderWorkbenchProjection.dto');
const { toOrderWorkbenchDto } = require('../../src/modules/order/dtos/order.dto');
const projectionService = require('../../src/modules/order/services/orderWorkbenchProjection.service');
const Submission = require('../../src/modules/vendorSubmission/models/vendorSubmission.model');
const submissions = require('../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const Customization = require('../../src/modules/customization/models/customizationPayload.model');
const customization = require('../../src/modules/customization/repositories/customizationPayload.repository');
const MediaAsset = require('../../src/modules/media/models/mediaAsset.model');
const media = require('../../src/modules/media/repositories/mediaAsset.repository');
const { packBsonFields } = require('../../src/shared/utils/packedBson');

const id = () => new mongoose.Types.ObjectId();
const primaryKey = { _id: 1 };
const details = Array.from({ length: 16 }, (_, index) => ({
  index,
  assetDownloadUrl: '/api/media/assets/fixture-production-design-file/download',
}));
const apply = (mode) => ({ mode, dryRun: false });
let server;

jest.setTimeout(60000);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri('lng_web_be_develop'));
  await Promise.all([Workbench, Submission, Customization, MediaAsset].map((model) => model.init()));
});

afterEach(() => {
  delete process.env.MEDIA_ASSET_DERIVED_PATH_WRITE;
  delete process.env.ORDER_WORKBENCH_COMPACT_WRITE;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

test('Workbench conversion preserves legacy details, query fields, DTOs, and concurrent item changes', async () => {
  const orderId = id();
  const shopId = id();
  const inserted = await Workbench.create({
    orderId, shopId, externalOrderId: 'WB-FIXTURE', order: { id: String(orderId) },
    items: [{
      orderItemId: id(),
      item: { status: 'NEED_PRODUCTION' },
      production: { productionStatus: 'NEED_SCALE', qcPreviewFileChecks: details, customization: { legacy: true } },
      fulfillmentPlan: { vendorCostCenter: { facilityName: 'New York' }, costEstimate: { lines: details } },
      customization: { customerInputs: { images: details } },
    }],
  });
  const find = () => Workbench.collection.findOne({ _id: inserted._id });
  const before = await find();
  const originalUpdate = Workbench.collection.updateOne.bind(Workbench.collection);
  await expect(workbench.rewriteProjectionStorage({ mode: 'pack' })).resolves.toMatchObject({
    eligible: 1, written: 0,
  });
  expect(await find()).toEqual(before);

  jest.spyOn(Workbench.collection, 'updateOne').mockImplementationOnce(async (filter, update) => {
    await originalUpdate({ _id: inserted._id }, { $set: { 'items.0.item.status': 'SENT_TO_VENDOR' } });
    return originalUpdate(filter, update);
  });
  await expect(workbench.rewriteProjectionStorage(apply('pack'))).resolves.toMatchObject({ written: 0, conflicts: 1 });
  const changed = await find();
  expect(changed.items[0].item.status).toBe('SENT_TO_VENDOR');
  await expect(workbench.rewriteProjectionStorage(apply('pack'))).resolves.toMatchObject({ written: 1 });
  const packed = await find();
  expect(packed.items[0].production).toMatchObject({
    productionStatus: 'NEED_SCALE', customization: { legacy: true }, _packedBson: expect.anything(),
  });
  expect(packed.items[0].fulfillmentPlan.vendorCostCenter).toEqual({ facilityName: 'New York' });
  expect(packed.updatedAt).toEqual(changed.updatedAt);
  expect(toOrderWorkbenchRow(packed)).toEqual(toOrderWorkbenchRow(changed));
  await expect(workbench.rewriteProjectionStorage(apply('pack'))).resolves.toMatchObject({ written: 0 });
  await expect(workbench.rewriteProjectionStorage(apply('inline'))).resolves.toMatchObject({ written: 1 });
  expect(await find()).toEqual(changed);
});

test('compacts workbench snapshots while preserving list data and independent updates', async () => {
  await Workbench.deleteMany({});
  const orderId = id();
  const orderItemId = id();
  const listingId = id();
  const vendorId = String(id());
  const stored = await Workbench.create({
    orderId, shopId: id(), externalOrderId: 'WB-COMPACT', order: { id: String(orderId), shippingAddress: {} },
    items: [{
      orderItemId,
      item: { id: String(orderItemId), listingId, sku: 'WB-01', status: 'NEED_PRODUCTION', price: { itemPriceAmount: 3100, extra: details } },
      listing: { id: String(listingId), defaultPsdTemplateAssetId: 'psd-1' },
      production: {
        productionStatus: 'NEED_SCALE', scaleStatus: 'NEED_SCALE', assignedDesignUserId: 'employee-1',
        orderItem: details, scaledOutputs: [{ slotKey: 'FRONT', outputAssetId: 'file-1' }],
        scaleContext: { use: { scaleSlots: details } },
      },
      fulfillmentPlan: {
        listing: { metadata: details }, status: 'READY', vendor: { id: vendorId },
        vendorProduct: { id: 'shirt', name: 'Shirt' }, vendorCostCenter: { id: 'white', vendorColor: 'White' },
        costEstimate: { totalAmount: 930, currency: 'USD', lines: [{ code: 'BASE_COST', amount: 800 }, ...details] },
      },
      customization: { status: 'PARSED', required: true, unusedSnapshot: details },
      tracking: { status: 'PENDING', history: details },
    }],
  });
  const raw = () => Workbench.collection.findOne({ _id: stored._id });
  const page = () => workbench.findPage({ stage: 'IN_SCALE', vendorId, search: 'WB-01' });
  const dto = (result) => toOrderWorkbenchDto({ ...result, items: result.items.map(toOrderWorkbenchRow) });
  const old = await raw();
  const before = dto(await page());
  expect(before.items).toHaveLength(1);
  const counts = await workbench.countByTabs({ vendorId });
  const dry = await workbench.rewriteProjectionStorage({ mode: 'compact' });
  expect(dry).toMatchObject({ eligible: 1, written: 0 });
  expect(dry.afterBytes).toBeLessThan(dry.beforeBytes);
  expect(await raw()).toEqual(old);

  const updateOne = Workbench.collection.updateOne.bind(Workbench.collection);
  jest.spyOn(Workbench.collection, 'updateOne').mockImplementationOnce(async (filter, update) => {
    await updateOne({ _id: stored._id }, { $set: { 'items.0.item.csNote': 'concurrent note' } });
    return updateOne(filter, update);
  });
  await expect(workbench.rewriteProjectionStorage(apply('compact'))).resolves.toMatchObject({ written: 0, conflicts: 1 });
  const beforeMigration = dto(await page());
  await expect(workbench.rewriteProjectionStorage(apply('compact'))).resolves.toMatchObject({ written: 1, conflicts: 0 });
  expect(dto(await page())).toEqual(beforeMigration);
  expect(await workbench.countByTabs({ vendorId })).toEqual(counts);
  const packed = (await raw()).items[0];
  expect(packed.production.assignedDesignUserId).toBe('employee-1');
  expect(packed.fulfillmentPlan.vendorCostCenter).toEqual(old.items[0].fulfillmentPlan.vendorCostCenter);
  expect(packed.fulfillmentPlan).not.toHaveProperty('listing');
  expect(packed.item.price).toEqual({ itemPriceAmount: 3100 });
  expect(packed.tracking).toMatchObject({ status: 'PENDING', _packedBson: expect.anything() });
  await expect(workbench.rewriteProjectionStorage(apply('compact'))).resolves.toMatchObject({ written: 0, conflicts: 0 });

  process.env.ORDER_WORKBENCH_COMPACT_WRITE = 'true';
  await Promise.all([
    projectionService.updateOrderWorkbenchItem(orderId, orderItemId, { 'item.quantity': 3 }),
    projectionService.updateOrderWorkbenchItem(orderId, orderItemId, { tracking: { status: 'PENDING', trackingNumber: 'WB-TRACK', history: details } }),
    projectionService.updateOrderWorkbenchItem(orderId, orderItemId, { fulfillmentPlan: old.items[0].fulfillmentPlan }),
    projectionService.updateOrderWorkbenchItem(orderId, orderItemId, { production: old.items[0].production }),
    projectionService.syncOrderWorkbenchListingPsd(listingId, 'psd-2'),
  ]);
  const after = dto(await page());
  expect(after.items[0].items[0]).toMatchObject({
    item: { quantity: 3, csNote: 'concurrent note' },
    tracking: { trackingNumber: 'WB-TRACK', history: details },
    pricing: { totalCostAmount: 930 },
    psd: { listingPsd: { psdTemplate: { downloadUrl: '/api/media/assets/psd-2/download' } } },
  });
  delete process.env.ORDER_WORKBENCH_COMPACT_WRITE;
  await expect(workbench.rewriteProjectionStorage(apply('inline'))).resolves.toMatchObject({ written: 1 });
  expect(dto(await page())).toEqual(after);
});

test('customization and vendor conversions preserve manifests, retry snapshots, and historical costs', async () => {
  const custom = await Customization.create({
    orderId: id(), shopId: id(), orderItemId: id(), source: 'MANUAL_EXCEL',
    rawCustomization: { reference: 'fixture' }, rawCustomizationHash: 'fixture-hash',
    assets: [
      { status: 'DOWNLOADED', type: 'ZIP', metadata: { zipManifest: details, extractedImages: details, sha256: 'zip' } },
      { status: 'DOWNLOADED', type: 'ZIP', metadata: packBsonFields({ zipManifest: details }, ['zipManifest']) },
    ],
  });
  const vendor = await Submission.create({
    orderId: id(), shopId: id(), orderItemId: id(), productionTaskId: id(),
    provider: 'BURGERPRINTS', status: 'FAILED',
    vendorCost: { totalAmount: 1745, shippingAmount: 465, currency: 'USD' },
    payloadSnapshot: {
      vendorClientOrderId: 'ORDER-2026', orderItem: { externalOrderId: 'WORKBENCH-2026' },
      fulfillmentOrder: { files: details }, fileChecks: details,
      vendorCostCenter: { sku: 'VENDOR-ABC', historicalRates: details },
    },
  });
  const customizationBefore = await customization.findById(custom._id);
  const vendorBefore = await submissions.findById(vendor._id);
  for (const repo of [customization, submissions]) {
    const packed = await repo.rewritePayloadStorage(apply('pack'));
    expect(packed).toMatchObject({ written: 1, conflicts: 0 });
    expect(packed.afterBytes).toBeLessThan(packed.beforeBytes);
    await expect(repo.rewritePayloadStorage(apply('pack'))).resolves.toMatchObject({ written: 0 });
  }
  expect((await Customization.collection.findOne({ _id: custom._id })).assets[0].metadata)
    .toMatchObject({ sha256: 'zip', _packedBson: expect.anything() });
  expect((await Submission.collection.findOne({ _id: vendor._id })).payloadSnapshot)
    .toMatchObject({ vendorClientOrderId: 'ORDER-2026', _packedBson: expect.anything() });
  await expect(customization.findById(custom._id)).resolves.toEqual(customizationBefore);
  await expect(submissions.findById(vendor._id)).resolves.toEqual(vendorBefore);
  await expect(submissions.findByOrderItemId(vendor.orderItemId)).resolves.toEqual(vendorBefore);
  for (const repo of [customization, submissions]) {
    await expect(repo.rewritePayloadStorage(apply('inline'))).resolves.toMatchObject({ written: 1 });
  }
  expect(await Customization.collection.findOne({ _id: custom._id })).toEqual(customizationBefore);
  expect(await Submission.collection.findOne({ _id: vendor._id })).toEqual(vendorBefore);
});

function asset(payload) {
  return { originalFilename: 'fixture.psd', storageFilename: 'fixture-storage.psd', size: 1024, ...payload };
}

test('media path conversion preserves exactly matching locators and supports reversal', async () => {
  const url = 'https://res.cloudinary.com/fixture/image/upload/v42/catalog/product.psd';
  const key = 'production/designs/a-rather-long-fixture.psd';
  const urls = await MediaAsset.insertMany([
    asset({ provider: 'cloudinary', relativeStoragePath: url, secureUrl: url, providerAssetId: 'catalog/product' }),
    asset({ provider: 'wasabi', relativeStoragePath: key, providerAssetId: key }),
    asset({ provider: 'wasabi', relativeStoragePath: 'legacy/different.psd', providerAssetId: key }),
  ]);
  const ids = urls.map((r) => r._id);
  const raw = () => MediaAsset.collection.find({ _id: { $in: ids } }).sort(primaryKey).toArray();
  const before = await raw();
  await expect(media.rewriteAssetPathStorage({ mode: 'pack' })).resolves.toMatchObject({
    eligible: 2, written: 0,
  });
  await expect(media.rewriteAssetPathStorage(apply('pack'))).resolves.toMatchObject({ written: 2 });
  const stored = await raw();
  expect(stored[0]).not.toHaveProperty('relativeStoragePath');
  expect(stored[1]).not.toHaveProperty('relativeStoragePath');
  expect(stored[2]).toEqual(before[2]);
  expect(await media.findByIds(ids)).toEqual(before);
  expect(await media.findByProviderAssetIds('wasabi', [key])).toEqual(before.slice(1));
  await expect(media.rewriteAssetPathStorage(apply('pack'))).resolves.toMatchObject({ written: 0 });
  await expect(media.rewriteAssetPathStorage(apply('inline'))).resolves.toMatchObject({ written: 2 });
  expect(await raw()).toEqual(before);
});

test('new media paths round-trip through multipart expiry and Cloudinary listing image lookup', async () => {
  process.env.MEDIA_ASSET_DERIVED_PATH_WRITE = 'true';
  const key = 'uploads/example/multipart/print-ready.pdf';
  const pending = await media.create(asset({
    provider: 'wasabi', providerAssetId: key, relativeStoragePath: key, uploadStatus: 'UPLOADING',
    metadata: { expiresAt: new Date('2026-12-10T00:00:00Z'), multipartUploadId: 'id', uploadedBy: 'account' },
  }));
  expect(pending.relativeStoragePath).toBe(key);
  expect(pending).not.toHaveProperty('storagePathDerived');
  expect(await MediaAsset.collection.findOne({ _id: pending._id })).not.toHaveProperty('relativeStoragePath');
  await expect(media.findExpiredUploads(new Date('2026-12-11T00:00:00Z'), 20))
    .resolves.toContainEqual(pending);
  const ready = await media.transitionUploadStatus(pending._id, 'UPLOADING', 'READY', { 'metadata.verifiedAt': new Date() });
  expect(ready).toMatchObject({ relativeStoragePath: key, providerAssetId: key, uploadStatus: 'READY' });

  const url = 'https://res.cloudinary.com/fixture/image/upload/v42/catalog/etsy.png';
  const identity = { provider: 'cloudinary', shopId: id(), ownerType: 'ETSY_LISTING_IMAGE', sourceUrlHash: 'fixture', secureUrl: url };
  const image = await media.upsertListingImage(identity, asset({
    ...identity, relativeStoragePath: url, providerAssetId: 'catalog/etsy', uploadStatus: 'READY',
  }));
  await expect(media.findListingImage(identity)).resolves.toMatchObject({
    _id: image._id, relativeStoragePath: url, secureUrl: url,
  });
  await expect(media.create(asset({ provider: 'wasabi', providerAssetId: key }))).rejects.toThrow(/relativeStoragePath/);
});
