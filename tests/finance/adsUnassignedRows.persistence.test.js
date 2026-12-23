const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const ShopRows = require('../../src/modules/finance/models/adsUnassignedRow.model');
const SellerRows = require('../../src/modules/finance/models/adsSpendDaily.model');
const controller = require('../../src/modules/finance/controllers/adsUnassignedRow.controller');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoCreate: false, autoIndex: false });
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

test('Ads returns one continuous page sequence across shop and seller rows', async () => {
  const row = (campaignId) => ({
    advertiserAccountId: 'account', campaignId, reportDate: new Date(0), createdAt: new Date(0),
  });
  await ShopRows.collection.insertMany(['a', 'b', 'c'].map(id => ({ ...row(id), status: 'PENDING' })));
  await SellerRows.collection.insertMany(['d', 'e', 'f', 'other'].map(id => ({
    ...row(id), sellerAttributionSource: 'UNASSIGNED', advertiserAccountId: id === 'other' ? 'elsewhere' : 'account',
  })));

  const auth = { permissions: ['FINANCE:READ'] };
  const campaigns = [];
  for (const page of [1, 2, 3, 4]) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.list({ query: { advertiserAccountId: 'account', page, limit: 2 }, auth }, res);
    expect(res.status).toHaveBeenCalledWith(200);
    const { data } = res.json.mock.calls[0][0];
    expect(data.pagination).toEqual({ page, limit: 2, total: 6 });
    expect(data.items).toHaveLength(page === 4 ? 0 : 2);
    campaigns.push(...data.items.map(item => item.campaignId));
  }
  expect(campaigns).toEqual(['c', 'b', 'a', 'f', 'e', 'd']);
});
