const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const AdsSpendDaily = require('../../src/modules/finance/models/adsSpendDaily.model');
const repository = require('../../src/modules/finance/repositories/financeImport.repository');
const { importAds } = require('../../src/modules/finance/services/financeImport.service');
const mappingRuleService = require('../../src/modules/mapping/services/mappingRule.service');
const { ensureAdsCampaignIdentityIndex } = require('../../tools/scripts/maintenance/ensureAdsCampaignIdentityIndex');

let database;
jest.setTimeout(120000);
beforeAll(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri('ads_identity_test'));
  await AdsSpendDaily.init();
});
afterAll(async () => { await mongoose.disconnect(); await database?.stop(); });
beforeEach(async () => {
  await AdsSpendDaily.deleteMany({});
  await mongoose.connection.collection('mappingskunormalizerules').deleteMany({});
});

const row = () => ({
  shopId: new mongoose.Types.ObjectId(), salesChannelCode: 'AMAZON', marketplaceCode: 'US',
  reportDate: new Date('2026-11-08'), campaignName: 'J2608-old-name', campaignId: '12345678901234567890',
  sellerEmployeeCode: 'J2608', spendAmount: 1863,
});

test('renaming a campaign replaces its daily spend instead of adding a second row', async () => {
  const original = row();
  await repository.upsertAdsSpend(original);
  await repository.upsertAdsSpend({ ...original, campaignName: 'J2608-ALLnurse', spendAmount: 1700 });
  const rows = await AdsSpendDaily.find({}).lean();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ campaignName: 'J2608-ALLnurse', spendAmount: 1700 });
});

test('upgrades a matching name-only row and preserves zero-spend corrections', async () => {
  const original = row();
  const legacy = await repository.upsertAdsSpend({ ...original, campaignId: null });
  const upgraded = await repository.upsertAdsSpend(original);
  expect(String(upgraded._id)).toBe(String(legacy._id));
  await repository.upsertAdsSpend({ ...original, campaignName: 'Renamed', spendAmount: 0 });
  expect(await AdsSpendDaily.countDocuments()).toBe(1);
  expect((await AdsSpendDaily.findOne({}).lean()).spendAmount).toBe(0);
});

test('a legacy import cannot erase an established campaign ID', async () => {
  const original = row();
  await repository.upsertAdsSpend(original);
  await expect(repository.upsertAdsSpend({ ...original, campaignId: null, spendAmount: 9999 })).rejects.toMatchObject({ code: 11000 });
  expect((await AdsSpendDaily.findOne({}).lean()).campaignId).toBe(original.campaignId);
});

test('parallel reimports keep one campaign-day row', async () => {
  const original = row();
  await Promise.all(Array.from({ length: 5 }, () => repository.upsertAdsSpend(original)));
  expect(await AdsSpendDaily.countDocuments()).toBe(1);
});

test('Amazon Ads reimports use configured seller rules from each reporting date', async () => {
  const context = {
    shopId: String(new mongoose.Types.ObjectId()),
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'US',
    dryRun: false,
  };
  const csv = [
    'Date,Campaign ID,Campaign Name,Portfolio Name,Spend',
    '2026-11-25,original,J2609-campaign,,11.93',
    '2026-11-26,original,J2609-campaign,,9.40',
    '2026-11-26,other,J2608-campaign,J2609-portfolio,1.50',
    '2026-11-27,portfolio,Gift campaign,J2609-portfolio,3.00',
    '2026-11-28,another,J2666-campaign,,4.75',
  ].join('\n');
  const auth = { permissions: ['FINANCE:WRITE'] };
  const mappingAuth = { permissions: ['MAPPING:WRITE'] };
  const activate = async (ruleId) => {
    const { previewId } = await mappingRuleService.previewSellerMappingActivation(ruleId, mappingAuth);
    await mappingRuleService.activateSellerMappingRule(ruleId, { previewId }, mappingAuth);
  };
  const rule = await mappingRuleService.createSkuNormalizeRule({
    patternType: 'SEGMENT', segmentRole: 'EMPLOYEE', segmentIndex: 0,
    appliesWhenValues: ['J2609'], outputAction: 'REPLACE_SEGMENT', replacementValue: 'J2504',
    ordersEffectiveFrom: '2026-11-26',
  }, mappingAuth);

  await importAds(csv, { ...context, sourceRef: 'initial.csv' }, auth);
  const unconfigured = await AdsSpendDaily.findOne({
    campaignId: 'original', reportDate: new Date('2026-11-26'),
  }).lean();
  expect(unconfigured.sellerEmployeeCode).toBe('J2609');
  await expect(mappingRuleService.updateSkuNormalizeRule(rule.id, {
    segmentIndex: 1, amazonAdsEffectiveFrom: '2026-11-26',
  }, mappingAuth)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(mappingRuleService.updateSkuNormalizeRule(rule.id, {
    amazonAdsEffectiveFrom: '2026-11-26',
  }, mappingAuth)).resolves.toMatchObject({ amazonAdsEffectiveFrom: '2026-11-26' });
  await activate(rule.id);
  const scopedRule = await mappingRuleService.createSkuNormalizeRule({
    shopId: context.shopId, marketplaceCode: 'US',
    patternType: 'SEGMENT', segmentRole: 'EMPLOYEE', segmentIndex: 0,
    appliesWhenValues: ['J2666'], outputAction: 'REPLACE_SEGMENT', replacementValue: 'J2777',
    ordersEffectiveFrom: '2026-11-28',
    amazonAdsEffectiveFrom: '2026-11-28',
  }, mappingAuth);
  await activate(scopedRule.id);
  await importAds(csv.replace('9.40', '10.40'), { ...context, sourceRef: 'refresh.csv' }, auth);
  const amazon = await AdsSpendDaily.find({ salesChannelCode: 'AMAZON' })
    .sort({ reportDate: 1, campaignId: 1 }).lean();

  expect(amazon).toMatchObject([
    { reportDate: new Date('2026-11-25'), campaignId: 'original', sellerEmployeeCode: 'J2609', spendAmount: 1193 },
    {
      reportDate: new Date('2026-11-26'), campaignId: 'original', campaignName: 'J2609-campaign',
      _id: unconfigured._id, sellerEmployeeCode: 'J2504', sellerAttributionSource: 'CAMPAIGN_NAME', spendAmount: 1040,
    },
    { campaignId: 'other', sellerEmployeeCode: 'J2608' },
    { campaignId: 'portfolio', sellerEmployeeCode: 'J2504', sellerAttributionSource: 'PORTFOLIO_NAME' },
    { campaignId: 'another', sellerEmployeeCode: 'J2777', spendAmount: 475 },
  ]);

  await importAds(csv, { ...context, salesChannelCode: 'ETSY', sourceRef: 'etsy.csv' }, auth);
  const etsy = await AdsSpendDaily.findOne({
    salesChannelCode: 'ETSY', campaignId: 'original', reportDate: new Date('2026-11-26'),
  }).lean();
  expect(etsy.sellerEmployeeCode).toBe('J2609');
});

test('rechecks seller attribution when activation overlaps an Ads import', async () => {
  const shopId = String(new mongoose.Types.ObjectId());
  const context = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', dryRun: false };
  const mappingAuth = { permissions: ['MAPPING:WRITE'] };
  const rule = await mappingRuleService.createSkuNormalizeRule({
    shopId, patternType: 'SEGMENT', segmentRole: 'EMPLOYEE', segmentIndex: 0,
    appliesWhenValues: ['J2605'], outputAction: 'REPLACE_SEGMENT', replacementValue: 'J2504',
    ordersEffectiveFrom: '2026-12-03', amazonAdsEffectiveFrom: '2026-12-03',
  }, mappingAuth);
  const preview = await mappingRuleService.previewSellerMappingActivation(rule.id, mappingAuth);
  const save = repository.upsertAdsSpend;
  const spy = jest.spyOn(repository, 'upsertAdsSpend').mockImplementationOnce(async (payload) => {
    await mappingRuleService.activateSellerMappingRule(rule.id, preview, mappingAuth);
    expect(payload.sellerEmployeeCode).toBe('J2605');
    return save(payload);
  });
  try {
    const csv = 'Date,Campaign ID,Campaign Name,Spend\n2026-12-03,overlap,J2605 Campaign,225.79';
    const summary = await importAds(csv, context, { permissions: ['FINANCE:WRITE'] });
    expect(summary.errors).toEqual([]);
    expect(await AdsSpendDaily.findOne({ campaignId: 'overlap' }).lean()).toMatchObject({
      sellerEmployeeCode: 'J2504', spendAmount: 22579,
    });
  } finally {
    spy.mockRestore();
  }
});

test('does not overwrite a different identified campaign with the same name', async () => {
  const original = row();
  await repository.upsertAdsSpend(original);
  await expect(repository.upsertAdsSpend({ ...original, campaignId: 'different-id' })).rejects.toMatchObject({ code: 11000 });
  expect(await AdsSpendDaily.countDocuments()).toBe(1);
});

test('separates shops and dates for the same campaign ID', async () => {
  const original = row();
  await repository.upsertAdsSpend(original);
  await repository.upsertAdsSpend({ ...original, shopId: new mongoose.Types.ObjectId() });
  await repository.upsertAdsSpend({ ...original, reportDate: new Date('2026-11-09') });
  expect(await AdsSpendDaily.countDocuments()).toBe(3);
});

test('index preflight is read-only and index installation is idempotent', async () => {
  await AdsSpendDaily.collection.dropIndex('ads_campaign_identity');
  expect(await ensureAdsCampaignIdentityIndex()).toMatchObject({ apply: false, duplicateGroups: 0 });
  expect((await AdsSpendDaily.collection.indexes()).some((index) => index.name === 'ads_campaign_identity')).toBe(false);
  await ensureAdsCampaignIdentityIndex({ apply: true });
  await ensureAdsCampaignIdentityIndex({ apply: true });
  expect((await AdsSpendDaily.collection.indexes()).some((index) => index.name === 'ads_campaign_identity')).toBe(true);
});

test('reconcileMissingAdsSpendToZero zeroes omitted campaigns for the target date without touching other dates', async () => {
  const base = row();
  await repository.upsertAdsSpend({ ...base, campaignId: 'c1', campaignName: 'J2608-c1', spendAmount: 1500 });
  await repository.upsertAdsSpend({ ...base, campaignId: 'c2', campaignName: 'J2608-c2', spendAmount: 800 });
  await repository.upsertAdsSpend({ ...base, reportDate: new Date('2026-11-09'), campaignId: 'c2', campaignName: 'J2608-c2', spendAmount: 900 });

  const modified = await repository.reconcileMissingAdsSpendToZero({
    shopId: base.shopId,
    salesChannelCode: base.salesChannelCode,
    marketplaceCode: base.marketplaceCode,
    reportDate: base.reportDate,
    presentCampaignIds: ['c1'],
    sourceRef: 'ads-report-2026-11-08',
  });
  expect(modified).toBe(1);

  const c1 = await AdsSpendDaily.findOne({ campaignId: 'c1', reportDate: base.reportDate }).lean();
  const c2 = await AdsSpendDaily.findOne({ campaignId: 'c2', reportDate: base.reportDate }).lean();
  const c2NextDay = await AdsSpendDaily.findOne({ campaignId: 'c2', reportDate: new Date('2026-11-09') }).lean();
  expect(c1.spendAmount).toBe(1500);
  expect(c2.spendAmount).toBe(0);
  expect(c2NextDay.spendAmount).toBe(900);

  const zeroedAll = await repository.reconcileMissingAdsSpendToZero({
    shopId: base.shopId,
    salesChannelCode: base.salesChannelCode,
    marketplaceCode: base.marketplaceCode,
    reportDate: base.reportDate,
    presentCampaignIds: [],
    sourceRef: 'ads-report-2026-11-08',
  });
  expect(zeroedAll).toBe(1);
  expect((await AdsSpendDaily.findOne({ campaignId: 'c1', reportDate: base.reportDate }).lean()).spendAmount).toBe(0);
});
