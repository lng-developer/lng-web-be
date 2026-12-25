const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const auth = require('../../src/modules/auth/public');
const { applyActionPolicy } = require('../../src/modules/auth/middlewares/actionPolicy');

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
const apiVendor = id();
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
      submission({ submittedAt: new Date('2025-05-31T12:30:00Z'), payloadSnapshot: {
        orderItem: { externalOrderId: '111-2345678-9012345', sku: 'S1-Red' },
        vendorProduct: { vendor: { _id: apiVendor, name: 'Print' } }, apiKey: 'hidden',
      } }),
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
      shipment({ marketplaceConfirmationStatus: 'SUBMITTED' }),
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
    if (req.auth.actionRbac) applyActionPolicy(req);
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

test('the table view keeps the information required for tracking, handoff and row actions', async () => {
  const query = { progress: 'TRACKING_PENDING' };
  const detailed = (await list(query).expect(200)).body.data;
  const table = (await list({ ...query, view: 'table' }).expect(200)).body.data;
  expect(table.pagination).toEqual(detailed.pagination);
  expect(table.items[0]).toMatchObject({
    orderId: String(mixedOrder),
    externalOrderId: detailed.items[0].externalOrderId,
    lastShippedAt: detailed.items[0].lastShippedAt,
    submissions: detailed.items[0].submissions.map(({ id, status, failureDetails }) => ({
      id, status, ...(failureDetails && { failureDetails }),
    })),
    shipments: detailed.items[0].shipments.map(({ id, shopId, vendorSubmissionId, trackingNumber, isCurrent }) => ({
      id, shopId, vendorSubmissionId, trackingNumber, isCurrent,
    })),
  });
  expect(table.items[0].submissions[0]).not.toHaveProperty('vendorCost');
  const api = table.items[0].submissions.find(row => row.status === 'SUBMITTED');
  expect(api).toMatchObject({ orderItemId: String(mixedItem), vendorId: String(apiVendor), vendorName: 'Print', sku: 'S1-Red' });
  for (const key of ['manual', 'payloadSnapshot']) expect(api).not.toHaveProperty(key);
  const pending = table.items[0].shipments.find(row => row.status === 'TRACKING_PENDING');
  expect(pending.marketplaceConfirmationStatus).toBe('SUBMITTED');
  expect(pending).not.toHaveProperty('updatedAt');
  expect(pending).not.toHaveProperty('vendorShipMethod');
  expect(table.items[0].shipments.find(row => row.status === 'DELIVERED')).not.toHaveProperty('marketplaceConfirmationStatus');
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

test('filters an exact batch before pagination, intersecting other filters and permissions', async () => {
  const externalOrderIds = "111-2345678-9012345, Etsy-#'123,111-2345678-9012345";
  const { body } = await list({ externalOrderIds, shopId: String(shopA), page: 2, limit: 1 }).expect(200);
  expect(body.data.pagination.total).toBe(2);
  expect(body.data.items.map(row => row.orderId)).toEqual([String(readyOrder)]);
  const exact = await list({ externalOrderIds: "9012345,.*,$externalOrderId,Etsy-#'123" }).expect(200);
  expect(exact.body.data.items.map(row => row.orderId)).toEqual([String(readyOrder)]);
  const hidden = await list({ externalOrderIds, progress: 'TRACKING_PENDING' }, 'split').expect(200);
  expect(hidden.body.data.pagination.total).toBe(0);
});

test('rejects malformed, oversize and conflicting order batches without broadening the search', async () => {
  await list({ externalOrderId: 'A', externalOrderIds: 'A,B' }).expect(400);
  for (const externalOrderIds of ['', ' ', 'a,,b', 'a, ', 'a\nb', 'x'.repeat(161),
    Array.from({ length: 101 }, (_, i) => String(i)).join(','), Array(26).fill('x'.repeat(160)).join(',')]) {
    await list({ externalOrderIds }).expect(400);
  }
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

test('filters local days by the selected zone and rejects unsupported zones', async () => {
  const day = { dateFrom: '2025-06-04', dateTo: '2025-06-04' };
  const vn = await list({ ...day, timeZone: 'Asia/Ho_Chi_Minh' }).expect(200);
  expect(vn.body.data.items.map(row => row.orderId)).toEqual([String(mixedOrder)]);
  const amz = await list({ ...day, timeZone: 'America/Los_Angeles' }).expect(200);
  expect(amz.body.data.items).toEqual([]);
  await list({ ...day, timeZone: 'Europe/London' }).expect(400);
});

test.each([
  ['2026-03-08', '2026-03-08T08:00:00Z', '2026-03-09T07:00:00Z'],
  ['2026-11-01', '2026-11-01T07:00:00Z', '2026-11-02T08:00:00Z'],
])('uses the next local midnight on DST transition %s', async (day, start, end) => {
  const collection = mongoose.connection.collection('vendorsubmissions');
  const rows = [new Date(Date.parse(start) - 1), new Date(start), new Date(Date.parse(end) - 1), new Date(end)]
    .map(updatedAt => submission({ orderId: id(), orderItemId: id(), updatedAt }));
  await collection.insertMany(rows);
  try {
    const response = await list({ dateFrom: day, dateTo: day, timeZone: 'America/Los_Angeles' }).expect(200);
    expect(response.body.data.items.map(row => row.orderId)).toEqual([String(rows[2].orderId), String(rows[1].orderId)]);
  } finally {
    await collection.deleteMany({ _id: { $in: rows.map(row => row._id) } });
  }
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

test('shows normalized tracking and Pacific dispatch dates in both fulfillment table paths', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const previous = process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
  const shipments = mongoose.connection.collection('shipments');
  const api = shipment({ status: 'SHIPPED', carrier: 'usps', trackingNumber: '420123459400111899223856922069',
    reportedShippedAt: new Date('2025-05-30T01:30:00Z') });
  const label = shipment({ provider: 'MANUAL', trackingNumber: '9400111899223856922069',
    carrier: 'USPS', vendorShipMethod: 'USPS Ground Advantage' });
  const pending = shipment({ vendorSubmissionId: id(), vendorExternalOrderId: '111-2345678-9012345' });
  await shipments.insertMany([api, label, pending]);
  try {
    await service.rebuildSnapshot();
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    for (const fresh of [true, false]) {
      const result = await list({ view: 'table', fresh }, 'shipmentOnly').expect(200);
      expect(result.headers['server-timing']).toContain(fresh ? 'fulfillment-source' : 'fulfillment-snapshot');
      const records = result.body.data.items.flatMap(row => row.shipments);
      expect(records.find(row => row.id === String(pending._id))).toMatchObject({
        updatedAt: pending.updatedAt.toISOString(), provider: 'LNG_GROUP', status: 'TRACKING_PENDING',
      });
      expect(records.find(row => row.id === String(api._id))).not.toHaveProperty('updatedAt');
      expect(records.find(row => row.id === String(api._id))).toMatchObject({
        trackingNumber: api.trackingNumber,
        amazonPreview: { trackingNumber: '9400111899223856922069', carrierCode: 'USPS',
          shipMethod: 'USPS Ground Advantage', shipDate: '2025-05-29' },
      });
      expect(records.find(row => row.id === String(label._id)).amazonPreview).toMatchObject({
        carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', shipDate: null,
      });
    }
  } finally {
    await shipments.deleteMany({ _id: { $in: [api._id, label._id, pending._id] } });
    if (previous === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous;
  }
});

test('sorts current visible tracking checks before pagination across live and materialized tables', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const previous = process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
  const vendors = mongoose.connection.collection('vendorsubmissions');
  const shipments = mongoose.connection.collection('shipments');
  const cancelled = submission({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB, status: 'CANCELLED' });
  const current = shipment({ lastCheckedAt: new Date('2025-05-02T18:00:00Z') });
  const stale = shipment({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB,
    vendorSubmissionId: cancelled._id, lastCheckedAt: new Date('2025-05-07'), updatedAt: new Date('2025-05-01') });
  const tied = shipment({ orderId: readyOrder, orderItemId: id(), externalOrderId: "Etsy-#'123",
    lastCheckedAt: current.lastCheckedAt, updatedAt: new Date('2025-06-01') });
  const noCheck = submission({ orderId: id(), orderItemId: id(), updatedAt: new Date('2025-07-01') });
  await vendors.insertMany([cancelled, noCheck]);
  await shipments.insertMany([current, stale, tied]);
  try {
    await service.rebuildSnapshot();
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    for (const fresh of [true, false]) {
      const rows = async (query, account = 'full') => {
        const result = await list({ view: 'table', fresh, sort: '-lastTrackingCheckedAt', ...query }, account).expect(200);
        expect(result.headers['server-timing']).toContain(fresh ? 'fulfillment-source' : 'fulfillment-snapshot');
        return result.body.data.items.map(row => row.orderId);
      };
      expect(await rows({})).toEqual([mixedOrder, readyOrder, deliveredOrder, noCheck.orderId].map(String));
      expect(await rows({ limit: 1, page: 2 })).toEqual([String(readyOrder)]);
      expect(await rows({ sort: 'lastTrackingCheckedAt' }))
        .toEqual([deliveredOrder, mixedOrder, readyOrder, noCheck.orderId].map(String));
      expect(await rows({}, 'shipmentOnly')).toEqual([mixedOrder, readyOrder, deliveredOrder].map(String));
      expect(await rows({}, 'split')).toEqual([deliveredOrder, noCheck.orderId, mixedOrder, readyOrder].map(String));
    }
  } finally {
    await vendors.deleteMany({ _id: { $in: [cancelled._id, noCheck._id] } });
    await shipments.deleteMany({ _id: { $in: [current._id, stale._id, tied._id] } });
    if (previous === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous;
  }
});

test('lists only writable current pending shipment IDs and applies order-level filters before pagination', async () => {
  const active = submission({ status: 'SUBMITTED' });
  const cancelled = submission({ status: 'CANCELLED' });
  const eligible = shipment({ vendorSubmissionId: active._id });
  const superseded = shipment({ vendorSubmissionId: cancelled._id });
  const otherShop = shipment({ orderId: deliveredOrder, orderItemId: deliveredItem, shopId: shopB, vendorSubmissionId: deliveredSubmission });
  const vendorCollection = mongoose.connection.collection('vendorsubmissions');
  const shipmentCollection = mongoose.connection.collection('shipments');
  await vendorCollection.insertMany([active, cancelled]);
  await shipmentCollection.insertMany([eligible, superseded, otherShop]);
  contexts.writable = { permissions: [SHIPMENTS, SUBMISSIONS], scopes: [
    { scopeType: 'shop', scopeId: String(shopA), permissions: ['SHIPMENTS:WRITE'] },
    { scopeType: 'shop', scopeId: String(shopB), permissions: ['SHIPMENTS:WRITE'], validUntil: '2020-01-01' },
  ] };
  const ids = (account = 'writable') => request(app).get('/api/fulfillment/pending-tracking/shipment-ids')
    .set('x-test-account', account).query({ provider: 'lng_group' });
  try {
    const { body } = await ids().expect(200);
    expect(body.data).toEqual({
      shipmentIds: [String(eligible._id)],
      pagination: { total: 1, page: 1, limit: 20 },
    });
    const localDay = { dateFrom: '2025-06-04', dateTo: '2025-06-04', timeZone: 'Asia/Ho_Chi_Minh' };
    expect((await ids().query(localDay).expect(200)).body.data.shipmentIds).toEqual([String(eligible._id)]);
    const scoped = await ids().query({ trackingNumber: '12.3', dateFrom: '2025-06-03', externalOrderId: '9012345',
      page: 2, limit: 1 }).expect(200);
    expect(scoped.body.data).toEqual({
      shipmentIds: [],
      pagination: { total: 1, page: 2, limit: 1 },
    });
    const byShop = await ids().query({ shopId: String(shopB) }).expect(200);
    expect(byShop.body.data.shipmentIds).toEqual([]);
    expect((await ids().query({ externalOrderIds: '9012345,other' }).expect(200)).body.data.shipmentIds).toEqual([]);
    expect((await ids().query({ externalOrderIds: 'other,111-2345678-9012345' }).expect(200)).body.data.shipmentIds)
      .toEqual([String(eligible._id)]);
    await shipmentCollection.updateOne({ _id: eligible._id }, { $set: {
      status: 'SHIPPED', awaitingVendorTracking: true, marketplaceConfirmationStatus: 'CONFIRMED',
    } });
    expect((await ids().expect(200)).body.data.shipmentIds).toEqual([String(eligible._id)]);
    expect((await ids().query({ externalOrderId: '9012345' }).expect(200)).body.data.shipmentIds).toEqual([String(eligible._id)]);
    await shipmentCollection.updateOne({ _id: eligible._id }, { $set: { awaitingVendorTracking: false } });
    expect((await ids().expect(200)).body.data.shipmentIds).toEqual([]);
    await ids('shipmentOnly').expect(403);
    await request(app).get('/api/fulfillment/pending-tracking/shipment-ids')
      .set('x-test-account', 'writable').query({ provider: 'UNSUPPORTED' }).expect(400);
  } finally {
    delete contexts.writable;
    await vendorCollection.deleteMany({ _id: { $in: [active._id, cancelled._id] } });
    await shipmentCollection.deleteMany({ _id: { $in: [eligible._id, superseded._id, otherShop._id] } });
  }
});

test('queues a filtered background recheck and exposes progress only through the write-authorized route', async () => {
  const jobs = require('../../src/modules/fulfillment/services/trackingRecheckJob.service');
  const job = { id: '45ef87a2-b041-4e21-9d79-531d4e9034eb', provider: 'MANGOTEE', status: 'QUEUED' };
  const enqueue = jest.spyOn(jobs, 'requestJob').mockResolvedValue(job);
  const progress = jest.spyOn(jobs, 'getJob').mockResolvedValue({ ...job, status: 'RUNNING', processed: 3 });
  const path = '/api/fulfillment/tracking-recheck-jobs';
  try {
    const range = { dateFrom: '2026-03-08', dateTo: '2026-03-08', timeZone: 'America/Los_Angeles' };
    const { body } = await request(app).post(path).set('x-test-account', 'trackingSyncOnly')
      .send({ provider: 'mangotee', shopId: String(shopA), ...range, page: 3, limit: 10 }).expect(202);
    expect(body.data).toEqual(job);
    expect(enqueue).toHaveBeenCalledWith({ provider: 'MANGOTEE', shopId: String(shopA), ...range }, contexts.trackingSyncOnly);
    await request(app).post(path).set('x-test-account', 'trackingSyncOnly')
      .send({ provider: 'mangotee', externalOrderIds: 'A, B,A' }).expect(202);
    expect(enqueue).toHaveBeenLastCalledWith({ provider: 'MANGOTEE', externalOrderIds: ['A', 'B'] }, contexts.trackingSyncOnly);
    const polled = await request(app).get(`${path}/${job.id}`).set('x-test-account', 'trackingSyncOnly').expect(200);
    expect(polled.body.data).toMatchObject({ processed: 3 });
    expect(progress).toHaveBeenCalledWith(job.id, contexts.trackingSyncOnly);
    await request(app).get(`${path}/${job.id}`).set('x-test-account', 'shipmentOnly').expect(403);
    await request(app).get(`${path}/bad-id`).set('x-test-account', 'trackingSyncOnly').expect(400);
  } finally {
    enqueue.mockRestore();
    progress.mockRestore();
  }
});

test('materialized table matches source counts, tracking, filters and source-specific shop permissions', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const snapshot = require('../../src/modules/fulfillment/repositories/fulfillmentOrderSnapshot.repository');
  const legacy = require('../../src/modules/fulfillment/repositories/fulfillmentOrder.repository');
  const cases = [
    [{ limit: 50 }, 'full'],
    [{ limit: 100, page: 2 }, 'full'],
    [{ externalOrderId: '234567890' }, 'full'],
    [{ externalOrderId: "#'123" }, 'full'],
    [{ externalOrderIds: "9012345,Etsy-#'123" }, 'full'],
    [{ externalOrderIds: '111-2345678-9012345', provider: 'LNG_GROUP', progress: 'TRACKING_PENDING' }, 'full'],
    [{ externalOrderIds: '111-2345678-9012345', progress: 'TRACKING_PENDING' }, 'split'],
    [{ provider: 'BURGERPRINTS', trackingNumber: '12.3', dateFrom: '2025-06-03', dateTo: '2025-06-03' }, 'full'],
    [{ dateFrom: '2025-06-04', dateTo: '2025-06-04', timeZone: 'Asia/Ho_Chi_Minh' }, 'full'],
    [{ trackingNumber: 'VOID-REPLACED' }, 'full'],
    ...['SUBMISSION_FAILED', 'TRACKING_PENDING', 'READY', 'DELIVERED'].map((progress) => [{ progress }, 'full']),
    ...['updatedAt', '-lastSubmittedAt', 'lastShippedAt'].map((sort) => [{ sort, limit: 1 }, 'full']),
    [{}, 'split'],
    [{ shopId: String(shopB), progress: 'DELIVERED' }, 'shipmentOnly'],
    [{ provider: 'PRINTWAY' }, 'split'],
    [{ shopId: String(shopB) }, 'split'],
    [{}, 'trackingSyncOnly'],
    [{}, 'seller'],
    [{}, 'scopedSeller'],
  ];
  const previous = process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
  const spy = jest.spyOn(legacy, 'list');
  try {
    delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    const baseline = [];
    for (const [query, account] of cases) {
      const response = await list({ view: 'table', ...query }, account).expect(200);
      baseline.push(response.body.data);
    }
    await snapshot.ensureIndexes();
    await service.rebuildSnapshot();
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    for (const [index, [query, account]] of cases.entries()) {
      spy.mockClear();
      const response = await list({ view: 'table', ...query }, account).expect(200);
      expect(response.body.data).toEqual(baseline[index]);
      const readsSource = ['trackingSyncOnly', 'seller', 'scopedSeller'].includes(account);
      expect(response.headers['server-timing']).toContain(readsSource ? 'fulfillment-source' : 'fulfillment-snapshot');
      expect(spy).toHaveBeenCalledTimes(Number(readsSource));
    }
    await list({ view: 'table' }, 'forbidden').expect(403);
  } finally {
    spy.mockRestore();
    if (previous === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous;
  }
});

test('item handoff keeps every submission identity and enforces shop-specific list and detail grants', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const previous = { rbac: process.env.ACTION_RBAC_ENABLED, snapshot: process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED };
  const scope = (shopId, ...permissions) => ({ scopeType: 'shop', scopeId: String(shopId), permissions });
  const grant = (...scopes) => { contexts.handoff = { actionRbac: true, scopes }; };
  const fulfill = 'FULFILLMENT:LIST';
  const handoff = 'VENDOR_SUBMISSIONS:LIST';
  const shipments = 'SHIPMENTS:LIST';
  const orderId = id();
  const records = ['READY', 'FAILED', 'NEEDS_REVIEW', 'CANCELLED', 'SUBMITTED'].map((status) => submission({
    status, orderId, orderItemId: id(), provider: 'TWINKLPRINT',
    payloadSnapshot: {
      orderItem: { sku: 'SKU-' + status }, vendorProduct: { vendor: { id: String(apiVendor), name: 'Print' } },
    },
    vendorExternalOrderId: status === 'SUBMITTED' ? 'external' : null,
    submittedResponse: { message: 'Vendor error', awaitingPaymentAmount: 2500, secret: 'hidden' },
  }));
  const collection = mongoose.connection.collection('vendorsubmissions');
  const detail = value => request(app).get('/api/vendor-submissions/' + value).set('x-test-account', 'handoff');
  try {
    process.env.ACTION_RBAC_ENABLED = 'true';
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    await collection.insertMany(records);
    await service.rebuildSnapshot();
    grant(scope(shopA, fulfill));
    await list({}, 'handoff').expect(403);
    grant(scope(shopA, fulfill), scope(shopB, handoff, shipments));
    await list({}, 'handoff').expect(403);
    grant(scope(shopA, fulfill, handoff), scope(shopB, fulfill, shipments));
    for (const fresh of [false, true]) {
      const response = await list({ view: 'table', fresh }, 'handoff').expect(200);
      expect(response.headers['server-timing']).toContain(fresh ? 'fulfillment-source' : 'fulfillment-snapshot');
      const { items } = response.body.data;
      const order = items.find(row => row.orderId === String(orderId));
      expect(order.submissions).toHaveLength(records.length);
      expect(order.shipments).toEqual([]);
      for (const record of records) {
        const { status } = record;
        const item = order.submissions.find(row => row.id === String(record._id));
        expect(item).toMatchObject({
          orderItemId: String(record.orderItemId), status, sku: 'SKU-' + status, vendorId: String(apiVendor), vendorName: 'Print',
        });
        if (status === 'SUBMITTED') expect(item.awaitingPaymentAmount).toBe(2500);
        if (status === 'FAILED') expect(item.failureDetails[0].message).toBe('Vendor error');
        expect(item).not.toHaveProperty('payloadSnapshot');
        expect(item).not.toHaveProperty('submittedResponse');
      }
      expect(items.find(row => row.orderId === String(deliveredOrder)).submissions).toEqual([]);
    }
    await detail(records[0]._id).expect(403);
    grant(scope(shopA, fulfill, handoff, 'VENDOR_SUBMISSIONS:READ'));
    const result = await detail(records[0]._id).expect(200);
    expect(result.body.data).not.toHaveProperty('payloadSnapshot');
    await detail(deliveredSubmission).expect(403);
  } finally {
    delete contexts.handoff;
    if (previous.rbac === undefined) delete process.env.ACTION_RBAC_ENABLED;
    else process.env.ACTION_RBAC_ENABLED = previous.rbac;
    if (previous.snapshot === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous.snapshot;
    await collection.deleteMany({ orderId });
  }
});

test('uses the source when the snapshot expires and replaces a deleted order on refresh', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const state = mongoose.connection.collection('fulfillment_order_snapshots');
  const records = mongoose.connection.collection('vendorsubmissions');
  const removed = await records.findOne({ orderId: readyOrder });
  const previous = process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
  try {
    await service.rebuildSnapshot();
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    const query = { progress: 'READY', view: 'table' };
    expect((await list(query).expect(200)).body.data.pagination.total).toBe(1);
    await records.deleteOne({ _id: removed._id });
    expect((await list({ ...query, fresh: true }).expect(200)).body.data.pagination.total).toBe(0);
    await state.updateOne({ _id: 'state' }, { $set: { builtAt: new Date(0) } });
    expect((await list(query).expect(200)).body.data.pagination.total).toBe(0);
    await service.rebuildSnapshot();
    expect((await list(query).expect(200)).body.data.pagination.total).toBe(0);
    expect(await state.countDocuments({ '_id.orderId': readyOrder })).toBe(0);
  } finally {
    await records.replaceOne({ _id: removed._id }, removed, { upsert: true });
    if (previous === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous;
  }
});

test('manual handoff eligibility and tracking details use scoped live and snapshot rows', async () => {
  const service = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
  const port = require('../../src/modules/vendorSubmission/public');
  const vendorId = id();
  const native = id();
  const invalid = id();
  const implicit = id();
  const bound = id();
  const generic = id();
  const inactive = id();
  const lng = id();
  const orphan = id();
  const manualOrder = id();
  const make = (vendor, provider = null) => submission({
    orderId: manualOrder, orderItemId: id(), status: provider ? 'SUBMITTED' : 'READY', provider,
    vendorExternalOrderId: provider ? '000321' : null,
    payloadSnapshot: { orderItem: { sku: 'SKU-1' }, vendorProduct: { vendor: { id: String(vendor), name: 'Print' } } },
  });
  const ready = make(vendorId);
  const recorded = make(vendorId, 'MANUAL');
  recorded.payloadSnapshot.orderItemSnapshot = recorded.payloadSnapshot.orderItem;
  delete recorded.payloadSnapshot.orderItem;
  const configless = { ...make(implicit), orderId: id() };
  const vendor = (_id, overrides) => ({ _id, code: String(_id), status: 'ACTIVE', ...overrides });
  await mongoose.connection.collection('vendors').insertMany([
    vendor(vendorId), vendor(native), vendor(invalid), vendor(implicit), vendor(generic),
    vendor(lng, { code: 'LNG_GROUP' }), vendor(bound, { providerKey: 'MERCHIZE' }), vendor(inactive, { status: 'INACTIVE' }),
  ]);
  const vendors = require('../../src/modules/vendor/services/vendor.service');
  await expect(vendors.updateVendorIntegrationConfig(String(vendorId), { mode: 'MANUAL' }, { system: true }))
    .resolves.toMatchObject({ mode: 'MANUAL', providerKey: null });
  await mongoose.connection.collection('vendorintegrationconfigs').insertMany([
    { vendorId: native, mode: 'NATIVE', adapterKey: 'MERCHIZE', status: 'DISCONNECTED', apiKeyEncrypted: 'private' },
    { vendorId: generic, mode: 'GENERIC_API', providerKey: 'CUSTOM', status: 'DISCONNECTED' },
    { vendorId: orphan, mode: 'MANUAL' },
    { vendorId: invalid, mode: 'MANUAL', providerKey: 'MERCHIZE' },
  ]);
  await mongoose.connection.collection('vendorsubmissions').insertMany([
    ready, recorded, configless, make(native), make(invalid), make(id()), make(lng),
    make(bound), make(generic), make(inactive), make(orphan), make(null),
  ]);
  const previous = process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
  try {
    await service.rebuildSnapshot();
    process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = 'true';
    for (const fresh of [false, true]) {
      const response = await list({ view: 'table', fresh }).expect(200);
      expect(response.headers['server-timing']).toContain(fresh ? 'fulfillment-source' : 'fulfillment-snapshot');
      const rows = response.body.data.items.find(row => row.orderId === String(manualOrder)).submissions;
      const implicitRow = response.body.data.items.find(row => row.orderId === String(configless.orderId));
      expect(implicitRow.submissions[0]).toMatchObject({ manual: true, vendorId: String(implicit) });
      expect(rows.filter(row => row.manual)).toHaveLength(2);
      for (const record of [ready, recorded]) {
        expect(rows.find(row => row.id === String(record._id))).toMatchObject({
          manual: true, vendorId: String(vendorId), sku: 'SKU-1', orderItemId: String(record.orderItemId),
        });
      }
    }
    const filtered = await list({ view: 'table', provider: 'MANUAL', progress: 'READY', limit: 1 }).expect(200);
    expect(filtered.body.data.pagination.total).toBe(2);
    expect(await port.listManualTrackingDetails([recorded._id])).toEqual([{
      id: String(recorded._id), vendorId: String(vendorId), vendorName: 'Print', sku: 'SKU-1',
      orderItemId: String(recorded.orderItemId), shopId: String(shopA), status: 'SUBMITTED', provider: 'MANUAL',
    }]);
    await expect(port.listTrackingDiscoveryPage({ provider: 'MANUAL' }, { system: true }))
      .resolves.toMatchObject({ ids: [] });
    await vendors.updateVendorIntegrationConfig(String(native), { mode: 'MANUAL' }, { system: true });
    expect(await mongoose.connection.collection('vendorintegrationconfigs').findOne({ vendorId: native }))
      .toMatchObject({ mode: 'MANUAL', providerKey: null, adapterKey: null, apiKeyEncrypted: null });
    expect(await vendors.listManualVendorIds([String(native)])).toEqual([String(native)]);
  } finally {
    if (previous === undefined) delete process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED;
    else process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED = previous;
  }
});
