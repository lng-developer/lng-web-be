const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const service = require('../../src/modules/finance/services/financeImport.service');

const oid = () => new mongoose.Types.ObjectId();
const shopId = oid();
const orderId = oid();
const orderItemId = oid();
const auth = { permissions: ['FINANCE:READ'] };
let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoCreate: false, autoIndex: false });
  await Item.collection.insertOne({ _id: orderItemId, orderId, shopId, sku: 'old-SKU' });
  const common = { postedAt: new Date('2020-01-01'), shopId, externalOrderId: '123-R1' };
  await Ledger.collection.insertMany([
    { ...common, orderId, orderItemId }, { ...common, orderId, orderItemId: oid() },
    { ...common, orderId, orderItemId: null }, { ...common, externalOrderId: '123' },
    { ...common, externalOrderId: 'hidden', shopId: oid() },
  ]);
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
}, 30000);

test('scopes batch matches across pages including unlinked historical transactions', async () => {
  const batchSearch = { field: 'orderId', values: ['123-R1', 'hidden', '123', 'missing'] };
  const query = { shopId: String(shopId), page: 2, limit: 1, batchSearch };
  const rows = await service.listImportedData('transactions', query, auth);
  expect(rows).toMatchObject({ total: 4, batchMatched: ['123-R1', '123'] });
  expect(rows.items).toHaveLength(1);
  await expect(service.listImportedData('transactions', { ...query, dateFrom: '2025-01-01' }, auth))
    .resolves.toMatchObject({ total: 0, batchMatched: [] });
});

test('SKU includes its order-level transaction and excludes the other item', async () => {
  const batchSearch = { field: 'sku', values: ['old-SKU'] };
  await expect(service.listImportedData('transactions', { batchSearch }, auth))
    .resolves.toMatchObject({ total: 2, batchMatched: ['old-SKU'] });
});
