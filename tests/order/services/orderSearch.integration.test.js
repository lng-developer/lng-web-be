const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Order = require('../../../src/modules/order/models/order.model');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const OrderCase = require('../../../src/modules/order/models/orderCase.model');
const Projection = require('../../../src/modules/order/models/orderWorkbenchProjection.model');
const Listing = require('../../../src/modules/catalog/models/listing.model');
const Plan = require('../../../src/modules/mapping/models/fulfillmentPlan.model');
const Shipment = require('../../../src/modules/shipment/models/shipment.model');
const Submission = require('../../../src/modules/vendorSubmission/models/vendorSubmission.model');
const source = require('../../../src/modules/order/repositories/order.repository');
const projection = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');
const service = require('../../../src/modules/order/services/orderQuery.service');
const cases = require('../../../src/modules/order/services/orderCase.service');
const exceptions = require('../../../src/modules/order/services/customerException.service');
const search = require('../../../src/modules/order/public');

const oid = () => new mongoose.Types.ObjectId();
const shopId = oid();
const listingId = oid();
const orderedAt = new Date('2020-01-01');
const auth = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['ORDERS:READ'] }] };
const orders = ['123-R1', '123', 'other-shop', 'cancelled'].map((externalOrderId, i) => ({
  _id: oid(), externalOrderId, orderedAt, shopId: i === 2 ? oid() : shopId, status: i === 3 ? 'CANCELLED' : 'IMPORTED',
  buyer: { name: 'Ada [QA]' }, caseStatus: 'OPEN',
}));
const items = orders.map(({ _id, shopId: shop }, i) => ({
  _id: oid(), orderId: _id, shopId: shop, sku: 'A-' + i, asin: 'ASIN-' + i, quantity: 1,
  listingId: i ? null : listingId, externalListingId: 'listing-' + i,
}));
items.push({ _id: oid(), orderId: orders[0]._id, shopId, sku: 'B-private', quantity: 1 });
const batchSearch = { field: 'sku', values: ['A-0', 'A-1', 'A-2', 'A-3', 'nope'] };
let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  await Order.collection.insertMany(orders);
  await OrderItem.collection.insertMany(items);
  await Projection.collection.insertMany(orders.map(order => ({
    ...order, order, orderId: order._id, items: items.filter(item => item.orderId === order._id).map(item => ({ item })),
  })));
  await Listing.collection.insertOne({ _id: listingId, etsyListingId: 'etsy-77' });
  const ref = { orderId: orders[0]._id, orderItemId: items[0]._id, shopId };
  await Plan.collection.insertOne({ ...ref, snapshot: { vendor: { code: 'POD-1' } } });
  await Shipment.collection.insertOne({ ...ref, trackingNumber: 'TRK-1', vendorOrderCode: 'ORDER-VENDOR' });
  await Submission.collection.insertOne({ ...ref, vendorOrderCode: 'ORDER-VENDOR' });
  await OrderCase.collection.insertMany(orders.map(order => ({
    orderId: order._id, shopId: order.shopId, status: 'OPEN', title: 'case',
  })));
  await OrderCase.collection.insertOne({ orderId: orders[0]._id, orderItemId: items[4]._id, shopId, status: 'OPEN' });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test.each([
  ['orderId', '123-R1'], ['sku', 'A-0'], ['asin', 'ASIN-0'], ['listingId', 'listing-0'],
  ['listingId', 'etsy-77'], ['listingId', String(listingId)], ['vendor', 'POD-1'], ['customer', 'Ada [QA]'],
  ['tracking', 'TRK-1'], ['vendor', 'ORDER-VENDOR'],
])('resolves exact %s %s to item references', async (field, value) => {
  const results = await search.resolveBatchSearch({ field, values: [value] });
  expect(results).toContainEqual({ value, orderId: orders[0]._id, orderItemId: items[0]._id });
  if (field !== 'customer') expect(results.some(ref => ref.orderId.equals(orders[1]._id))).toBe(false);
});

test('deduplicates references across shipment and submission while respecting source scope', async () => {
  const query = { field: 'vendor', values: ['ORDER-VENDOR'] };
  expect(await search.resolveBatchSearch(query, { shopId })).toHaveLength(1);
  expect(await search.resolveBatchSearch(query, { shopIds: [orders[2].shopId] })).toEqual([]);
  expect(await search.resolveBatchSearch(query, { excludeOperational: true })).toEqual([]);
  expect(await search.resolveSearch('trk-', { shopId })).toEqual([
    { value: 'trk-', orderId: orders[0]._id, orderItemId: items[0]._id },
  ]);
});

test.each([false, true])('workbench projection=%s matches all visible pages without default date cutoff', async projected => {
  const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
  process.env.ORDER_WORKBENCH_PROJECTION_READ = String(projected);
  try {
    const query = { batchSearch, tab: 'NEW_ORDER', view: 'table', page: 2, limit: 1 };
    const page = await service.listOrderWorkbench(query, auth);
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.batchMatched.sort()).toEqual(['A-0', 'A-1']);
    expect(await service.getOrderSummary(query, auth)).toMatchObject({ tabCounts: { ALL: 3, NEW_ORDER: 2 } });
    expect(await service.listOrderWorkbench({ ...query, dateFrom: new Date('2021-01-01') }, auth))
      .toMatchObject({ total: 0, batchMatched: [] });
    expect(await service.listOrderWorkbench({ tab: 'NEW_ORDER', search: 'ETSY-7', view: 'table' }, auth))
      .toMatchObject({ total: 1 });
    expect(await service.listOrderWorkbench({ tab: 'NEW_ORDER', view: 'table' }, auth)).toMatchObject({ total: 0 });
  } finally {
    if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
    else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
  }
});

test('unpaginated matches respect shop, tab and seller on a multi-seller order', async () => {
  const query = { tab: 'NEW_ORDER', batchSearch, limit: 1 };
  const page = await service.listOrders(query, auth);
  expect(page.total).toBe(2);
  expect(page.batchMatched.sort()).toEqual(['A-0', 'A-1']);
  expect(await service.listOrders({ ...query, employeeCode: 'A', batchSearch: { field: 'sku', values: ['B-private'] } }, auth))
    .toMatchObject({ total: 0, batchMatched: [] });
  expect(await service.listOrders(query, {})).toMatchObject({ total: 0, batchMatched: [] });
});

test('case batches intersect shop and case filters before pagination', async () => {
  const page = await cases.listOrderCases({ batchSearch, limit: 1 }, auth);
  expect(page.total).toBe(3);
  expect(page.batchMatched.sort()).toEqual(['A-0', 'A-1', 'A-3']);
  expect(await cases.listOrderCases({ batchSearch, status: 'RESOLVED' }, auth)).toMatchObject({ total: 0, batchMatched: [] });
  expect(await cases.listOrderCases({ q: 'asin-0' }, auth)).toMatchObject({ total: 1 });
});

test('customer exceptions return matches across all visible orders after reason filtering', async () => {
  const query = { batchSearch, reason: 'OPEN_CASE', limit: 1 };
  const page = await exceptions.listCustomerExceptions(query, auth);
  expect(page.items).toHaveLength(1);
  expect(page.batchMatched.sort()).toEqual(['A-0', 'A-1', 'A-3']);
  expect(await exceptions.listCustomerExceptions({ ...query, reason: 'ADDRESS_INVALID' }, auth))
    .toMatchObject({ items: [], batchMatched: [] });
});

test.each([source.listWorkbench, projection.findPage])('explicit order ID bypasses New Order cutoff', async list => {
  expect(await list({ tab: 'NEW_ORDER', orderId: '123-R1' })).toMatchObject({ total: 1 });
});
