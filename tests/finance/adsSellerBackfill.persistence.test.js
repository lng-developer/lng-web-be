const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const financePublic = require('../../src/modules/finance/public');
const AdsSpendDaily = require('../../src/modules/finance/models/adsSpendDaily.model');
const financeImportRepository = require('../../src/modules/finance/repositories/financeImport.repository');

const from = new Date('2026-11-26T00:00:00.000Z');
const sourceSeller = 'J2609';
const nextSeller = 'J2504';
const scope = { shopId: new mongoose.Types.ObjectId(), marketplaceCode: 'US' };
const ruleId = String(new mongoose.Types.ObjectId());
const jobId = String(new mongoose.Types.ObjectId());

let database;
jest.setTimeout(120000);
beforeAll(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri('ads_seller_backfill_test'));
  await AdsSpendDaily.init();
});
afterAll(async () => { await mongoose.disconnect(); await database?.stop(); });
beforeEach(async () => { await AdsSpendDaily.deleteMany({}); });

function createRow(campaignId, overrides = {}) {
  return AdsSpendDaily.create({
    ...scope,
    salesChannelCode: 'AMAZON',
    reportDate: from,
    campaignId,
    campaignName: `${sourceSeller}-${campaignId}`,
    sellerEmployeeCode: sourceSeller,
    sellerAttributionSource: 'CAMPAIGN_NAME',
    currency: 'USD',
    spendAmount: 2828,
    attributedSalesAmount: 5800,
    rawReference: { importKey: 'ads:12' },
    ...overrides,
  });
}

test('pages campaign-day rows at the inclusive UTC cutoff and preserves the original attribution', async () => {
  await createRow('before', { reportDate: new Date(from.getTime() - 1) });
  const eligible = await createRow('at-cutoff');
  const previouslyMapped = await createRow('old-mapping', { sellerEmployeeCode: 'J2522' });
  const portfolio = await createRow('portfolio', {
    campaignName: 'Clean campaign', portfolioName: `${sourceSeller} portfolio`, sellerEmployeeCode: 'J2522',
  });
  await createRow('other-market', { marketplaceCode: 'CA' });
  await createRow('other-shop', { shopId: new mongoose.Types.ObjectId() });
  await createRow('etsy', { salesChannelCode: 'ETSY' });
  await createRow('other-employee', {
    campaignName: 'Gift for J2666', portfolioName: `${sourceSeller} portfolio`, sellerEmployeeCode: 'J2666',
  });

  const query = { sourceCodes: [sourceSeller], from, scope };
  const first = await financePublic.pageSellerBackfillAds({ ...query, limit: 1 });
  expect(first).toMatchObject([{ _id: eligible._id, originalSellerEmployeeCode: sourceSeller, spendAmount: 2828 }]);
  const rest = await financePublic.pageSellerBackfillAds({ ...query, afterId: first[0]._id, limit: 20 });
  expect(rest).toMatchObject([
    { _id: previouslyMapped._id, sellerEmployeeCode: 'J2522', originalSellerEmployeeCode: sourceSeller },
    { _id: portfolio._id, sellerEmployeeCode: 'J2522', originalSellerEmployeeCode: sourceSeller },
  ]);
});

test('changes only seller attribution, rejects stale or out-of-scope writes, and resumes the same job', async () => {
  const old = await createRow('old', { reportDate: new Date(from.getTime() - 1) });
  const target = await createRow('target', { campaignName: 'Uncoded target' });
  const params = { from, scope, expectedSeller: sourceSeller, nextSeller, ruleId, jobId };

  await expect(financePublic.applySellerBackfillAds({ ...params, id: old._id })).resolves.toBe(false);
  await expect(financePublic.applySellerBackfillAds({ ...params, id: target._id, expectedSeller: 'J2522' })).resolves.toBe(false);
  await expect(financePublic.applySellerBackfillAds({ ...params, id: target._id, expectedSeller: undefined })).resolves.toBe(false);
  await expect(financePublic.applySellerBackfillAds({ ...params, id: target._id, scope: { marketplaceCode: 'CA' } })).resolves.toBe(false);
  await expect(financePublic.applySellerBackfillAds({ ...params, id: target._id })).resolves.toBe(true);
  await expect(financePublic.applySellerBackfillAds({ ...params, id: target._id })).resolves.toBe(true);
  const changed = await AdsSpendDaily.findById(target._id).lean();
  expect(changed).toMatchObject({
    ...target.toObject(),
    sellerEmployeeCode: nextSeller,
    sellerMappingBackfill: { jobId, ruleId, sourceSeller },
  });
  const resumed = await financePublic.pageSellerBackfillAds({ sourceCodes: [sourceSeller], from, scope, jobId });
  expect(resumed).toMatchObject([{ _id: target._id, originalSellerEmployeeCode: sourceSeller }]);

  await financeImportRepository.upsertAdsSpend({
    ...scope, salesChannelCode: 'AMAZON', reportDate: from,
    campaignId: target.campaignId, campaignName: 'J2522-Updated target', sellerEmployeeCode: 'J2522',
    spendAmount: 100,
  });
  const reimported = await AdsSpendDaily.findById(target._id).lean();
  expect(reimported).toMatchObject({ sellerEmployeeCode: 'J2522', spendAmount: 100, sellerMappingBackfill: null });
  await expect(financePublic.pageSellerBackfillAds({ sourceCodes: [sourceSeller], from, scope, jobId })).resolves.toEqual([]);
});
