const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const AdsSpendDaily = require('../../src/modules/finance/models/adsSpendDaily.model');
const repository = require('../../src/modules/finance/repositories/financeImport.repository');
const { ensureAdsCampaignIdentityIndex } = require('../../tools/scripts/maintenance/ensureAdsCampaignIdentityIndex');

let database;
jest.setTimeout(120000);
beforeAll(async () => {
  database = await MongoMemoryServer.create();
  await mongoose.connect(database.getUri('ads_identity_test'));
  await AdsSpendDaily.init();
});
afterAll(async () => { await mongoose.disconnect(); await database?.stop(); });
beforeEach(async () => { await AdsSpendDaily.deleteMany({}); });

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
