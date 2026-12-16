const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const config = require('../../src/config');
const finance = require('../../src/modules/finance/public');
const hr = require('../../src/modules/hr/public');
const dashboard = require('../../src/modules/report/services/dashboard.service');
const report = require('../../src/modules/report/services/report.service');
const Snapshot = require('../../src/modules/finance/models/financeSnapshot.model');
const Ads = require('../../src/modules/finance/models/adsSpendDaily.model');
const Order = require('../../src/modules/order/models/order.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const { ObjectId } = mongoose.Types;
const auth = { permissions: ['REPORTS:READ'], accountId: String(new ObjectId()) };
const shopId = new ObjectId();
const now = new Date();
const base = { currency: 'USD', salesChannelCode: 'AMAZON', marketplaceCode: 'US', shopId, updatedAt: now };
const range = {
  timeZone: 'America/Los_Angeles',
  dateFrom: new Date('2026-03-08T08:00:00Z'), dateTo: new Date('2026-03-09T06:59:59.999Z'),
  previousDateFrom: new Date('2026-03-07T08:00:00Z'), previousDateTo: new Date('2026-03-08T07:59:59.999Z'),
};
let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  config.dashboardProjectionMode = 'read';
  jest.spyOn(hr, 'getEmployeeProfileByEmployeeCode').mockResolvedValue(null);
  jest.spyOn(hr, 'listEmployeeProfilesByEmployeeCodes').mockResolvedValue([]);
  for (const [when, revenue, seller] of [
    [range.previousDateFrom, 0, 'J1'], [range.dateFrom, 1200, 'J1'], [range.dateTo, 400, 'J2'],
    [new Date('2026-03-09T07:00:00Z'), 9000, 'J1'],
  ]) {
    const orderId = new ObjectId();
    const orderItemId = new ObjectId();
    await Order.collection.insertOne({ _id: orderId, orderedAt: when, updatedAt: now });
    await Item.collection.insertOne({ ...base, _id: orderItemId, orderId, sku: seller + '-test' });
    await Snapshot.collection.insertOne({
      ...base, orderedAt: when, sellerEmployeeCode: seller, customerPaidAmount: revenue, orderId, orderItemId,
      totalCostAmount: 100, grossProfitAmount: revenue - 100,
    });
    if (revenue === 1200) await Item.collection.insertOne({ ...base, orderId, sku: 'J1-extra', price: { currency: 'USD' } });
  }
  await Ads.collection.insertOne({ ...base, reportDate: new Date('2026-03-08'), spendAmount: 75 });
}, 60000);
afterAll(async () => {
  jest.restoreAllMocks();
  await mongoose.disconnect();
  await mongo?.stop();
});
test('stores complete DST days, reuses them and rebuilds only the day with late Ads', async () => {
  const daily = await report.getFinanceDailyProfit({
    dateFrom: range.previousDateFrom, dateTo: range.dateTo, timeZone: range.timeZone, dateBasis: 'ORDERED_AT',
  }, auth);
  const ranking = await report.getFinanceBySeller({
    dateFrom: range.dateFrom, dateTo: range.dateTo, rankingCompareFrom: range.previousDateFrom,
    timeZone: range.timeZone, dateBasis: 'ORDERED_AT', includeSellerAvatars: true,
  }, auth);
  const data = await dashboard.getOverview(range, auth);
  expect(data.unavailable).toEqual([]);
  expect(data.dailyProfit).toEqual(daily);
  expect(data.sellerRanking).toEqual(ranking);
  expect(data.sellerRanking[0]).toMatchObject({ itemCount: 2, revenueAmount: 1200, previousRevenueAmount: 0 });
  expect(data.sellerRanking[1].previousRevenueAmount).toBeNull();
  const collection = mongoose.connection.collection('dashboarddailies');
  expect(await collection.countDocuments()).toBe(2);
  const older = await collection.findOne({ date: '2026-03-07' });
  const live = jest.spyOn(finance, 'dashboardDays');
  const next = await dashboard.getOverview({ ...range, salesChannelCode: 'AMAZON' }, auth);
  expect(next.dailyProfit).toEqual(daily);
  expect(live).not.toHaveBeenCalled();
  await Ads.collection.updateOne({}, { $set: { spendAmount: 99, updatedAt: new Date(now.getTime() + 1000) } });
  const changed = await dashboard.getOverview(range, auth);
  expect(changed.dailyProfit.find(row => row.date === '2026-03-08').adSpendAmount).toBe(99);
  expect(await collection.findOne({ date: '2026-03-07' })).toEqual(older);
  config.dashboardProjectionMode = 'shadow';
  const shadow = jest.spyOn(require('../../src/modules/report/services/dashboardProjection.service'), 'readProjection')
    .mockResolvedValueOnce({ dailyProfit: [], sellerRanking: [] });
  const compared = await dashboard.getOverview(range, auth);
  expect(compared.dailyProfit).toEqual(changed.dailyProfit);
  expect(shadow).toHaveBeenCalledTimes(1);
  config.dashboardProjectionMode = 'read';
  shadow.mockRejectedValueOnce(new Error('projection offline'));
  expect((await dashboard.getOverview(range, auth)).dailyProfit).toEqual(changed.dailyProfit);
  const privateView = await dashboard.getOverview(range, {
    accountId: auth.accountId, scopes: [{ scopeType: 'shop', scopeId: String(new ObjectId()), permissions: ['REPORTS:READ'] }],
  });
  expect(privateView).toMatchObject({ dailyProfit: [], sellerRanking: [], unavailable: [] });
}, 30000);
