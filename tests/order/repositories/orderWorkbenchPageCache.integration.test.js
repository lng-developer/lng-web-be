const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const sourceRepository = require('../../../src/modules/order/repositories/order.repository');
const Order = require('../../../src/modules/order/models/order.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const Projection = require('../../../src/modules/order/models/orderWorkbenchProjection.model');
const repository = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');
const { toOrderWorkbenchRow } = require('../../../src/modules/order/dtos/orderWorkbenchProjection.dto');
const { compactWorkbenchItem } = require('../../../src/modules/order/utils/workbenchItemStorage');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false, monitorCommands: true });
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

test('reads searched table rows directly and counts orders and quantities in one aggregation', async () => {
  const shopId = new mongoose.Types.ObjectId();
  const otherShop = new mongoose.Types.ObjectId();
  const updatedAt = new Date();
  const oldest = new Date(updatedAt.getTime() - 1);
  const search = 'QA [Rust]';
  const legacyItem = compactWorkbenchItem({
    item: { sku: 'QA [RUST] variant', quantity: null },
    fulfillmentPlan: { status: 'READY', costEstimate: { totalAmount: 1234, currency: 'USD' } },
  });
  const { insertedIds } = await Projection.collection.insertMany([
    { shopId, updatedAt, orderedAt: updatedAt, order: { buyer: { name: 'Guest QA [Rust]' }, address: 'Private' },
      items: [{ item: { sku: 'SKU1', quantity: 2 } }, { item: { sku: 'SKU2' } }] },
    { shopId, updatedAt, orderedAt: oldest, order: {}, items: [legacyItem] },
    { shopId, updatedAt, orderedAt: updatedAt, order: { buyer: { name: 'QA Rust' } }, items: [] },
    { shopId: otherShop, updatedAt, orderedAt: updatedAt, order: { buyer: { name: search } },
      items: [{ item: { quantity: 50 } }] },
  ]);
  const names = [];
  const client = mongoose.connection.getClient();
  const track = ({ commandName, command }) => {
    if (command[commandName] === Projection.collection.name) names.push(commandName);
  };
  client.on('commandStarted', track);
  try {
    const result = await repository.findPage({ shopIds: [shopId], view: 'table', limit: 100, search });
    expect(result.total).toBe(2);
    expect(result.totalItems).toBe(4);
    expect(result.items.map(item => item._id)).toEqual([insertedIds[0], insertedIds[1]]);
    expect(result.items[0].order).not.toHaveProperty('address');
    expect(toOrderWorkbenchRow(result.items[1]).items[0].fulfillmentPlan.costEstimate.totalAmount).toBe(1234);
    expect(names.sort()).toEqual(['aggregate', 'find']);
  } finally {
    client.off('commandStarted', track);
  }
});

test.each([false, true])('loads a large SLA table in ranked batches and rechecks a changed page (%s)', async (moveDuringRead) => {
  const shopId = new mongoose.Types.ObjectId();
  const orderedAt = new Date('2026-12-12T00:00:00Z');
  const projectionRows = Array.from({ length: 8 }, (_, index) => ({
    shopId,
    status: 'PROCESSING',
    orderedAt,
    updatedAt: orderedAt,
    shipByDate: new Date(orderedAt.getTime() + index * 1000),
    order: { buyer: { name: 'SLA batch fixture' } },
    items: [{ item: { status: index ? 'TRACKING_PENDING' : 'NEED_PRODUCTION', quantity: 2 } }],
  }));
  const { insertedIds } = await Projection.collection.insertMany(projectionRows);
  const query = { shopId, view: 'table', sort: '-shipByDate', search: 'SLA batch fixture' };
  const baseline = await repository.findPage({ ...query, limit: 20 });
  const find = Projection.find;
  let moved;
  const rowsRead = jest.spyOn(Projection, 'find').mockImplementation(function (...args) {
    if (!moveDuringRead) return find.apply(this, args);
    return { lean: async () => {
      moved ||= Projection.collection.updateOne({ _id: insertedIds[7] }, { $set: { shopId: new mongoose.Types.ObjectId() } });
      await moved;
      return find.apply(this, args).lean();
    } };
  });
  try {
    const result = await repository.findPage({ ...query, limit: 100 });
    expect(rowsRead).toHaveBeenCalledTimes(4);
    expect(result.items).toEqual(moveDuringRead ? baseline.items.slice(1) : baseline.items);
    if (!moveDuringRead) {
      expect(result.total).toBe(8);
      expect(result.totalItems).toBe(16);
      expect(result.items.at(-1)._id).toEqual(insertedIds[0]);
    }
  } finally {
    rowsRead.mockRestore();
  }
});

test('source and projection intersect conflicting filters, count quantities and exclude cancelled orders', async () => {
  const id = () => new mongoose.Types.ObjectId();
  const shopId = id();
  const rows = [
    { _id: id(), shopId, status: 'CANCELLED', costCenterStatus: 'MISSING' },
    { _id: id(), shopId, status: 'PROCESSING', costCenterStatus: 'PRESENT', caseStatus: 'OPEN' },
    { _id: id(), shopId, status: 'SHIPPED' },
  ];
  const items = rows.flatMap(order => ['J2502-TEST', 'J2503-OTHER'].map((sku, index) => ({
    _id: id(), sku, orderId: order._id, quantity: index + 2,
  })));
  await Order.collection.insertMany(rows);
  await OrderItem.collection.insertMany(items);
  await Projection.collection.insertMany(rows.map(order => ({
    ...order, orderId: order._id, order,
    items: items.filter(item => item.orderId === order._id).map(item => ({ item })),
  })));
  for (const [find, count] of [[sourceRepository.listWorkbench, sourceRepository.countByTabs], [repository.findPage, repository.countByTabs]]) {
    const counts = await count({ shopId });
    expect(counts).toMatchObject({ ALL: 3, SHIPPED: 1, NO_COST_CENTER: 1 });
    expect(await find({ shopId, tab: 'NO_COST_CENTER' })).toMatchObject({ total: 1, totalItems: 5 });
    expect(await find({ shopId, tab: 'NO_COST_CENTER', costCenterStatus: 'PRESENT' })).toMatchObject({ total: 0 });
    expect(await find({ shopId, tab: 'OPEN_CASE', caseStatus: 'NONE' })).toMatchObject({ total: 0 });
    expect(await find({ shopId, employeeCode: 'J2502', sellerEmployeeCode: 'J2502' })).toMatchObject({ total: 3, totalItems: 6 });
  }
  const query = { shopId, employeeCode: 'J2502', search: 'TEST', stageMatch: { stage: 'OPEN_CASE', ids: [rows[1]._id] } };
  expect(await sourceRepository.listWorkbench(query)).toMatchObject({ total: 1, totalItems: 2 });
  expect(await sourceRepository.countByTabs(query)).toMatchObject({ ALL: 1, OPEN_CASE: 1 });
});
