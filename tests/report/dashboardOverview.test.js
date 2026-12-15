const request = require('supertest');
const express = require('express');
let mockAuth;
jest.mock('../../src/modules/auth/public', () => ({
  ...jest.requireActual('../../src/modules/auth/middlewares/authorization'),
  ...jest.requireActual('../../src/modules/auth/services/sellerAccess.service'),
  authenticate(req, res, next) { req.auth = mockAuth; next(); },
}));
jest.mock('../../src/modules/order/public', () => ({ getOrderSummary: jest.fn() }));
jest.mock('../../src/modules/catalog/public', () => ({ getListingSummary: jest.fn() }));
jest.mock('../../src/modules/finance/public', () => ({
  getMonthlyRevenueTarget: jest.fn(), summarizeDailyProfit: jest.fn(), summarizeSellerRanking: jest.fn(),
}));
jest.mock('../../src/modules/hr/public', () => ({ getEmployeeProfileByAccountId: jest.fn(), listEmployeeProfilesByEmployeeCodes: jest.fn() }));
jest.mock('../../src/modules/organization/public', () => ({}));
jest.mock('../../src/modules/production/public', () => ({}));
jest.mock('../../src/modules/shipment/public', () => ({}));
jest.mock('../../src/modules/shop/public', () => ({}));
jest.mock('../../src/modules/vendorSubmission/public', () => ({}));
const finance = require('../../src/modules/finance/public');
const order = require('../../src/modules/order/public');
const catalog = require('../../src/modules/catalog/public');
const hr = require('../../src/modules/hr/public');
const config = require('../../src/config');
const redis = require('../../src/config/redis');
const app = express();
app.use('/api/dashboard', require('../../src/modules/report').dashboardRouter);
app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).end());
const range = {
  dateFrom: '2026-11-30T17:00:00Z', dateTo: '2026-12-15T16:59:59.999Z',
  previousDateFrom: '2026-11-15T17:00:00Z', previousDateTo: '2026-11-30T16:59:59.999Z',
  financeDateFrom: '2026-10-31T17:00:00Z', timeZone: 'Asia/Ho_Chi_Minh', month: '2026-12',
};
const read = (query = range) => request(app).get('/api/dashboard/overview').query(query);
beforeEach(() => {
  jest.clearAllMocks();
  mockAuth = { accountId: 'a', permissions: ['ORDERS:READ', 'REPORTS:READ', 'CATALOG:READ'] };
  finance.getMonthlyRevenueTarget.mockResolvedValue({ targetAmount: 10, canEdit: false });
  finance.summarizeDailyProfit.mockResolvedValue([{ revenueAmount: 0, knownCostAmount: 320, missingCostCount: 1 }]);
  finance.summarizeSellerRanking.mockResolvedValue([{ sellerEmployeeCode: 'J1', revenueAmount: 50 }]);
  hr.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([{ employeeCode: 'J1', avatarUrl: 'asset' }]);
  order.getOrderSummary.mockResolvedValue({ tabCounts: { ALL: 2 } });
  catalog.getListingSummary.mockResolvedValue({ total: 6 });
});
test('returns each dashboard section once with independent comparison and MTD windows', async () => {
  const { body } = await read().expect(200);
  expect(body.data).toMatchObject({
    orderSummary: { tabCounts: { ALL: 2 } }, previousOrderSummary: { tabCounts: { ALL: 2 } },
    listingSummary: { total: 6 }, monthlyTarget: { targetAmount: 10, canEdit: false },
    dailyProfit: [{ revenueAmount: 0, knownCostAmount: 320, missingCostCount: 1 }],
    sellerRanking: [{ revenueAmount: 50, sellerAvatarUrl: 'asset' }], unavailable: [],
  });
  expect(order.getOrderSummary).toHaveBeenCalledTimes(2);
  expect(finance.summarizeDailyProfit.mock.calls[0][0].dateFrom).toEqual(new Date(range.financeDateFrom));
  expect(finance.summarizeSellerRanking.mock.calls[0][0].rankingCompareFrom).toEqual(new Date(range.previousDateFrom));
});
test('denies inactive grants and skips forbidden fields even after a global request', async () => {
  await read().expect(200);
  mockAuth.permissions = ['CATALOG:WRITE'];
  mockAuth.scopes = [{ validUntil: '2020-01-01', permissions: ['REPORTS:READ'] }];
  const { body } = await read().expect(200);
  expect(Object.keys(body.data).sort()).toEqual(['asOf', 'listingSummary', 'unavailable']);
  expect(finance.summarizeDailyProfit).toHaveBeenCalledTimes(1);
  mockAuth.permissions = [];
  await read().expect(403);
});
test('keeps personal sellers scoped even with global reports permission', async () => {
  mockAuth.roles = ['SALES'];
  const { body } = await read().expect(200);
  expect(body.data.monthlyTarget).toBeUndefined();
  expect(finance.summarizeSellerRanking.mock.calls[0][0].accessOr).toEqual([{ sellerAccountId: 'a' }]);
});
test('partial failure remains distinguishable from a zero and invalid periods are rejected', async () => {
  catalog.getListingSummary.mockRejectedValueOnce(new Error('offline'));
  const { body } = await read().expect(200);
  expect(body.data.unavailable).toEqual(['listingSummary']);
  expect(body.data.listingSummary).toBeUndefined();
  expect(body.data.orderSummary.tabCounts.ALL).toBe(2);
  await read({ ...range, previousDateFrom: range.dateTo }).expect(400);
  await read({ ...range, previousDateTo: '2026-11-24T16:59:59.999Z' }).expect(400);
  await read({ ...range, financeDateFrom: range.dateFrom }).expect(400);
});
test('coalesces global finance requests and never replays them to a restricted account', async () => {
  const cache = new Map();
  const client = {
    status: 'ready', get: async key => cache.get(key),
    set: async (key, value) => cache.set(key, value),
  };
  jest.spyOn(redis, 'getRedisClient').mockReturnValue(client);
  config.redis.enabled = true;
  await Promise.all([read().expect(200), read().expect(200)]);
  expect(finance.summarizeDailyProfit).toHaveBeenCalledTimes(1);
  expect(finance.getMonthlyRevenueTarget).toHaveBeenCalledTimes(2);
  await read({ ...range, salesChannelCode: 'CUSTOM' }).expect(200);
  expect(finance.summarizeDailyProfit).toHaveBeenCalledTimes(2);
  mockAuth.roles = ['SALES'];
  await read().expect(200);
  expect(finance.summarizeDailyProfit).toHaveBeenCalledTimes(3);
  jest.restoreAllMocks();
});
