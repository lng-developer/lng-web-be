const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const OrderTimeline = require('../../../src/modules/order/models/orderTimeline.model');
const repository = require('../../../src/modules/order/repositories/orderTimeline.repository');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

test('order and line history filter legacy automatic mapping rechecks before counting and paginating', async () => {
  const orderId = new mongoose.Types.ObjectId();
  const orderItemId = new mongoose.Types.ObjectId();
  const shopId = new mongoose.Types.ObjectId();
  const accountId = new mongoose.Types.ObjectId();
  const base = { orderId, orderItemId, shopId, source: 'MAPPING' };
  const { insertedIds } = await OrderTimeline.collection.insertMany([
    { ...base, eventType: 'FULFILLMENT_PLAN_BLOCKED', actorId: null },
    { ...base, eventType: 'FULFILLMENT_PLAN_RECHECKED', actorId: accountId },
    { ...base, eventType: 'FULFILLMENT_PLAN_RECHECKED', actorId: null },
    { ...base, eventType: 'FULFILLMENT_PLAN_RECHECKED' },
  ].map((event, index) => ({ ...event, createdAt: new Date(index) })));

  for (const [list, id] of [[repository.listByOrder, orderId], [repository.listByOrderItem, orderItemId]]) {
    const first = await list(id, { page: 1, limit: 1 });
    const second = await list(id, { page: 2, limit: 1 });
    expect(first).toMatchObject({ total: 2, items: [{ _id: insertedIds[1] }] });
    expect(second).toMatchObject({ total: 2, items: [{ _id: insertedIds[0] }] });
  }
  expect(await OrderTimeline.countDocuments({ orderId })).toBe(4);
});
