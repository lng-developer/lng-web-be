const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Projection = require('../../../src/modules/order/models/orderWorkbenchProjection.model');
const repository = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('checks current contents, scope and order before reusing rows, including legacy same-timestamp writes', async () => {
  const shopId = new mongoose.Types.ObjectId();
  const otherShop = new mongoose.Types.ObjectId();
  const date = new Date();
  const row = { shopId, orderedAt: date, updatedAt: date, order: { status: 'OPEN', privateDetail: 'detail' }, items: [] };
  const { insertedId } = await Projection.collection.insertOne({ ...row });
  const query = { shopId, limit: 10 };
  const first = await repository.findPage(query);
  first.items[0].order.status = 'mutated in caller';
  expect((await repository.findPage(query)).items[0].order).toEqual(row.order);
  const table = await repository.findPage({ ...query, view: 'table' });
  expect(table.items[0].order).toEqual({ status: 'OPEN' });
  await Projection.collection.updateOne({ _id: insertedId }, { $set: { 'order.status': 'CLOSED' } });
  expect((await repository.findPage(query)).items[0].order.status).toBe('CLOSED');
  const next = await Projection.collection.insertOne({ ...row, orderedAt: new Date(date.getTime() + 1) });
  expect((await repository.findPage(query)).items.map(x => x._id)).toEqual([next.insertedId, insertedId]);
  await Projection.collection.updateOne({ _id: insertedId }, { $set: { shopId: otherShop } });
  expect((await repository.findPage(query)).items.map(x => x._id)).toEqual([next.insertedId]);
  await Projection.collection.deleteOne({ _id: next.insertedId });
  expect((await repository.findPage(query)).items).toEqual([]);
});
