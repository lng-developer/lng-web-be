const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const auth = require('../../src/modules/auth/public');

const id = () => new mongoose.Types.ObjectId();
const shopA = id();
const shopB = id();
const mixedOrder = id();
const readyOrder = id();
const deliveredOrder = id();
const mixedItem = id();
const otherItem = id();
const extraItem = id();
const deliveredItem = id();
const seller = id();
const deliveredSubmission = id();
const SUBMISSIONS = 'VENDOR_SUBMISSIONS:READ';
const SHIPMENTS = 'SHIPMENTS:READ';
const contexts = {
  full: { permissions: [SUBMISSIONS, SHIPMENTS] },
  split: { scopes: [
    { scopeType: 'shop', scopeId: String(shopA), permissions: [SUBMISSIONS] },
    { scopeType: 'shop', scopeId: String(shopB), permissions: [SHIPMENTS] },
    { scopeType: 'shop', scopeId: String(shopA), permissions: [SHIPMENTS], validUntil: '2020-01-01' },
  ] },
  shipmentOnly: { permissions: [SHIPMENTS] },
  trackingSyncOnly: { permissions: ['SHIPMENTS:WRITE'] },
  seller: { accountId: String(seller), roles: ['SALES'], permissions: [SUBMISSIONS, SHIPMENTS] },
  scopedSeller: { accountId: String(seller), roles: ['SALES'], scopes: [
    { scopeType: 'shop', scopeId: String(shopA), permissions: [SUBMISSIONS] },
    { scopeType: 'shop', scopeId: String(shopB), permissions: [SHIPMENTS] },
  ] },
  forbidden: { permissions: ['ORDERS:READ'] },
};
let db;
let app;

function submission(overrides) {
  return { _id: id(), orderId: mixedOrder, orderItemId: mixedItem, shopId: shopA, status: 'SUBMITTED',
    provider: 'LNG_GROUP', updatedAt: new Date('2025-06-02'),
    payloadSnapshot: { orderItem: { externalOrderId: '111-2345678-9012345' }, apiKey: 'hidden' }, ...overrides };
}

function shipment(overrides) {
  return { _id: id(), orderId: mixedOrder, orderItemId: mixedItem, shopId: shopA, status: 'TRACKING_PENDING',
    externalOrderId: '111-2345678-9012345', provider: 'LNG_GROUP', updatedAt: new Date('2025-06-02'), ...overrides };
}

beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri('fulfillment_orders_test'));
  const collection = (name) => mongoose.connection.collection(name);
  await Promise.all([
    collection('shops').insertMany([{ _id: shopA, name: 'North' }, { _id: shopB, name: 'Maple' }]),
    collection('orders').insertMany([
      { _id: mixedOrder, shopId: shopA, externalOrderId: '111-2345678-9012345' },
      { _id: readyOrder, shopId: shopA, externalOrderId: "Etsy-#'123" },
      { _id: deliveredOrder, shopId: shopB, externalOrderId: '111-2345678-9012345' },
    ]),
    collection('orderitems').insertMany([
      { _id: mixedItem, shopId: shopA, orderId: mixedOrder, sku: 'S1-Red' },
      { _id: otherItem, shopId: shopA, orderId: mixedOrder, sku: 'S2-Blue' },
      { _id: extraItem, shopId: shopA, orderId: mixedOrder, sku: 'S2-Green' },
    ]),
    collection('hremployeeprofiles').insertOne({ accountId: seller, employeeCode: 'S1', isDeleted: false }),
    collection('vendorsubmissions').insertMany([
      submission({ submittedAt: new Date('2025-05-31T12:30:00Z') }),
      submission({
        orderId: String(mixedOrder), orderItemId: extraItem, status: 'FAILED', provider: 'BURGERPRINTS',
        failureReason: 'BurgerPrints rejected order',
        submittedResponse: {
          message: 'Order creation failed.',
          errors: [
            { catalog_sku: 'USAEG18500-Black-L', error: 'Out of stock', apiKey: 'hidden' },
            { error: 'Could not download https://vendor.example/design?token=private' },
            { error: { debug: 'hidden' } },
          ],
        },
      }),
      submission({ orderId: readyOrder, orderItemId: id(), status: 'READY', payloadSnapshot: null, updatedAt: new Date('2025-06-01') }),
      submission({ _id: deliveredSubmission, orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB,
        payloadSnapshot: null, submittedAt: new Date('2025-04-26T15:30:00Z'), updatedAt: new Date('2025-05-01') }),
    ]),
    collection('shipments').insertMany([
      shipment(),
      shipment({ orderId: null, orderItemId: otherItem, provider: 'PRINTWAY', status: 'DELIVERED', trackingNumber: 'AA12.3BB',
        shippedAt: new Date('2025-05-30T01:30:00Z'), updatedAt: new Date('2025-06-03T23:59:59.999Z') }),
      shipment({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB, vendorSubmissionId: deliveredSubmission,
        status: 'DELIVERED', lastCheckedAt: new Date('2025-05-02T10:00:00Z'), trackingNumber: 'AA12x3BB', shippedAt: new Date('2025-04-30T00:00:00Z'), updatedAt: new Date('2025-05-01') }),
      shipment({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB, vendorSubmissionId: deliveredSubmission,
        status: 'CANCELLED', lastCheckedAt: new Date('2025-05-03T10:00:00Z'), trackingNumber: 'VOID-REPLACED', updatedAt: new Date('2025-05-01') }),
      shipment({ orderId: null, orderItemId: mixedItem, shopId: shopB, status: 'EXCEPTION' }),
    ]),
  ]);
  jest.spyOn(auth, 'authenticate').mockImplementation((req, _res, next) => {
    req.auth = contexts[req.get('x-test-account')];
    next();
  });
  app = require('../../src/app')();
});

afterAll(async () => {
  jest.restoreAllMocks();
  await mongoose.disconnect();
  await db?.stop();
});

function list(query, account = 'full') {
  return request(app).get('/api/fulfillment/orders').set('x-test-account', account).query(query);
}

test('paginates whole orders and preserves every visible vendor and package', async () => {
  const first = await list({ page: 1, limit: 1 }).expect(200);
  const second = await list({ page: 2, limit: 1 }).expect(200);
  const emptyPage = await list({ page: 4, limit: 1 }).expect(200);
  const firstOrder = first.body.data.items[0];
  expect(first.body.data.pagination).toEqual({ total: 3, page: 1, limit: 1 });
  expect(firstOrder).toMatchObject({ orderId: String(mixedOrder), shopName: 'North', itemCount: 3 });
  expect(firstOrder.submissions.map((row) => row.provider).sort()).toEqual(['BURGERPRINTS', 'LNG_GROUP']);
  expect(firstOrder.shipments.map((row) => row.status).sort()).toEqual(['DELIVERED', 'TRACKING_PENDING']);
  expect(firstOrder.submissions[0]).not.toHaveProperty('payloadSnapshot');
  expect(second.body.data.items[0]).toMatchObject({ orderId: String(readyOrder), externalOrderId: "Etsy-#'123" });
  expect(emptyPage.body.data).toMatchObject({ items: [], pagination: { total: 3, page: 4, limit: 1 } });
});

test('only joins order items when an unrestricted source record needs its order ID resolved', async () => {
  const collection = mongoose.connection.collection('vendorsubmissions');
  const aggregate = jest.spyOn(collection, 'aggregate');
  try {
    await list({ page: 1, limit: 20 }).expect(200);
    const [pipeline] = aggregate.mock.calls[0];
    const explain = await collection.collection.aggregate(pipeline).explain('executionStats');
    const joinedItemCounts = (stages) => stages.flatMap((stage) => {
      if (stage.$unionWith?.pipeline) return joinedItemCounts(stage.$unionWith.pipeline);
      return stage.$lookup?.from === 'orderitems' ? [Number(stage.nReturned)] : [];
    });
    expect(joinedItemCounts(explain.stages)).toEqual([0, 2]);
  } finally {
    aggregate.mockRestore();
  }
});

test('returns actionable BurgerPrints errors without exposing the vendor response', async () => {
  const { body } = await list({ progress: 'SUBMISSION_FAILED' }).expect(200);
  const failed = body.data.items[0].submissions.find((row) => row.status === 'FAILED');
  expect(failed.failureReason).toBe('BurgerPrints rejected order');
  expect(failed.failureDetails).toEqual([
    { sku: 'USAEG18500-Black-L', message: 'Out of stock' },
    { sku: null, message: 'Could not download [URL]' },
  ]);
  expect(failed).not.toHaveProperty('submittedResponse');
});

test.each([
  ['SUBMISSION_FAILED', mixedOrder],
  ['TRACKING_PENDING', mixedOrder],
  ['READY', readyOrder],
  ['DELIVERED', deliveredOrder],
])('filters all matching orders for %s before pagination', async (progress, orderId) => {
  const { body } = await list({ progress }).expect(200);
  expect(body.data.pagination.total).toBe(1);
  expect(body.data.items[0].orderId).toBe(String(orderId));
});

test('searches visible order identity and treats regex metacharacters literally', async () => {
  const byNumber = await list({ externalOrderId: '234567890' }).expect(200);
  const byReference = await list({ externalOrderId: "#'123" }).expect(200);
  const literal = await list({ externalOrderId: '.*' }).expect(200);
  expect(byNumber.body.data.items.map((row) => row.orderId)).toEqual([String(mixedOrder), String(deliveredOrder)]);
  expect(byReference.body.data.items.map((row) => row.orderId)).toEqual([String(readyOrder)]);
  expect(literal.body.data.pagination.total).toBe(0);
});

test('keeps source permissions and shop scopes independent', async () => {
  const { body } = await list({}, 'split').expect(200);
  expect(body.data.access).toEqual({ submissions: true, shipments: true });
  expect(body.data.items[0]).toMatchObject({ orderId: String(mixedOrder), itemCount: 2, shipments: [] });
  expect(body.data.items[2]).toMatchObject({ orderId: String(deliveredOrder), submissions: [] });
  expect(body.data.items[2].shipments.map((row) => row.status).sort()).toEqual(['CANCELLED', 'DELIVERED']);
  const pending = await list({ progress: 'TRACKING_PENDING' }, 'split').expect(200);
  expect(pending.body.data.pagination.total).toBe(0);
  const shipmentOnly = await list({ progress: 'SUBMISSION_FAILED' }, 'shipmentOnly').expect(200);
  expect(shipmentOnly.body.data).toMatchObject({ access: { submissions: false, shipments: true }, items: [], pagination: { total: 0 } });
  await list({}, 'forbidden').expect(403);
});

test('counts only items visible to a personal seller and filters only their state', async () => {
  const { body } = await list({}, 'seller').expect(200);
  expect(body.data.pagination.total).toBe(1);
  expect(body.data.items[0]).toMatchObject({ orderId: String(mixedOrder), itemCount: 1 });
  expect(body.data.items[0].submissions.map((row) => row.status)).toEqual(['SUBMITTED']);
  expect(body.data.items[0].shipments.map((row) => row.status)).toEqual(['TRACKING_PENDING']);
});

test('intersects personal seller ownership with each shop permission', async () => {
  const { body } = await list({}, 'scopedSeller').expect(200);
  expect(body.data.pagination.total).toBe(1);
  expect(body.data.items[0]).toMatchObject({ orderId: String(mixedOrder), itemCount: 1, shipments: [] });
  const pending = await list({ progress: 'TRACKING_PENDING' }, 'scopedSeller').expect(200);
  expect(pending.body.data.pagination.total).toBe(0);
});

test('allows tracking configuration operators to open the workbench without reading orders', async () => {
  const { body } = await list({}, 'trackingSyncOnly').expect(200);
  expect(body.data).toEqual({
    access: { submissions: false, shipments: false },
    items: [],
    pagination: { total: 0, page: 1, limit: 20 },
  });
});

test('rejects an invalid progress value and nonbounded pagination', async () => {
  await list({ progress: 'ALL' }).expect(400);
  await list({ limit: 101 }).expect(400);
});

test('returns visible order timestamps and preserves all children when filtering by shop, provider, tracking and date', async () => {
  const { body } = await list({ shopId: String(shopA), provider: 'burgerprints', trackingNumber: '12.3',
    dateFrom: '2025-06-03', dateTo: '2025-06-03', limit: 1 }).expect(200);
  expect(body.data.pagination.total).toBe(1);
  expect(body.data.items[0]).toMatchObject({
    orderId: String(mixedOrder),
    shopId: String(shopA),
    updatedAt: '2025-06-03T23:59:59.999Z',
    lastSubmittedAt: '2025-05-31T12:30:00.000Z',
    lastShippedAt: '2025-05-30T01:30:00.000Z',
  });
  expect(body.data.items[0].submissions).toHaveLength(2);
  expect(body.data.items[0].shipments).toHaveLength(2);
  const literal = await list({ trackingNumber: '12.3' }).expect(200);
  expect(literal.body.data.items.map((row) => row.orderId)).toEqual([String(mixedOrder)]);
});

test('filters using timestamps and vendors of accessible children only', async () => {
  const byProvider = await list({ provider: 'PRINTWAY' }, 'split').expect(200);
  const byTracking = await list({ trackingNumber: '12.3' }, 'split').expect(200);
  const byDate = await list({ dateFrom: '2025-06-03' }, 'split').expect(200);
  const byShop = await list({ shopId: String(shopB) }, 'scopedSeller').expect(200);
  for (const { body } of [byProvider, byTracking, byDate, byShop]) expect(body.data.pagination.total).toBe(0);
  const { body } = await list({ shopId: String(shopA), dateTo: '2025-06-02' }, 'split').expect(200);
  expect(body.data.items[0]).toMatchObject({ orderId: String(mixedOrder),
    updatedAt: '2025-06-02T00:00:00.000Z', lastShippedAt: null });
});

test('finds active tracking numbers and retains cancelled packages in the matching order history', async () => {
  const inactive = await list({ trackingNumber: 'VOID-REPLACED' }).expect(200);
  expect(inactive.body.data.pagination.total).toBe(0);
  const active = await list({ trackingNumber: '12x3' }).expect(200);
  expect(active.body.data.items.map((row) => row.orderId)).toEqual([String(deliveredOrder)]);
  expect(active.body.data.items[0].shipments.map((row) => row.status).sort()).toEqual(['CANCELLED', 'DELIVERED']);
});

test.each([
  ['updatedAt', [deliveredOrder, readyOrder, mixedOrder]],
  ['-updatedAt', [mixedOrder, readyOrder, deliveredOrder]],
  ['lastSubmittedAt', [deliveredOrder, mixedOrder, readyOrder]],
  ['-lastSubmittedAt', [mixedOrder, deliveredOrder, readyOrder]],
  ['lastShippedAt', [deliveredOrder, mixedOrder, readyOrder]],
  ['-lastShippedAt', [mixedOrder, deliveredOrder, readyOrder]],
])('sorts by %s before pagination and places null dates last', async (sort, expected) => {
  const { body } = await list({ sort, limit: 1, page: 2 }).expect(200);
  expect(body.data.pagination.total).toBe(3);
  expect(body.data.items.map((row) => row.orderId)).toEqual([String(expected[1])]);
  const lastPage = await list({ sort, limit: 1, page: 3 }).expect(200);
  expect(lastPage.body.data.items.map((row) => row.orderId)).toEqual([String(expected[2])]);
});

test('rejects unsupported sort and invalid calendar ranges', async () => {
  await list({ sort: 'trackingNumber' }).expect(400);
  await list({ dateFrom: '2025-02-30' }).expect(400);
  await list({ dateFrom: '2025-06-03', dateTo: '2025-06-01' }).expect(400);
});

test('reports tracking check time for visible current shipments independently of record updates', async () => {
  const { body } = await list({ externalOrderId: '111-2345678-9012345', shopId: String(shopB) }).expect(200);
  const row = body.data.items.find((item) => item.orderId === String(deliveredOrder));
  expect(row.lastTrackingCheckedAt).toBe('2025-05-02T10:00:00.000Z');
  expect(row.shipments.find((shipment) => shipment.status === 'DELIVERED').lastCheckedAt)
    .toBe('2025-05-02T10:00:00.000Z');
  const scoped = await list({}, 'scopedSeller').expect(200);
  expect(scoped.body.data.items[0].lastTrackingCheckedAt).toBeNull();
});

test('identifies a superseded shipment for a shipment-only operator without returning submission data', async () => {
  const cancelled = submission({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB, status: 'CANCELLED' });
  const stale = shipment({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB,
    vendorSubmissionId: cancelled._id, lastCheckedAt: new Date('2025-05-04T10:00:00Z') });
  await mongoose.connection.collection('vendorsubmissions').insertOne(cancelled);
  await mongoose.connection.collection('shipments').insertOne(stale);
  const { body } = await list({ shopId: String(shopB) }, 'shipmentOnly').expect(200);
  const row = body.data.items.find((item) => item.orderId === String(deliveredOrder));
  expect(row.submissions).toEqual([]);
  expect(row.lastTrackingCheckedAt).toBe('2025-05-02T10:00:00.000Z');
  expect(row.shipments.find((shipment) => shipment.id === String(stale._id))).toMatchObject({ isCurrent: false });
  expect(row.shipments.find((shipment) => shipment.status === 'DELIVERED')).toMatchObject({ isCurrent: true });
});
