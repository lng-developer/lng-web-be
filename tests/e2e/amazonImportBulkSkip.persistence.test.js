jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../../src/config/queue', () => ({
  createQueue: (name) => ({
    add: async (_job, data) => {
      if (name === 'external-order-post-import') mockPostImportJobs.push({ data });
      return { id: 'test' };
    },
    addBulk: async (jobs) => { mockJobs.push(...jobs.map((job) => ({ ...job, queue: name }))); },
  }),
  createWorker: jest.fn((_name, processor) => processor),
}));
jest.mock('../../src/shared/utils/distributedLock', () => ({
  withDistributedLock: (_key, run) => run(),
}));
const mockJobs = [];
const mockPostImportJobs = [];
const config = require('../../src/config');
config.redis.enabled = true;
const fixture = require('./helpers/etsyFlowFixture');
const Shop = require('../../src/modules/shop/models/shop.model');
const Order = require('../../src/modules/order/models/order.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const Raw = require('../../src/modules/integration/externalOrderImport/models/externalOrderRawRecord.model');
const importer = require('../../src/modules/integration/externalOrderImport/sources/manualExcel/manualExcelImport.service');
const importJobs = require('../../src/modules/integration/externalOrderImport/services/externalOrderImport.service');
const orderPublic = require('../../src/modules/order/public');
const finance = require('../../src/modules/finance/public');
jest.setTimeout(120000);
beforeAll(fixture.startDatabase);
afterAll(fixture.stopDatabase);

test('imports Amazon report alongside unchanged orders and schedules finance', async () => {
  const oldCount = 2;
  const duplicateCount = 1;
  const newCount = 1;
  const shop = await Shop.create({ name: 'Amazon import local fixture' });
  const identity = { shopId: shop._id, salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US' };
  const id = (n) => '111-1111111-' + String(n).padStart(7, '0');
  const existing = await Order.insertMany(Array.from({ length: oldCount }, (_, n) => ({ ...identity, externalOrderId: id(n) })));
  const row = (n, item) => ({
    'order-id': id(n), 'order-item-id': String(item), sku: 'SYNTHETIC-SKU', 'quantity-purchased': '1',
  });
  const oldRows = existing.flatMap((order, n) => n < duplicateCount ? [row(n, n * 2 + 1), row(n, n * 2 + 2)] : [row(n, n * 2 + 1)]);
  await Item.insertMany(oldRows.map((x) => ({
    ...identity, externalOrderId: x['order-id'], externalItemId: x['order-item-id'], sku: x.sku,
    orderId: existing[Number(x['order-id'].slice(-7))]._id, quantity: 1,
  })));
  const newRows = Array.from({ length: newCount }, (_, n) => row(oldCount + n, 10000 + n));
  newRows.push(row(oldCount, 20000));

  const validateAddress = jest.spyOn(orderPublic, 'validateAddress').mockResolvedValue({ status: 'VALID' });
  const relink = jest.spyOn(finance, 'relinkFinanceRowsForOrderItem');
  const reconcile = jest.spyOn(finance, 'reconcileSkippedOrderItemFinance');
  const queued = await importer.prepareQueuedManualExcelOrderReport({
    buffer: fixture.csvBuffer([...oldRows, ...newRows]),
    originalFilename: 'amazon-local.csv', shopId: String(shop._id), marketplaceCode: identity.marketplaceCode,
    source: 'AMAZON_EXTENSION_REPORT',
  });
  await importJobs.processImportJob(queued.jobId, { system: true });
  const created = await Order.find({ externalOrderId: { $in: newRows.map((x) => x['order-id']) } }).sort({ createdAt: 1 }).lean();
  expect(created).toHaveLength(newCount);
  expect(await Raw.countDocuments({ importJobId: queued.jobId, importStatus: 'SKIPPED' })).toBe(oldRows.length);
  expect(await Raw.countDocuments({ importJobId: queued.jobId, importStatus: 'IMPORTED', postImportStep: 'ADDRESS', postImportStatus: 'QUEUED' })).toBe(newRows.length);
  expect(validateAddress).not.toHaveBeenCalled();
  expect(relink).toHaveBeenCalledTimes(newRows.length);
  expect(mockJobs.map(({ queue, data }) => [queue, data.orderId])).toEqual(existing.map((order) => (
    ['external-order-skipped-finance', String(order._id)]
  )));
  const { startSkippedOrderFinanceWorker } = require('../../src/modules/integration/externalOrderImport/services/skippedOrderFinanceQueue.service');
  const processor = startSkippedOrderFinanceWorker();
  expect(require('../../src/config/queue').createWorker).toHaveBeenCalledWith(
    'external-order-skipped-finance', expect.any(Function), { limiter: { max: 1, duration: 1000 } },
  );
  const { finance: financeConfig } = config;
  const originalMode = financeConfig.durableRecalculationEnabled;
  financeConfig.durableRecalculationEnabled = true;
  try {
    for (const job of mockJobs) await processor(job);
    expect(reconcile).toHaveBeenCalledTimes(oldRows.length);
    const Request = require('../../src/modules/finance/models/financeRecalculationRequest.model');
    expect(await Request.countDocuments({})).toBe(0);
  } finally {
    financeConfig.durableRecalculationEnabled = originalMode;
  }
});


test('parses a saved Amazon item during address validation and resumes mapping after address review', async () => {
  jest.restoreAllMocks();
  mockPostImportJobs.length = 0;
  const shop = await Shop.create({ name: 'Amazon address review fixture' });
  const externalOrderId = '113-0000000-0000001';
  const customization = require('../../src/modules/customization/public');
  const Payload = require('../../src/modules/customization/models/customizationPayload.model');
  const mapping = require('../../src/modules/mapping/public');
  const { processPostImportMappingJob } = require('../../src/modules/integration/externalOrderImport/workers/postImportMapping.worker');
  const recheck = jest.spyOn(mapping, 'recheckFulfillmentPlan').mockResolvedValue({ status: 'CONFIRMED' });
  const parse = jest.spyOn(customization, 'parseForOrderItem');
  let finishAddress;
  let addressStarted;
  const started = new Promise((resolve) => { addressStarted = resolve; });
  const validate = jest.spyOn(orderPublic, 'validateAddress').mockImplementation(async (id) => {
    addressStarted();
    await new Promise((resolve) => { finishAddress = resolve; });
    return Order.findByIdAndUpdate(id, { addressValidationStatus: 'WARNING' }, { returnDocument: 'after' }).lean();
  });
  const queued = await importer.prepareQueuedManualExcelOrderReport({
    buffer: fixture.csvBuffer([{
      'order-id': externalOrderId, 'order-item-id': '001', sku: 'SYNTHETIC-CUSTOM', 'quantity-purchased': '1',
      'ship-country': 'US', 'item-extensions-data': 'Personalized fixture',
    }]),
    originalFilename: 'amazon-address-review.csv',
    shopId: String(shop._id), marketplaceCode: 'AMAZON_US', source: 'AMAZON_EXTENSION_REPORT',
  });
  await importJobs.processImportJob(queued.jobId, { system: true });
  const item = await Item.findOne({ shopId: shop._id, externalOrderId }).lean();
  expect(item.status).toBe('CUSTOMIZATION_PENDING');
  expect(validate).not.toHaveBeenCalled();
  expect(mockPostImportJobs).toHaveLength(1);
  const job = mockPostImportJobs[0];
  const processing = processPostImportMappingJob(job);
  const rejected = expect(processing).rejects.toThrow('Shipping address requires review before mapping');
  try {
    await started;
    const deadline = Date.now() + 5000;
    let parsed;
    while (Date.now() < deadline) {
      parsed = await Payload.findOne({ orderItemId: item._id, status: 'PARSED' }).lean();
      if (parsed) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(parsed?.parsedData.amazonCustomization.itemExtensionsData).toBe('Personalized fixture');
    expect(recheck).not.toHaveBeenCalled();
  } finally {
    finishAddress?.();
    await rejected;
  }

  expect(await Raw.findOne({ importJobId: queued.jobId }).lean()).toMatchObject({
    importStatus: 'IMPORTED', postImportStep: 'MAPPING', postImportStatus: 'FAILED',
    postImportErrorCode: 'ADDRESS_VALIDATION_FAILED',
  });
  await Order.updateOne({ _id: item.orderId }, { $set: { addressValidationStatus: 'OVERRIDDEN' } });
  await processPostImportMappingJob(job);
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(parse).toHaveBeenCalledTimes(1);
  expect(await Order.countDocuments({ shopId: shop._id, externalOrderId })).toBe(1);
  expect(await Raw.findOne({ importJobId: queued.jobId }).lean()).toMatchObject({ postImportStatus: 'COMPLETED' });
});

test('queues Main Listing sync for a customization ASIN even when mapping requires review', async () => {
  jest.restoreAllMocks();
  mockPostImportJobs.length = 0;
  const shop = await Shop.create({ name: 'Amazon customization image sync fixture' });
  const customization = require('../../src/modules/customization/public');
  const mapping = require('../../src/modules/mapping/public');
  const ImageJob = require('../../src/modules/integration/listingImageSync/models/listingImageSyncJob.model');
  const { processPostImportMappingJob } = require('../../src/modules/integration/externalOrderImport/workers/postImportMapping.worker');
  const asin = 'B0MAIN0001';
  const preview = 'https://m.media-amazon.com/images/I/listing-preview.png';
  jest.spyOn(orderPublic, 'validateAddress').mockImplementation((id) => (
    Order.findByIdAndUpdate(id, { addressValidationStatus: 'OVERRIDDEN' }, { returnDocument: 'after' }).lean()
  ));
  jest.spyOn(customization, 'downloadAssetsForOrderItem').mockResolvedValue({ downloadedCount: 1 });
  jest.spyOn(customization, 'inspectDownloadedZipForOrderItem').mockResolvedValue({ zipInspectionStatus: 'INSPECTED' });
  jest.spyOn(customization, 'extractZipImagesForOrderItem').mockResolvedValue({
    payload: { parsedData: { amazonCustomization: { customerInputs: {
      asin, listingPreviewImageUrl: preview,
    } } } },
  });
  jest.spyOn(mapping, 'recheckFulfillmentPlan').mockResolvedValue({ status: 'BLOCKED', blockingReasons: ['SKU_REVIEW'] });

  try {
    const queued = await importer.prepareQueuedManualExcelOrderReport({
      buffer: fixture.csvBuffer([{
        'order-id': '113-0000000-0000002', 'order-item-id': '002', 'quantity-purchased': '1',
        sku: 'SYNTHETIC-MAIN-IMAGE', 'product-name': 'Synthetic personalized product',
        'ship-country': 'US', 'item-extensions-data': 'Personalized fixture',
      }]),
      originalFilename: 'amazon-customization-image-sync.csv',
      shopId: String(shop._id), marketplaceCode: 'US', source: 'AMAZON_EXTENSION_REPORT',
    });
    await importJobs.processImportJob(queued.jobId, { system: true });
    expect(await ImageJob.countDocuments({ shopId: shop._id })).toBe(0);

    await processPostImportMappingJob(mockPostImportJobs[0]);

    const raw = await Raw.findOne({ importJobId: queued.jobId }).lean();
    expect(raw).toMatchObject({ asin: null, postImportStatus: 'FAILED', postImportErrorCode: 'MAPPING_REVIEW_REQUIRED' });
    const item = await Item.findById(raw.orderItemId).lean();
    expect(item.asin).toBe(asin);
    expect(await ImageJob.findOne({ shopId: shop._id }).lean()).toMatchObject({
      status: 'QUEUED',
      items: [{ asin, listingId: item.listingId, status: 'PENDING' }],
    });
  } finally {
    jest.restoreAllMocks();
  }
});

test.each([false, true])('reimporting a corrected Amazon ASIN with the same SKU links and queues the corrected listing (retry=%s)', async (retry) => {
  const shop = await Shop.create({ name: `Amazon corrected ASIN fixture ${retry}` });
  const Listing = require('../../src/modules/catalog/models/listing.model');
  const ImageJob = require('../../src/modules/integration/listingImageSync/models/listingImageSyncJob.model');
  const sku = 'SYNTHETIC-CORRECTED-ASIN';
  const previousAsin = retry ? 'B0ASIN0003' : 'B0ASIN0001';
  const correctedAsin = retry ? 'B0ASIN0004' : 'B0ASIN0002';
  const correctedOrderId = retry ? '113-0000000-0000005' : '113-0000000-0000003';
  const unchangedOrderId = retry ? '113-0000000-0000006' : '113-0000000-0000004';
  const row = (orderId, asin) => ({
    'order-id': orderId, 'order-item-id': '003', 'quantity-purchased': '1',
    sku, asin, 'product-name': 'Synthetic corrected ASIN product',
  });
  const importRows = async (rows) => {
    const queued = await importer.prepareQueuedManualExcelOrderReport({
      buffer: fixture.csvBuffer(rows), originalFilename: 'amazon-corrected-asin.csv',
      shopId: String(shop._id), marketplaceCode: 'US', source: 'AMAZON_EXTENSION_REPORT',
    });
    return importJobs.processImportJob(queued.jobId, { system: true });
  };
  await importRows([row(correctedOrderId, previousAsin), row(unchangedOrderId, previousAsin)]);
  const previousItem = await Item.findOne({ shopId: shop._id, externalOrderId: correctedOrderId }).lean();
  const previousListing = await Listing.findById(previousItem.listingId).lean();
  expect(previousListing).toMatchObject({ asin: previousAsin, sku });

  if (retry) {
    const catalog = require('../../src/modules/catalog/public');
    const failFirstLookup = jest.spyOn(catalog, 'findOrCreateDraftListingForOrderItem')
      .mockRejectedValueOnce(new Error('Temporary Catalog failure'));
    try {
      const failed = await importRows([row(correctedOrderId, correctedAsin)]);
      expect(failed.status).toBe('PARTIAL_FAILED');
      expect(await Item.findById(previousItem._id).lean()).toMatchObject({
        asin: correctedAsin, listingId: previousListing._id,
      });
    } finally {
      failFirstLookup.mockRestore();
    }
  }
  await importRows([row(correctedOrderId, correctedAsin)]);
  await importRows([row(correctedOrderId, correctedAsin)]);

  const item = await Item.findById(previousItem._id).lean();
  expect(item.asin).toBe(correctedAsin);
  expect(String(item.listingId)).not.toBe(String(previousListing._id));
  expect(await Listing.findById(item.listingId).lean()).toMatchObject({ asin: correctedAsin, sku });
  expect(await Listing.findById(previousListing._id).lean()).toMatchObject({ asin: previousAsin, sku });
  expect(await Item.findOne({ shopId: shop._id, externalOrderId: unchangedOrderId }).lean())
    .toMatchObject({ asin: previousAsin, listingId: previousListing._id });
  expect(await Item.countDocuments({ shopId: shop._id, externalOrderId: correctedOrderId })).toBe(1);
  expect(await Listing.countDocuments({ shopId: shop._id, sku })).toBe(2);
  const jobs = await ImageJob.find({ shopId: shop._id }).lean();
  expect(jobs.flatMap((job) => job.items).filter(({ asin }) => asin === correctedAsin))
    .toEqual([expect.objectContaining({ listingId: item.listingId, status: 'PENDING' })]);
});
