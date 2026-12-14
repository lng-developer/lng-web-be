const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Order = require('../../../src/modules/order/models/order.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const orders = require('../../../src/modules/order/repositories/order.repository');
const items = require('../../../src/modules/order/repositories/orderItem.repository');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('selects assigned candidates and suppresses only those whose every item is shipped or fulfilled', async () => {
  const id = () => new mongoose.Types.ObjectId();
  const cutoffDate = new Date('2026-12-11T12:00:00Z');
  const base = { status: 'IN_PRODUCTION', assignedStaffIds: [id()], shipByDate: cutoffDate };
  const [done, mixed, empty, unknown] = [id(), id(), id(), id()];
  await Order.collection.insertMany([
    ...[done, mixed, empty, unknown].map(_id => ({ _id, ...base })),
    { ...base, status: 'CANCELLED' }, { ...base, status: 'SHIPPED' }, { ...base, assignedStaffIds: [] },
    { ...base, shipByDate: new Date(cutoffDate.getTime() + 1) }, { ...base, shipByDate: null },
  ]);
  await OrderItem.collection.insertMany([
    { orderId: done, status: 'SHIPPED' }, { orderId: done, fulfillmentStatus: 'FULFILLED' },
    { orderId: mixed, fulfillmentStatus: 'FULFILLED' }, { orderId: mixed, status: 'OPEN' },
    { orderId: unknown },
  ]);
  const candidates = await orders.findTrackingDeadlineCandidates({ cutoffDate });
  const ids = candidates.map(order => order._id);
  expect(ids.map(String).sort()).toEqual([done, mixed, empty, unknown].map(String).sort());
  expect(candidates[0]).not.toHaveProperty('orderItems');
  expect(await items.findFullyFulfilledOrderIds(ids)).toEqual([String(done)]);
});
