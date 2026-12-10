jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../../src/config/queue', () => ({
  createQueue: (name) => ({
    add: async () => ({ id: 'test' }),
    addBulk: async (jobs) => { mockJobs.push(...jobs.map((job) => ({ ...job, queue: name }))); },
  }),
  createWorker: (_name, processor) => processor,
}));
const mockJobs = [];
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
