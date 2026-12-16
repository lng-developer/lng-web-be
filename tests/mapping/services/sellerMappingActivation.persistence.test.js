const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const mapping = require('../../../src/modules/mapping/services/mappingRule.service');
const { createSkuNormalizeRuleSchema } = require('../../../src/modules/mapping/validators/mappingRule.validator');
const backfill = require('../../../src/modules/mapping/services/sellerMappingBackfill.service');
const finance = require('../../../src/modules/finance/public');
const order = require('../../../src/modules/order/public');
const config = require('../../../src/config');
const Projection = require('../../../src/modules/order/models/orderWorkbenchProjection.model');
const Request = require('../../../src/modules/finance/models/financeRecalculationRequest.model');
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

async function seedItem(orderedAt, marketplaceCode = identity.marketplaceCode, itemFields = {}) {
  const orderId = new mongoose.Types.ObjectId();
  const scope = { ...identity, marketplaceCode, externalOrderId: String(orderId) };
  await Order.collection.insertOne({ _id: orderId, ...scope, orderedAt, createdAt: orderedAt, orderStatus: 'OPEN' });
  const { insertedId } = await OrderItem.collection.insertOne({
    orderId, ...scope, externalItemId: '1', sku: sourceSku, externalData: { payload: 'preserve' },
    price: { itemPriceAmount: 5800, shippingPriceAmount: 200, currency: 'USD' },
    ...itemFields,
  });
  await finance.updateActualVendorCost(String(insertedId), { totalAmount: 1500, currency: 'USD' });
  return insertedId;
}

function seedAds(reportDate, campaignId, spendAmount, campaignName = 'J2605 Test ' + campaignId) {
  return Ads.create({
    ...identity, reportDate, campaignId, campaignName, currency: 'USD',
    spendAmount, sellerEmployeeCode: 'J2605',
  });
}

async function drain() {
  for (let iteration = 0; iteration < 6; iteration += 1) {
    if (!await backfill.runNextBackfill()) return;
  }
  throw new Error('Seller backfill did not settle');
}

test('an ASIN from customization overrides the generic seller once, using the purchase date and original SKU', async () => {
  const asin = 'B0HBBN933R';
  await Rule.create({ ...writeable, ordersEffectiveFrom: null });
  const specific = await Rule.create({ ...writeable, asin, replacementValue: 'J2508' });
  const fields = { sku: nextSku, externalData: { originalSku: sourceSku, payload: 'keep' } };
  const itemId = await seedItem(ordersFrom, identity.marketplaceCode, fields);
  const earlier = await seedItem(new Date(+ordersFrom - 1), identity.marketplaceCode, fields);
  const recalculate = jest.spyOn(finance, 'recalculateOrderItem');
  try {
    await order.updateItemAsin(itemId, asin);
    await order.updateItemAsin(itemId, asin);
    await order.updateItemAsin(earlier, asin);
    const sku = 'J2508-TS1S-123';
    expect(await OrderItem.findById(itemId).lean()).toMatchObject({
      asin, sku, externalData: {
        originalSku: sourceSku, payload: 'keep',
        skuNormalization: { canonicalSku: sku, appliedRuleIds: [String(specific._id)] },
      },
    });
    expect(await Snapshot.findOne({ orderItemId: itemId }).lean()).toMatchObject({ sellerEmployeeCode: 'J2508' });
    expect(await OrderItem.findById(earlier).lean()).toMatchObject({ asin, sku: nextSku });
    expect(recalculate).toHaveBeenCalledTimes(1);
  } finally {
    recalculate.mockRestore();
  }
});

test('a retry repairs Finance after a synchronous failure without changing the SKU again', async () => {
  const asin = 'B0HBBN933R';
  await Rule.create({ ...writeable, asin, replacementValue: 'J2508' });
  const itemId = await seedItem(ordersFrom);
  const recalculate = jest.spyOn(finance, 'recalculateOrderItem').mockRejectedValueOnce(new Error('Unavailable'));
  try {
    await expect(order.updateItemAsin(itemId, asin)).rejects.toThrow('Unavailable');
    const saved = await OrderItem.findById(itemId).lean();
    await order.updateItemAsin(itemId, asin);
    expect(await OrderItem.findById(itemId).lean()).toEqual(saved);
    expect(await Snapshot.findOne({ orderItemId: itemId }).lean()).toMatchObject({ sellerEmployeeCode: 'J2508' });
  } finally {
    recalculate.mockRestore();
  }
});

test('late seller mapping commits the workbench and durable finance request together on retry', async () => {
  const asin = 'B0HBBN933R';
  await Rule.create({ ...writeable, asin, replacementValue: 'J2508' });
  const itemId = await seedItem(ordersFrom);
  const item = await OrderItem.findById(itemId).lean();
  await Projection.create({
    ...identity, orderId: item.orderId, externalOrderId: item.externalOrderId, order: { _id: item.orderId },
    items: [{ orderItemId: itemId, item: { sku: sourceSku }, seller: { employeeCode: 'J2605' } }],
  });
  const durable = config.finance.durableRecalculationEnabled;
  const redis = config.redis.enabled;
  const request = jest.spyOn(finance, 'requestSnapshotRecalculation').mockRejectedValueOnce(new Error('Unavailable'));
  try {
    config.finance.durableRecalculationEnabled = true;
    config.redis.enabled = true;
    await expect(order.updateItemAsin(itemId, asin)).rejects.toThrow('Unavailable');
    expect(await OrderItem.findById(itemId).lean()).toMatchObject({ sku: sourceSku });
    await order.updateItemAsin(itemId, asin);
    expect(await Request.findById(String(itemId)).lean()).toMatchObject({ pending: true });
    expect(await Projection.findOne({ orderId: item.orderId }).lean()).toMatchObject({
      items: [{ item: { asin, sku: 'J2508-TS1S-123', originalSku: sourceSku }, seller: { employeeCode: 'J2508' } }],
    });
  } finally {
    config.finance.durableRecalculationEnabled = durable;
    config.redis.enabled = redis;
    request.mockRestore();
  }
});

test('preview, activate and backfill real Orders, Finance and Ads with independent inclusive cutoffs', async () => {
  const beforeItem = await seedItem(new Date(+ordersFrom - 1));
  const item = await seedItem(ordersFrom);
  const otherItem = await seedItem(ordersFrom, 'AMAZON_CA');
  const beforeAds = await seedAds(new Date(+adsFrom - 86400000), 'keep', 1050);
  const ads = await seedAds(adsFrom, 'move', 22579);
  const oldItem = await OrderItem.findById(beforeItem).lean();
  const oldSnapshot = await Snapshot.findOne({ orderItemId: beforeItem }).lean();
  const original = await Snapshot.findOne({ orderItemId: item }).lean();
  expect(typeof original.profitBeforeAdsAmount).toBe('number');
  const rule = await mapping.createSkuNormalizeRule({ ...writeable, status: 'ACTIVE' }, auth);
  expect(rule.status).toBe('INACTIVE');
  await expect(mapping.updateSkuNormalizeRule(rule.id, { status: 'ACTIVE' }, auth)).rejects.toMatchObject({ statusCode: 409 });
  const restrictedPreview = await mapping.previewSellerMappingActivation(rule.id, { ...auth, permissions: ['MAPPING:WRITE'] });
  expect(restrictedPreview).toMatchObject({ ads: 1, adsSpendByCurrency: [] });
  expect(await backfill.runNextBackfill()).toBe(false);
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
  expect(await Job.countDocuments({ ruleId: rule.id, status: 'PENDING' })).toBe(1);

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

  const reportAuth = { permissions: ['REPORTS:READ'] };
  const query = {
    timeZone: 'Asia/Ho_Chi_Minh',
    ...identity, shopId: String(identity.shopId), dateFrom: ordersFrom, dateTo: new Date(+ordersFrom + 86400000 - 1),
  };
  const adsBySeller = await report.getAdsSellerDaily(query, reportAuth);
  expect(adsBySeller).toEqual([expect.objectContaining({ sellerEmployeeCode: 'J2504', spendAmount: 22579 })]);
  const salesBySeller = await report.getFinanceSellerDaily(query, reportAuth);
  expect(salesBySeller).toEqual([expect.objectContaining({
    sellerEmployeeCode: 'J2504', adSpendAmount: 22579, profitAfterAdsAmount: original.profitBeforeAdsAmount - 22579,
  })]);
});


test('maps three ASINs and their campaigns independently, before the default seller rule', async () => {
  const effectiveDay = '2026-12-12';
  const orderCutoff = new Date('2026-12-11T17:00:00Z');
  const adsCutoff = new Date('2026-12-12T00:00:00Z');
  const assignments = [
    { asin: 'B0H8RRF89J', campaignId: 'A202600012AB34CD', seller: 'J2503', byCampaignId: true },
    { asin: 'B0HBBN933R', campaignId: '100000002', seller: 'J2508' },
    { asin: 'B0HB4SYS43', campaignId: '100000003', seller: 'J2608' },
  ];
  await Rule.create({ ...writeable, status: 'ACTIVE', priority: 1 });
  const earlierItem = await seedItem(new Date(+orderCutoff - 1), undefined, { asin: assignments[0].asin });
  const unrelatedItem = await seedItem(orderCutoff, undefined, {
    asin: 'B012345678',
    sku: nextSku,
    externalData: { originalSku: sourceSku },
  });
  const unrelatedAds = await seedAds(adsCutoff, '100000004', 500, 'J2605-B0HB4SYS43X');
  const ambiguousAds = await seedAds(adsCutoff, '100000005', 250, 'J2605-B0HBBN933R-B0HB4SYS43');
  const secondCampaign = await seedAds(adsCutoff, '100000006', 300, 'J2605-BR-B0HBBN933R Copy 1');
  const earlierAds = await seedAds(new Date(+adsCutoff - 86400000), assignments[0].campaignId, 240);

  for (const { asin, campaignId, seller, byCampaignId } of assignments) {
    const itemId = await seedItem(orderCutoff, undefined, {
      asin,
      sku: nextSku,
      externalData: { originalSku: sourceSku },
    });
    const campaignName = byCampaignId ? 'J2605-Renamed' : 'J2605-ACO-' + asin;
    const ads = await seedAds(adsCutoff, campaignId, 725, campaignName);
    await Ads.updateOne({ _id: ads._id }, { $set: { sellerEmployeeCode: 'J2504' } });
    const payload = {
      ...writeable, asin: asin.toLowerCase(), replacementValue: seller,
      amazonAdsCampaignId: byCampaignId ? campaignId : null,
      ordersEffectiveFrom: effectiveDay, amazonAdsEffectiveFrom: effectiveDay,
    };
    expect(await mapping.findRuleConflicts({ ruleType: 'skuNormalize', rule: payload }, auth))
      .toEqual({ conflicts: [] });
    const rule = await mapping.createSkuNormalizeRule(payload, auth);
    expect(rule).toMatchObject({ asin, amazonAdsCampaignId: payload.amazonAdsCampaignId, status: 'INACTIVE' });
    const preview = await mapping.previewSellerMappingActivation(rule.id, auth);
    expect(preview).toMatchObject({
      orders: 1, finance: 1,
      ...(asin === assignments[1].asin
        ? { ads: 2, adsSpendByCurrency: [{ currency: 'USD', spend: 10.25 }] }
        : { ads: 1, adsSpendByCurrency: [{ currency: 'USD', spend: 7.25 }] }),
    });
    await mapping.activateSellerMappingRule(rule.id, preview, auth);
    await drain();

    const expectedSku = sourceSku.replace('J2605', seller);
    expect(await OrderItem.findById(itemId).lean()).toMatchObject({
      sku: expectedSku, asin, externalData: { originalSku: sourceSku },
    });
    expect(await Snapshot.findOne({ orderItemId: itemId }).lean()).toMatchObject({ sellerEmployeeCode: seller });
    expect(await Ads.findById(ads._id).lean()).toMatchObject({
      campaignId, spendAmount: 725, sellerEmployeeCode: seller,
    });
    expect(await mapping.normalizeSkuForContext(sourceSku, {
      ...identity, asin, orderedAt: orderCutoff,
    })).toMatchObject({ canonicalSku: expectedSku });
    expect(await mapping.normalizeAmazonAdsSellerRows([{
      campaignId, campaignName, sellerEmployeeCode: 'J2605', reportDate: adsCutoff,
    }], identity)).toEqual([expect.objectContaining({ sellerEmployeeCode: seller })]);
  }

  expect(await mapping.normalizeSkuForContext(sourceSku, {
    ...identity, asin: 'B012345678', orderedAt: orderCutoff,
  })).toMatchObject({ canonicalSku: nextSku });
  expect(await mapping.normalizeAmazonAdsSellerRows([{
    campaignId: '100000004', sellerEmployeeCode: 'J2605', reportDate: adsCutoff,
  }], identity)).toEqual([expect.objectContaining({ sellerEmployeeCode: 'J2504' })]);
  expect(await OrderItem.findById(earlierItem).lean()).toMatchObject({ sku: sourceSku });
  const unmapped = await OrderItem.findById(unrelatedItem).lean();
  expect(unmapped).toMatchObject({ sku: nextSku, externalData: { originalSku: sourceSku } });
  expect(unmapped.externalData.sellerMapping).toBeUndefined();
  expect(await Ads.findById(secondCampaign._id).lean()).toMatchObject({
    sellerEmployeeCode: 'J2508', spendAmount: 300,
  });
  for (const row of [earlierAds, unrelatedAds, ambiguousAds]) {
    expect(await Ads.findById(row._id).lean()).toMatchObject({ sellerEmployeeCode: 'J2605' });
  }
});

test('accepts Amazon alphanumeric Campaign IDs as strings in the rule API', () => {
  const campaignId = 'A202600012AB34CD';
  const { error, value } = createSkuNormalizeRuleSchema.validate({
    ...writeable, shopId: String(identity.shopId), asin: 'b0h8rrf89j', amazonAdsCampaignId: campaignId,
  });
  expect(error).toBeUndefined();
  expect(value).toMatchObject({ asin: 'B0H8RRF89J', amazonAdsCampaignId: campaignId });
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
