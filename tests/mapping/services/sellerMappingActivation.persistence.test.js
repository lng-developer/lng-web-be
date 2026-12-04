const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const mapping = require('../../../src/modules/mapping/services/mappingRule.service');
const backfill = require('../../../src/modules/mapping/services/sellerMappingBackfill.service');
const finance = require('../../../src/modules/finance/public');
const report = require('../../../src/modules/report/services/report.service');
const Order = require('../../../src/modules/order/models/order.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const Ads = require('../../../src/modules/finance/models/adsSpendDaily.model');
const Snapshot = require('../../../src/modules/finance/models/financeSnapshot.model');
const Job = require('../../../src/modules/mapping/models/sellerMappingBackfill.model');
const Rule = require('../../../src/modules/mapping/models/mappingSkuNormalizeRule.model');
const Audit = require('../../../src/modules/mapping/models/mappingRuleAudit.model');

const identity = {
  shopId: new mongoose.Types.ObjectId(), salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US',
};
const auth = { permissions: ['MAPPING:WRITE', 'FINANCE:READ'], accountId: String(new mongoose.Types.ObjectId()) };
const authOther = { ...auth, accountId: String(new mongoose.Types.ObjectId()) };
const ordersFrom = new Date('2026-12-02T17:00:00Z');
const adsFrom = new Date('2026-12-03T00:00:00Z');
const sourceSku = 'J2605-TS1S-123';
const nextSku = 'J2504-TS1S-123';
const writeable = {
  ...identity, patternType: 'SEGMENT', segmentIndex: 0, segmentRole: 'EMPLOYEE',
  outputAction: 'REPLACE_SEGMENT', appliesWhenValues: ['J2605'], replacementValue: 'J2504',
  ordersEffectiveFrom: '2026-12-03', amazonAdsEffectiveFrom: '2026-12-03',
};

jest.setTimeout(90000);
let db;
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri('seller_mapping_activation_test'));
  await Promise.all([Order, OrderItem, Ads, Snapshot, Job, Rule, Audit].map((model) => model.init()));
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
});
beforeEach(async () => {
  await Promise.all([Order, OrderItem, Ads, Snapshot, Job, Rule, Audit].map((model) => model.deleteMany()));
});

async function seedItem(orderedAt, marketplaceCode = identity.marketplaceCode) {
  const orderId = new mongoose.Types.ObjectId();
  const scope = { ...identity, marketplaceCode, externalOrderId: String(orderId) };
  await Order.collection.insertOne({ _id: orderId, ...scope, orderedAt, createdAt: orderedAt, orderStatus: 'OPEN' });
  const { insertedId } = await OrderItem.collection.insertOne({
    orderId, ...scope, externalItemId: '1', sku: sourceSku, externalData: { payload: 'preserve' },
    price: { itemPriceAmount: 5800, shippingPriceAmount: 200, currency: 'USD' },
  });
  await finance.updateActualVendorCost(String(insertedId), { totalAmount: 1500, currency: 'USD' });
  return insertedId;
}

function seedAds(reportDate, campaignId, spendAmount, marketplaceCode = identity.marketplaceCode) {
  return Ads.create({
    ...identity, marketplaceCode, reportDate, campaignId, campaignName: 'J2605 Test', currency: 'USD',
    spendAmount, sellerEmployeeCode: 'J2605',
  });
}

async function drain() {
  for (let iteration = 0; iteration < 6; iteration += 1) {
    if (!await backfill.runNextBackfill()) return;
  }
  throw new Error('Seller backfill did not settle');
}

test('preview, activate and backfill real Orders, Finance and Ads with independent inclusive cutoffs', async () => {
  const beforeItem = await seedItem(new Date(+ordersFrom - 1));
  const item = await seedItem(ordersFrom);
  const otherItem = await seedItem(ordersFrom, 'AMAZON_CA');
  const beforeAds = await seedAds(new Date(+adsFrom - 86400000), 'keep', 1050);
  const ads = await seedAds(adsFrom, 'move', 22579);
  const otherAds = await seedAds(adsFrom, 'other-market', 501, 'AMAZON_CA');
  const oldItem = await OrderItem.findById(beforeItem).lean();
  const oldSnapshot = await Snapshot.findOne({ orderItemId: beforeItem }).lean();
  const original = await Snapshot.findOne({ orderItemId: item }).lean();
  expect(typeof original.profitBeforeAdsAmount).toBe('number');
  const rule = await mapping.createSkuNormalizeRule({ ...writeable, status: 'ACTIVE' }, auth);
  expect(rule.status).toBe('INACTIVE');
  await expect(mapping.updateSkuNormalizeRule(rule.id, { status: 'ACTIVE' }, auth)).rejects.toMatchObject({ statusCode: 409 });
  const restrictedPreview = await mapping.previewSellerMappingActivation(rule.id, { ...auth, permissions: ['MAPPING:WRITE'] });
  expect(restrictedPreview).toMatchObject({ ads: 1, adsSpendByCurrency: [] });
  const preview = await mapping.previewSellerMappingActivation(rule.id, auth);
  expect(preview).toMatchObject({
    orders: 1, finance: 1, ads: 1, adsSpendByCurrency: [{ currency: 'USD', spend: 225.79 }],
    ordersEffectiveFrom: '2026-12-03', amazonAdsEffectiveFrom: '2026-12-03',
  });
  expect(await backfill.runNextBackfill()).toBe(false);
  expect((await OrderItem.findById(item).lean()).sku).toBe(sourceSku);
  expect((await Ads.findById(ads._id).lean()).sellerEmployeeCode).toBe('J2605');
  await expect(mapping.activateSellerMappingRule(rule.id, preview, authOther)).rejects.toMatchObject({ statusCode: 409 });
  await expect(mapping.activateSellerMappingRule(rule.id, preview, auth)).resolves.toMatchObject({ status: 'ACTIVE' });
  await expect(mapping.activateSellerMappingRule(rule.id, preview, auth)).resolves.toMatchObject({ status: 'ACTIVE' });
  await expect(mapping.updateSkuNormalizeRule(rule.id, { ordersEffectiveFrom: '2026-12-01' }, auth))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(await mapping.getSellerMappingBackfill(rule.id, auth)).toMatchObject({ status: 'PENDING' });

  expect((await mapping.normalizeSkuForContext(sourceSku, { ...identity, orderedAt: ordersFrom })).canonicalSku).toBe(nextSku);
  expect((await mapping.normalizeSkuForContext(sourceSku, { ...identity, orderedAt: new Date(+ordersFrom - 1) })).canonicalSku).toBe(sourceSku);
  expect((await mapping.normalizeSkuForContext(sourceSku, identity)).canonicalSku).toBe(sourceSku);
  await drain();
  expect(await mapping.getSellerMappingBackfill(rule.id, auth)).toEqual({
    status: 'COMPLETED', ordersProcessed: 1, financeProcessed: 1, adsProcessed: 1,
  });
  expect(await OrderItem.findById(item).lean()).toMatchObject({
    sku: nextSku, externalData: { originalSku: sourceSku, payload: 'preserve' },
  });
  expect(await Snapshot.findOne({ orderItemId: item }).lean()).toMatchObject({
    _id: original._id, sellerEmployeeCode: 'J2504',
    customerPaidAmount: original.customerPaidAmount, profitBeforeAdsAmount: original.profitBeforeAdsAmount,
  });
  expect(await Ads.findById(ads._id).lean()).toMatchObject({
    campaignId: 'move', reportDate: adsFrom, sellerEmployeeCode: 'J2504', spendAmount: 22579,
  });
  expect(await OrderItem.findById(beforeItem).lean()).toEqual(oldItem);
  expect(await Snapshot.findOne({ orderItemId: beforeItem }).lean()).toEqual(oldSnapshot);
  expect((await OrderItem.findById(otherItem).lean()).sku).toBe(sourceSku);
  expect(await Ads.findById(beforeAds._id).lean()).toEqual(beforeAds.toObject());
  expect(await Ads.findById(otherAds._id).lean()).toEqual(otherAds.toObject());

  const reportAuth = { permissions: ['REPORTS:READ'] };
  const query = {
    ...identity, shopId: String(identity.shopId), dateFrom: ordersFrom, dateTo: new Date(+ordersFrom + 86400000 - 1),
  };
  const adsBySeller = await report.getAdsSellerDaily(query, reportAuth);
  expect(adsBySeller).toEqual([expect.objectContaining({ sellerEmployeeCode: 'J2504', spendAmount: 22579 })]);
  const salesBySeller = await report.getFinanceSellerDaily(query, reportAuth);
  expect(salesBySeller).toEqual([expect.objectContaining({
    sellerEmployeeCode: 'J2504', adSpendAmount: 22579, profitAfterAdsAmount: original.profitBeforeAdsAmount - 22579,
  })]);
});

test('a draft edit invalidates the old preview and disabling cancels unprocessed work', async () => {
  const rule = await mapping.createSkuNormalizeRule({ ...writeable, amazonAdsEffectiveFrom: null }, auth);
  const oldPreview = await mapping.previewSellerMappingActivation(rule.id, auth);
  await mapping.updateSkuNormalizeRule(rule.id, { ordersEffectiveFrom: '2026-12-04' }, auth);
  await expect(mapping.activateSellerMappingRule(rule.id, oldPreview, auth)).rejects.toMatchObject({ statusCode: 409 });
  const preview = await mapping.previewSellerMappingActivation(rule.id, auth);
  await mapping.activateSellerMappingRule(rule.id, preview, auth);
  await mapping.updateSkuNormalizeRule(rule.id, { status: 'INACTIVE' }, auth);
  await drain();
  expect(await mapping.getSellerMappingBackfill(rule.id, auth)).toMatchObject({ status: 'CANCELLED' });
});

test('a retry finishes Finance after the Order SKU is already written', async () => {
  const item = await seedItem(ordersFrom);
  const rule = await mapping.createSkuNormalizeRule({ ...writeable, amazonAdsEffectiveFrom: null }, auth);
  const preview = await mapping.previewSellerMappingActivation(rule.id, auth);
  await mapping.activateSellerMappingRule(rule.id, preview, auth);
  const recalculate = jest.spyOn(finance, 'recalculateOrderItem').mockRejectedValueOnce(new Error('Unavailable'));
  try {
    expect(await backfill.runNextBackfill()).toBe(true);
    expect((await OrderItem.findById(item).lean()).sku).toBe(nextSku);
    expect((await Snapshot.findOne({ orderItemId: item }).lean()).sellerEmployeeCode).toBe('J2605');
    await Job.updateOne({ _id: preview.previewId }, { $set: { availableAt: new Date() } });
    await drain();
    expect((await Snapshot.findOne({ orderItemId: item }).lean()).sellerEmployeeCode).toBe('J2504');
    expect(await mapping.getSellerMappingBackfill(rule.id, auth)).toMatchObject({
      status: 'COMPLETED', ordersProcessed: 1, financeProcessed: 1, adsProcessed: 0,
    });
  } finally {
    recalculate.mockRestore();
  }
});
