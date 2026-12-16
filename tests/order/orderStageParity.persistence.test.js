const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Projection = require('../../src/modules/order/models/orderWorkbenchProjection.model');
const { compactWorkbenchItem } = require('../../src/modules/order/utils/workbenchItemStorage');
const { getOrderSummary, listOrderWorkbench } = require('../../src/modules/order/services/orderQuery.service');
const { toOrderWorkbenchDto } = require('../../src/modules/order/dtos/order.dto');

jest.mock('../../src/modules/hr/public', () => ({
  getEmployeeProfileByAccountId: async () => ({ employeeCode: 'J2502' }),
}));

const id = () => new mongoose.Types.ObjectId();
const shopId = id();
const auth = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['ORDERS:READ'] }] };
const previousReadMode = process.env.ORDER_WORKBENCH_PROJECTION_READ;
let server;

function item(status, sku = 'J2502-ONE') {
  const orderItemId = id();
  return { orderItemId, item: { _id: orderItemId, sku, status, quantity: 1 } };
}

function row(externalOrderId, items, fields = {}) {
  const order = { externalOrderId, shopId, orderedAt: new Date('2026-12-15T12:00:00Z'),
    status: 'PROCESSING', deliveredAt: null, caseStatus: 'NONE', ...fields };
  const orderId = id();
  return { ...order, orderId, order: { ...order, _id: orderId }, items };
}

beforeAll(async () => {
  process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  const sent = { ...item('TRACKING_PENDING'), production: { productionStatus: 'SENT_TO_VENDOR' } };
  const pending = compactWorkbenchItem({ ...item('CUSTOMIZATION_PENDING'),
    customization: { required: true, status: 'PENDING', customerInputs: { text: 'test'.repeat(256) } } });
  await Projection.collection.insertMany([
    row('first', [sent]), row('second', [sent]),
    row('delivered', [item('SHIPPED')], { status: 'SHIPPED', deliveredAt: new Date() }),
    row('outside', [sent], { shopId: id() }),
    row('cancelled', [sent], { status: 'CANCELLED' }),
    row('mixed', [pending, item('TRACKING_PENDING', 'J9999-TWO')]),
    row('other-customization', [sent, { ...pending, item: { ...pending.item, sku: 'J9999-TWO' } }]),
  ]);
}, 60000);

afterAll(async () => {
  if (previousReadMode === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
  else process.env.ORDER_WORKBENCH_PROJECTION_READ = previousReadMode;
  await mongoose.disconnect();
  await server?.stop();
});

async function page(query, scope = auth) {
  const result = await listOrderWorkbench({ view: 'table', limit: 1, ...query }, scope);
  return toOrderWorkbenchDto(result, 'table');
}

test('filters the displayed stage before paging and counts only authorized rows', async () => {
  const query = { stage: 'TRACKING_PENDING' };
  const { tabCounts } = await getOrderSummary(query, auth);
  expect(tabCounts).toMatchObject({ ALL: 2, IN_PROGRESS: 2, CANCELLED: 0 });
  const pages = await Promise.all([1, 2].map(number => page({ ...query, page: number })));
  for (const result of pages) {
    expect(result.pagination.total).toBe(2);
    expect(result.items[0].order.displayStatus).toBe(query.stage);
  }
  expect(pages.map(result => result.items[0].order.externalOrderId).sort()).toEqual(['first', 'second']);
  expect((await page({ stage: 'SENT_TO_VENDOR' })).pagination.total).toBe(0);
  const conflicting = { ...query, itemStatus: 'SHIPPED' };
  expect((await getOrderSummary(conflicting, auth)).tabCounts.ALL).toBe(0);
  expect((await page(conflicting)).pagination.total).toBe(0);
});

test('a delivered order keeps its raw status and cannot reappear under Shipped', async () => {
  const query = { stage: 'DELIVERED' };
  expect((await getOrderSummary(query, auth)).tabCounts).toMatchObject({ ALL: 1, SHIPPED: 0 });
  expect((await page(query)).items[0].order).toMatchObject({ status: 'SHIPPED', displayStatus: 'DELIVERED' });
  expect((await page({ ...query, tab: 'SHIPPED' })).pagination.total).toBe(0);
});

test('mixed orders derive the stage from visible items including compact customization data', async () => {
  const seller = { accountId: 'seller', scopes: [{ roles: ['SALES'], permissions: ['ORDERS:READ'] }] };
  const query = { search: 'mixed', stage: 'NEED_CUSTOMIZATION' };
  expect((await getOrderSummary(query, seller)).tabCounts.ALL).toBe(1);
  const result = await page(query, seller);
  expect(result.items[0].order.displayStatus).toBe(query.stage);
  expect(result.items[0].items).toHaveLength(1);
  expect(result.totalItems).toBe(1);
  expect((await page({ ...query, stage: 'TRACKING_PENDING' }, seller)).pagination.total).toBe(0);
  expect((await getOrderSummary({ search: 'other-customization', stage: 'TRACKING_PENDING' }, seller)).tabCounts.ALL).toBe(1);
});
