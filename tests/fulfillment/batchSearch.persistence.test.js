const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const auth = require('../../src/modules/auth/public');

jest.setTimeout(60000);
const id = () => new mongoose.Types.ObjectId();
const shopId = id();
const first = { shopId, orderId: id(), orderItemId: id() };
const second = { shopId, orderId: id(), orderItemId: id() };
const hidden = { shopId: id(), orderId: id(), orderItemId: id() };
const permissions = ['PRODUCTION:WRITE', 'SHIPMENTS:WRITE', 'SHIPMENTS:READ', 'VENDOR_SUBMISSIONS:READ', 'ORDERS:READ'];
let db;
let app;

beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri('operations_batch_search_test'));
  const insert = (name, rows) => mongoose.connection.collection(name).insertMany(rows);
  const links = [first, second, hidden];
  const submissionIds = links.map(() => id());
  const createdAt = new Date('2022-01-01');
  await Promise.all([
    insert('orders', links.map((row, i) => ({ _id: row.orderId, shopId: row.shopId, externalOrderId: 'ID-' + i }))),
    insert('orderitems', links.map(({ orderItemId, ...row }, i) => ({ ...row, _id: orderItemId, sku: 'SKU-' + i }))),
    insert('productiontasks', links.map((row, i) => ({ ...row, status: 'SENT_TO_VENDOR', createdAt,
      orderItemSnapshot: { externalOrderId: 'ID-' + i, sku: 'SKU-' + i } }))),
    insert('vendorsubmissions', links.map((row, i) => ({ ...row, _id: submissionIds[i], status: 'SUBMITTED',
      vendorOrderCode: 'CODE-' + i, payloadSnapshot: { vendorClientOrderId: 'REF-' + i }, createdAt }))),
    insert('shipments', [...links, first].map((row, i) => ({ ...row, vendorSubmissionId: submissionIds[i] || id(), status: 'SHIPPED', createdAt,
      trackingNumber: 'TRACK.' + i, vendorOrderReference: 'REF-' + i,
      marketplaceConfirmationStatus: i === 3 ? 'CONFIRMED' : 'PENDING' }))),
  ]);
  jest.spyOn(auth, 'authenticate').mockImplementation((req, res, next) => {
    req.auth = req.get('limited')
      ? { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['VENDOR_SUBMISSIONS:READ'] }] }
      : { permissions };
    next();
  });
  app = require('../../src/app')();
});

afterAll(async () => {
  jest.restoreAllMocks();
  await mongoose.disconnect();
  await db?.stop();
});

function batch(path, field, values, query = {}) {
  return request(app).post('/api/' + path + '/_search').query({ shopId: String(shopId), ...query })
    .send({ batchSearch: { field, values } });
}

test.each(['production/tasks', 'shipments', 'vendor-submissions', 'fulfillment/orders',
  'integration/amazon-tracking-submissions/tracking-orders'])('%s matches all accessible rows before pagination', async path => {
  const { body } = await batch(path, 'sku', ['SKU-0', 'SKU-1', 'SKU-2', 'SKU'], { limit: 1 }).expect(200);
  expect(body.data.items).toHaveLength(1);
  expect(body.data.batchMatched.sort()).toEqual(['SKU-0', 'SKU-1']);
});

test('shipment batch keeps exact row identity and honors dates explicitly reapplied', async () => {
  const terms = ['TRACK.0', 'TRACK.2', 'TRACKx0'];
  const { body } = await batch('shipments', 'tracking', terms).expect(200);
  expect(body.data.pagination.total).toBe(1);
  expect(body.data.batchMatched).toEqual(['TRACK.0']);
  const dated = await batch('shipments', 'tracking', terms, { dateFrom: '2024-01-01' }).expect(200);
  expect(dated.body.data.batchMatched).toEqual([]);
  const summary = await batch('shipments/summary', 'tracking', terms).expect(200);
  expect(summary.body.data.total).toBe(1);
  const csv = await batch('shipments/export.csv', 'tracking', terms).expect(200);
  expect(csv.text).toContain('TRACK.0');
  expect(csv.text).not.toContain('TRACK.3');
});

test('fulfillment retains sibling packages while hiding inaccessible tracking matches', async () => {
  const terms = ['TRACK.0', 'TRACK.2'];
  const { body } = await batch('fulfillment/orders', 'tracking', terms).expect(200);
  expect(body.data.batchMatched).toEqual(['TRACK.0']);
  expect(body.data.items[0].shipments).toHaveLength(2);
  const limited = await batch('fulfillment/orders', 'tracking', terms).set('limited', 'true').expect(200);
  expect(limited.body.data).toMatchObject({ items: [], batchMatched: [] });
});

test('tracking center ignores confirmed siblings in pending batch feedback', async () => {
  const { body } = await batch('integration/amazon-tracking-submissions/tracking-orders', 'tracking',
    ['TRACK.0', 'TRACK.3']).expect(200);
  expect(body.data.batchMatched).toEqual(['TRACK.0']);
});

test('single vendor search does not inherit a cancelled sibling reference', async () => {
  await mongoose.connection.collection('vendorsubmissions').insertOne({
    ...first, status: 'CANCELLED', vendorOrderCode: 'RETIRED-ONLY', createdAt: new Date(),
  });
  const { body } = await request(app).get('/api/vendor-submissions').query({ search: 'RETIRED-ONLY' }).expect(200);
  expect(body.data.items).toEqual([]);
  const tracked = await request(app).get('/api/vendor-submissions').query({ search: 'TRACK.0' }).expect(200);
  expect(tracked.body.data.items).toHaveLength(1);
  const sibling = await batch('vendor-submissions', 'tracking', ['TRACK.3']).expect(200);
  expect(sibling.body.data.batchMatched).toEqual([]);
});

test('vendor references include vendor client IDs and order codes', async () => {
  const { body } = await batch('vendor-submissions', 'vendor', ['REF-0', 'CODE-1', 'CODE-2']).expect(200);
  expect(body.data.batchMatched.sort()).toEqual(['CODE-1', 'REF-0']);
  const single = await request(app).get('/api/vendor-submissions').query({ search: 'ref-0' }).expect(200);
  expect(single.body.data.pagination.total).toBe(1);
});

test('recheck selection only includes pending shipments in matched orders', async () => {
  const shipments = [first, second].map(link => ({ ...link, _id: id(), vendorSubmissionId: id(),
    provider: 'LNG_GROUP', status: 'TRACKING_PENDING' }));
  await mongoose.connection.collection('shipments').insertMany(shipments);
  const path = 'fulfillment/pending-tracking/shipment-ids';
  const { body } = await batch(path, 'sku', ['SKU-1'], { provider: 'LNG_GROUP' }).expect(200);
  expect(body.data.shipmentIds).toEqual([String(shipments[1]._id)]);
  const empty = await batch(path, 'sku', ['NO-SUCH-ITEM'], { provider: 'LNG_GROUP' }).expect(200);
  expect(empty.body.data.shipmentIds).toEqual([]);
});

test('production queue and totals respect tracking matches', async () => {
  for (const path of ['production/tasks/queue-summary', 'production/tasks/summary']) {
    const { body } = await batch(path, 'tracking', ['TRACK.0']).expect(200);
    expect(body.data.total).toBe(1);
  }
});
