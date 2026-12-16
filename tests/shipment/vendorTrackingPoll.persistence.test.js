const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const shipments = require('../../src/modules/shipment/repositories/shipment.repository');
const polls = require('../../src/modules/shipment/repositories/vendorTrackingPoll.repository');
const shipmentService = require('../../src/modules/shipment/services/shipment.service');
const VendorSubmission = require('../../src/modules/vendorSubmission/models/vendorSubmission.model');
const vendorSubmission = require('../../src/modules/vendorSubmission/public');
const { withOrderOperation } = require('../../src/modules/order/services/orderOperationAudit.service');

jest.setTimeout(120000);
let db;
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

test('manual label stays off the upload queue and only one concurrent dispatch can commit', async () => {
  const oid = () => new mongoose.Types.ObjectId();
  const shopId = oid();
  const orderId = oid();
  const orderItemId = oid();
  const vendorSubmissionId = oid();
  const externalOrderId = '111-2222222-3333331';
  const auth = { permissions: ['SHIPMENTS:WRITE', 'VENDOR_SUBMISSIONS:READ'], accountId: String(oid()) };
  const identity = { orderId, orderItemId, shopId, provider: 'MANUAL', vendorExternalOrderId: 'PO-01' };
  const dbCollection = name => mongoose.connection.collection(name);
  await dbCollection('orders').insertOne({
    _id: orderId, shopId, externalOrderId, salesChannelCode: 'AMAZON', orderedAt: new Date('2025-01-01'),
  });
  await dbCollection('orderitems').insertOne({
    _id: orderItemId, orderId, shopId, salesChannelCode: 'AMAZON', status: 'TRACKING_PENDING',
    externalOrderId, externalItemId: '1234567890', quantity: 1,
  });
  await VendorSubmission.collection.insertOne({
    ...identity, _id: vendorSubmissionId, status: 'SUBMITTED', productionTaskId: oid(),
    payloadSnapshot: { orderItem: { externalOrderId, sku: 'POLO' }, vendorProduct: { vendor: { id: String(oid()), name: 'Manual' } } },
  });
  const current = await shipmentService.createFromVendorSubmission(String(vendorSubmissionId), auth);
  const input = { carrier: 'UPS', vendorShipMethod: 'UPS Ground', trackingNumber: '1Z1234567890' };
  const { items } = await shipmentService.previewManualTracking({ rows: [{ ...input, externalOrderId }] }, auth);
  expect(items[0]).toMatchObject({ issue: null, candidates: [{ id: current.id, sku: 'POLO' }] });
  const pending = await shipmentService.updateManualTracking(current.id, { ...input, expectedUpdatedAt: current.updatedAt }, auth);
  expect(await shipments.findReadyForMarketplaceUpload(shopId)).toEqual([]);
  expect(await dbCollection('orderitems').findOne({ _id: orderItemId })).toMatchObject({ status: 'TRACKING_PENDING' });
  const confirm = trackingNumber => shipmentService.updateManualTracking(current.id, {
    ...input, trackingNumber, expectedUpdatedAt: pending.updatedAt, shipDate: '2025-02-02', replace: true,
  }, auth);
  const results = await Promise.allSettled([confirm('1Z1234567890'), confirm('1Z1234567891')]);
  expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(row => row.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
  expect(await shipments.findReadyForMarketplaceUpload(shopId)).toMatchObject([{
    vendorShipDate: '2025-02-02', reportedShippedAt: new Date('2025-02-02'), marketplaceConfirmationStatus: 'PENDING',
  }]);
  expect(await dbCollection('orderitems').findOne({ _id: orderItemId })).toMatchObject({ status: 'SHIPPED' });
  expect(await dbCollection('ordertimelines').countDocuments({ orderItemId, eventType: 'TRACKING_AVAILABLE' })).toBe(1);

  const amazon = require('../../src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service');
  const agentId = oid();
  await dbCollection('extensionagents').insertOne({ _id: agentId, shopId });
  const queue = () => amazon.createSubmission({
    agentId: String(agentId), shopId: String(shopId), shipmentIds: [current.id],
  }, { system: true });
  const queued = await queue();
  expect(queued.commandId).toBeTruthy();
  expect(await shipments.findById(current.id)).toMatchObject({ marketplaceConfirmationStatus: 'SUBMITTED' });
  await expect(queue()).rejects.toMatchObject({ statusCode: 409 });
  expect(await dbCollection('extensioncommands').countDocuments({ agentId })).toBe(1);
});

test('duplicate discovery, competing workers and expired leases converge across restart', async () => {
  const id = new mongoose.Types.ObjectId();
  const now = new Date();
  await polls.discover([id], now);
  await polls.discover([id], now);
  const [a, b] = await Promise.all(['first', 'other'].map(token => polls.claim(id, token, now)));
  expect([a,b].filter(Boolean)).toHaveLength(1);
  const winner = a || b;
  const later = new Date(winner.leaseExpiresAt.getTime() + 1);
  await mongoose.disconnect();
  await mongoose.connect(db.getUri());
  expect(await polls.remember(id, winner.leaseToken, { trackingNumber: 'survives-restart' })).toBe(true);
  const recovered = await polls.claim(id, 'recovered', later);
  expect(recovered.pendingUpdate.trackingNumber).toBe('survives-restart');
  expect(await polls.finish(id, winner.leaseToken, 'STALE', null, later)).toBe(false);
  expect(await polls.finish(id, 'recovered', 'TRACKED', null, later)).toBe(true);
  expect(await polls.due(10,later)).toEqual([]);
});

test('a paused application cannot overwrite the replacement worker or commit a partial shipment write', async () => {
  const id = new mongoose.Types.ObjectId();
  const now = new Date();
  await polls.discover([id], now);
  const original = await polls.claim(id, 'slow', now);
  const record = await shipments.create({
    vendorSubmissionId: id, orderId: new mongoose.Types.ObjectId(),
    orderItemId: new mongoose.Types.ObjectId(), shopId: new mongoose.Types.ObjectId(),
  });
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const stale = paused.then(() => polls.withOwnedWrite(id, 'slow', session =>
    shipments.updateTrackingIfNotDelivered(record._id, { trackingNumber: 'obsolete' }, session)));
  await polls.claim(id, 'new', new Date(original.leaseExpiresAt.getTime() + 1));
  await polls.withOwnedWrite(id, 'new', session =>
    shipments.updateTrackingIfNotDelivered(record._id, { trackingNumber: 'current' }, session));
  resume();
  await expect(stale).rejects.toMatchObject({ code: 'TRACKING_LEASE_LOST' });
  await expect(polls.withOwnedWrite(id, 'new', async session => {
    await shipments.updateTrackingIfNotDelivered(record._id, { trackingNumber: 'rolled-back' }, session);
    throw new Error('interrupt transaction');
  })).rejects.toThrow('interrupt transaction');
  expect((await shipments.findById(record._id)).trackingNumber).toBe('current');
});

test('provider dispatch and monitoring distinguish leases, due and retry state', async () => {
  const now = new Date();
  const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  await polls.discover([ids[0]], now, 'LNG_GROUP');
  await polls.discover([ids[1]], now, 'MANGOTEE');
  expect((await polls.due(50, now, 'LNG_GROUP')).map(r => String(r._id))).toEqual([String(ids[0])]);
  await polls.claim(ids[0], 'active', now);
  await polls.claim(ids[1], 'retry', now);
  await polls.finish(ids[1], 'retry', 'RATE_LIMITED', new Date(+now + 60000), now, 1);
  const stats = await polls.summarizeByProvider(now);
  expect(stats.find(r => r._id === 'LNG_GROUP')).toMatchObject({ processing: 1, waiting: 0 });
  expect(stats.find(r => r._id === 'MANGOTEE')).toMatchObject({ scheduled: 1, errors: 1, waiting: 0 });
});


test.each(['tracking', 'cancellation'])('rematch and tracking serialize when %s commits first', async first => {
  const id = new mongoose.Types.ObjectId();
  const orderId = new mongoose.Types.ObjectId();
  const orderItemId = new mongoose.Types.ObjectId();
  const shopId = new mongoose.Types.ObjectId();
  const auth = { system: true };
  const identity = { provider: 'MANGOTEE', vendorExternalOrderId: 'receipt' };
  await VendorSubmission.collection.insertOne({ _id: id, productionTaskId: new mongoose.Types.ObjectId(), orderId, orderItemId, shopId, status: 'SUBMITTED', ...identity });
  const document = { vendorSubmissionId: id, orderId, orderItemId, shopId };
  const guard = shipmentService.guardedVendorTrackingWrite({ id: String(id), ...identity });
  const writeTracking = () => guard.write(session => shipments.create({
    ...document, status: 'SHIPPED', carrier: 'USPS', trackingNumber: 'already-shipped',
  }, session));
  const cancel = () => withOrderOperation(async session => {
    await vendorSubmission.cancelAfterExternalCancellation(String(id), { cancelReason: 'Vendor declined' }, auth, session);
    await shipmentService.cancelUntrackedForVendorRematch(String(id), 'Vendor declined', auth, session);
  });

  if (first === 'tracking') {
    await writeTracking();
    await expect(cancel()).rejects.toMatchObject({ statusCode: 409 });
    expect((await VendorSubmission.findById(id).lean()).status).toBe('SUBMITTED');
    expect((await shipments.findActiveByVendorSubmission(id)).trackingNumber).toBe('already-shipped');
  } else {
    await mongoose.connection.collection('orderitems').insertOne({ _id: orderItemId, orderId, shopId });
    const pending = await shipments.create({ ...document, status: 'TRACKING_PENDING' });
    await cancel();
    await expect(writeTracking()).rejects.toMatchObject({ details: { reason: 'NO_LONGER_ELIGIBLE' } });
    expect((await VendorSubmission.findById(id).lean()).status).toBe('CANCELLED');
    expect(await shipments.findById(pending._id)).toMatchObject({ status: 'CANCELLED', trackingNumber: null });
    await cancel();
    expect(await mongoose.connection.collection('ordertimelines').find({ orderItemId }).toArray()).toMatchObject([{
      eventType: 'SHIPMENT_CANCELLED',
      source: 'SHIPMENT',
      idempotencyKey: `SHIPMENT_STATUS:${pending._id}:CANCELLED`,
      metadata: { reason: 'Vendor declined' },
    }]);
  }
});

test('discovery reopens previously blocked BurgerPrints polls', async () => {
  const id = new mongoose.Types.ObjectId();
  const now = new Date();
  await polls.discover([id], now, 'BURGERPRINTS');
  await polls.claim(id, 'old', now);
  await polls.finish(id, 'old', 'MANUAL_TRACKING_ALLOCATION_REQUIRED', null, now);
  await polls.discover([id], now, 'BURGERPRINTS');
  expect(await polls.claim(id, 'new', now)).toBeTruthy();
});

test('finds submitted vendor order siblings without bundle metadata and excludes unrelated rows', async () => {
  const objectId = () => new mongoose.Types.ObjectId();
  const scope = { shopId: objectId(), orderId: objectId(), provider: 'MANGOTEE', vendorExternalOrderId: 'X' };
  const rows = [{}, {}, { status: 'CANCELLED' }, { provider: 'LENFUL' }, { orderId: objectId() },
    { shopId: objectId() }, { vendorExternalOrderId: 'Y' }].map(overrides => ({
    _id: objectId(), productionTaskId: objectId(), orderItemId: objectId(), status: 'SUBMITTED', ...scope, ...overrides,
  }));
  await VendorSubmission.collection.insertMany(rows);
  const ids = await vendorSubmission.listTrackingSiblingIds(scope);
  expect(ids.sort()).toEqual(rows.slice(0, 2).map(row => String(row._id)).sort());
});

test('first tracking date follows the exact shipment, shop, order and current tracking number', async () => {
  const id = new mongoose.Types.ObjectId();
  const orderId = new mongoose.Types.ObjectId();
  const shopId = new mongoose.Types.ObjectId();
  const trackingNumber = '9234690384072901271339';
  const events = [{ shopId: new mongoose.Types.ObjectId() }, { metadata: { trackingNumber: 'OLD' } },
    { orderId: new mongoose.Types.ObjectId() }, {}, {}].map((overrides, i) => ({
    shopId, orderId, eventType: 'TRACKING_AVAILABLE', source: 'SHIPMENT', metadata: { trackingNumber },
    idempotencyKey: `SHIPMENT_TRACKING_AVAILABLE:${id}:${i}`, createdAt: new Date(2025, 1, i + 1), ...overrides,
  }));
  await mongoose.connection.collection('ordertimelines').insertMany(events.reverse());
  const dates = await require('../../src/modules/order/public').firstTrackingDates([{ _id: id, orderId, shopId, trackingNumber }]);
  expect(dates.get(String(id))).toEqual(new Date(2025, 1, 4));
});
