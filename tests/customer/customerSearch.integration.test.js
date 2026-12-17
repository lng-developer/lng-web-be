const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Customer = require('../../src/modules/customer/models/customer.model');
const service = require('../../src/modules/customer/services/customer.service');

let server;
const shopId = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const auth = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['CUSTOMERS:READ'] }] };
const batchSearch = { field: 'customer', values: ['Ada [QA]', 'B-2', 'Hidden', 'Nope'] };
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  await Customer.collection.insertMany([
    { name: 'Ada [QA]', shops: [{ shopId }], lastOrderAt: new Date('2020-01-01') },
    { name: 'Ben', externalBuyerId: 'B-2', shops: [{ shopId }], lastOrderAt: new Date('2022-01-01') },
    { name: 'Hidden', shops: [{ shopId: other }] },
    { name: 'Ada [QA] II', shops: [{ shopId }] },
  ]);
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('customer list, summary and export share shop access, exact matches and date overrides', async () => {
  const query = { batchSearch, limit: 1 };
  const page = await service.listCustomers(query, auth);
  expect(page).toMatchObject({ total: 2, batchMatched: ['Ada [QA]', 'B-2'] });
  expect(page.items).toHaveLength(1);
  expect(await service.getSummary(query, auth)).toMatchObject({ total: 2 });
  expect(await service.listCustomers({ ...query, orderedFrom: new Date('2021-01-01') }, auth))
    .toMatchObject({ total: 1, batchMatched: ['B-2'] });
  expect(await service.listCustomers({ ...query, shopId: String(other) }, auth))
    .toMatchObject({ total: 0, batchMatched: [] });
  const csv = await service.exportCustomersCsv({ batchSearch }, auth);
  expect(csv).toContain('Ben');
  expect(csv).not.toContain('Hidden');
  expect(csv).not.toContain('II');
});
