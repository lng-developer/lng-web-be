const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const config = require('../../src/config');
const orderPublic = require('../../src/modules/order/public');
const shipments = require('../../src/modules/shipment/repositories/shipment.repository');
const polls = require('../../src/modules/shipment/repositories/vendorTrackingPoll.repository');
const shipmentService = require('../../src/modules/shipment/services/shipment.service');
const ExtensionAgent = require('../../src/modules/integration/extensionCommand/models/extensionAgent.model');
const VendorSubmission = require('../../src/modules/vendorSubmission/models/vendorSubmission.model');
const vendorSubmission = require('../../src/modules/vendorSubmission/public');
const { withOrderOperation } = require('../../src/modules/order/services/orderOperationAudit.service');

jest.setTimeout(120000);
let db;
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
  await ExtensionAgent.init();
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

async function createTrackingAgent(shopId) {
  const agent = await ExtensionAgent.create({
    shopId, extensionTokenId: new mongoose.Types.ObjectId(), clientId: 'tracking-' + shopId,
    label: 'Tracking test', lastSeenAt: new Date(),
  });
  return agent._id;
}

async function createManualShipment(externalOrderId, provider = 'MANUAL') {
  const oid = () => new mongoose.Types.ObjectId();
  const shopId = oid();
  const orderId = oid();
  const orderItemId = oid();
  const vendorSubmissionId = oid();
  const auth = { permissions: ['SHIPMENTS:WRITE', 'VENDOR_SUBMISSIONS:READ'], accountId: String(oid()) };
  const identity = { orderId, orderItemId, shopId, provider, vendorExternalOrderId: 'PO-01' };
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
  return { oid, shopId, orderItemId, auth, dbCollection, current, input };
}

test('a four-item LNG import rolls back a late conflict and corrects all four together on retry', async () => {
  const externalOrderId = '111-2222222-3333366';
  const { oid, shopId, orderItemId, auth, dbCollection, input } = await createManualShipment(externalOrderId, 'LNG_GROUP');
  const item = await dbCollection('orderitems').findOne({ _id: orderItemId });
  const source = await VendorSubmission.collection.findOne({ orderItemId });
  for (let index = 1; index < 4; index++) {
    const next = oid();
    const subId = oid();
    await dbCollection('orderitems').insertOne({ ...item, _id: next, externalItemId: String(1234567890 + index) });
    await VendorSubmission.collection.insertOne({ ...source, _id: subId, orderItemId: next, productionTaskId: oid() });
    await shipmentService.createFromVendorSubmission(String(subId), auth);
  }
  const row = { ...input, externalOrderId, shipDate: '2025-02-02' };
  const preview = async data => (await shipmentService.previewManualTracking({
    rows: [data], replaceExisting: true, shopId: String(shopId),
  }, auth)).items[0];
  const apply = ([first, ...rest], values) => shipmentService.updateManualTracking(first.id, {
    ...values, expectedUpdatedAt: first.updatedAt,
    additionalShipments: rest.map(x => ({ id: x.id, expectedUpdatedAt: x.updatedAt })),
  }, auth);
  const match = await preview(row);
  expect(match).toMatchObject({ issue: null, grouped: true });
  expect(match.candidates).toHaveLength(4);
  const guard = jest.spyOn(vendorSubmission, 'guardSubmittedTrackingWrite');
  try {
    guard.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(apply(match.candidates, row)).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    guard.mockRestore();
  }
  expect(await dbCollection('shipments').countDocuments({ shopId, trackingNumber: null })).toBe(4);
  await apply(match.candidates, row);
  await shipments.updateMarketplaceConfirmation(match.candidates.map(x => x.id), { status: 'FAILED', submissionId: oid() });
  const changed = { ...row, trackingNumber: '1Z1234567899' };
  const next = await preview(changed);
  expect(next).toMatchObject({ issue: null, grouped: true, replace: true });
  await apply(next.candidates, { ...changed, replace: true, importReplacement: true, note: 'Correct package label' });
  expect(await dbCollection('shipments').countDocuments({
    shopId, trackingNumber: changed.trackingNumber, trackingChanged: true, marketplaceConfirmationStatus: 'PENDING',
  })).toBe(4);
});

test('manual label stays off the upload queue and only one concurrent dispatch can commit', async () => {
  const externalOrderId = '111-2222222-3333331';
  const { shopId, orderItemId, auth, dbCollection, current, input } = await createManualShipment(externalOrderId);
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
  const agentId = await createTrackingAgent(shopId);
  const queue = () => amazon.createSubmission({
    agentId: String(agentId), shopId: String(shopId), shipmentIds: [current.id],
  }, { system: true });
  const queued = await queue();
  expect(queued.commandId).toBeTruthy();
  expect(await shipments.findById(current.id)).toMatchObject({ marketplaceConfirmationStatus: 'SUBMITTED' });
  await expect(queue()).rejects.toMatchObject({ statusCode: 409 });
  expect(await dbCollection('extensioncommands').countDocuments({ agentId })).toBe(1);
});

test('with audit off a confirmed provisional correction requires history and rolls back on history failure', async () => {
  const { current, input, auth, dbCollection, orderItemId } = await createManualShipment('111-2222222-3333377', 'LNG_GROUP');
  const shipDate = '2025-02-02';
  await shipmentService.updateManualTracking(current.id, { ...input, shipDate, expectedUpdatedAt: current.updatedAt }, auth);
  await shipments.updateMarketplaceConfirmation([current.id], { status: 'CONFIRMED', confirmedAt: new Date() });
  const before = await shipments.findById(current.id);
  const trackingNumber = '1Z1234567892';
  const note = 'Vendor reissued the label';
  const correct = () => shipmentService.updateManualTracking(current.id, {
    ...input, trackingNumber, shipDate, note, expectedUpdatedAt: before.updatedAt, replace: true, reopenConfirmed: true,
  }, auth);
  const previous = config.auditEventsEnabled;
  const history = jest.spyOn(orderPublic, 'appendTimelineOnce').mockRejectedValueOnce(new Error('history unavailable'));
  try {
    config.auditEventsEnabled = false;
    await expect(correct()).rejects.toThrow('history unavailable');
    expect(await shipments.findById(current.id)).toMatchObject({
      trackingNumber: input.trackingNumber, marketplaceConfirmationStatus: 'CONFIRMED', updatedAt: before.updatedAt,
    });
    await correct();
    expect(await shipments.findById(current.id)).toMatchObject({
      trackingNumber, marketplaceConfirmationStatus: 'PENDING', trackingChanged: true, awaitingVendorTracking: true,
    });
    expect(await dbCollection('ordertimelines').find({
      orderItemId, eventType: 'TRACKING_AVAILABLE', 'metadata.trackingNumber': trackingNumber,
    }).toArray()).toMatchObject([{
      actorId: new mongoose.Types.ObjectId(auth.accountId), createdAt: expect.any(Date),
      metadata: { previousTrackingNumber: input.trackingNumber, reason: note, carrier: input.carrier },
    }]);
    expect(await dbCollection('auditevents').countDocuments({
      entityId: current.id, 'changes.marketplaceConfirmationStatus.from': 'CONFIRMED',
    })).toBe(0);
  } finally {
    history.mockRestore();
    config.auditEventsEnabled = previous;
  }
});

test('a confirmed correction records one revision and only the new code can be queued again', async () => {
  const { oid, shopId, orderItemId, auth, dbCollection, current, input } = await createManualShipment('111-2222222-3333332');
  const amazon = require('../../src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service');
  const shipDate = '2025-02-02';
  await shipmentService.updateManualTracking(current.id, {
    ...input, shipDate, expectedUpdatedAt: current.updatedAt, note: 'Original note',
  }, auth);
  const previousBatch = oid();
  await shipments.updateMarketplaceConfirmation([current.id], {
    status: 'CONFIRMED', confirmedAt: new Date(), submissionId: previousBatch,
  });
  const before = await shipments.findById(current.id);
  expect(await shipments.findReadyForMarketplaceUpload(shopId)).toEqual([]);
  const note = 'Vendor reissued the label';
  const correct = trackingNumber => shipmentService.updateManualTracking(current.id, {
    ...input, trackingNumber, shipDate, note, expectedUpdatedAt: before.updatedAt, replace: true, reopenConfirmed: true,
  }, auth);
  const attempts = await Promise.allSettled([correct('1Z1234567892'), correct('1Z1234567893')]);
  expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find(result => result.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
  const { trackingNumber } = attempts.find(result => result.status === 'fulfilled').value;
  expect(await shipments.findReadyForMarketplaceUpload(shopId)).toMatchObject([{
    trackingNumber, status: 'SHIPPED', marketplaceConfirmationStatus: 'PENDING',
    marketplaceConfirmedAt: null, marketplaceSubmissionId: null, note: 'Original note',
  }]);
  const events = await dbCollection('auditevents').find({
    entityId: current.id, 'changes.marketplaceConfirmationStatus.from': 'CONFIRMED',
  }).toArray();
  expect(events).toMatchObject([{
    actorAccountId: new mongoose.Types.ObjectId(auth.accountId), createdAt: expect.any(Date),
    changes: { trackingNumber: { from: input.trackingNumber, to: trackingNumber },
      marketplaceConfirmationStatus: { from: 'CONFIRMED', to: 'PENDING' } },
    metadata: { reasonProvided: true, previousMarketplaceSubmissionId: String(previousBatch) },
  }]);
  expect(JSON.stringify(events)).not.toContain(note);
  expect(await dbCollection('ordertimelines').findOne({
    orderItemId, eventType: 'TRACKING_AVAILABLE', 'metadata.trackingNumber': trackingNumber,
  })).toMatchObject({ metadata: { previousTrackingNumber: input.trackingNumber, reason: note } });
  const preview = await amazon.listTrackingOrders({
    shopId: String(shopId), page: 1, limit: 20, filter: 'PENDING', includeAmazonPreview: true,
  }, { system: true });
  expect(preview.items).toMatchObject([{ shipments: [{
    status: 'PENDING', trackingChanged: true, amazonPreview: { trackingNumber, isReady: true },
  }] }]);
  const agentId = await createTrackingAgent(shopId);
  await amazon.createSubmission({
    agentId: String(agentId), shopId: String(shopId), shipmentIds: [current.id],
  }, { system: true });
  const late = await shipments.updateMarketplaceConfirmation([current.id], {
    status: 'CONFIRMED', expectedSubmissionId: previousBatch, confirmedAt: new Date(),
  });
  expect(late.matchedCount).toBe(0);
  expect(await shipments.findById(current.id)).toMatchObject({ trackingNumber, marketplaceConfirmationStatus: 'SUBMITTED' });
});

test('API import remains discoverable, waits for the Amazon result and reopens only the corrected code', async () => {
  const externalOrderId = '111-2222222-3333391';
  const { shopId, current, input, auth, dbCollection, orderItemId } = await createManualShipment(externalOrderId, 'LNG_GROUP');
  const { items } = await shipmentService.previewManualTracking({ rows: [{ ...input, externalOrderId }] }, auth);
  expect(items[0]).toMatchObject({ issue: null, candidates: [{ provider: 'LNG_GROUP', id: current.id }] });
  const early = await shipmentService.updateManualTracking(current.id, {
    ...input, expectedUpdatedAt: current.updatedAt, shipDate: '2025-02-02',
  }, auth);
  expect(early).toMatchObject({ awaitingVendorTracking: true, provider: 'LNG_GROUP', status: 'SHIPPED' });
  const check = trackingNumber => shipmentService.applyTrackingUpdate(current.vendorSubmissionId, {
    ...input, provider: 'LNG_GROUP', trackingNumber, source: 'POLL', shipmentStatus: 'SHIPPED',
  }, { system: true });
  expect(shipmentService.shouldSkipShipment(early)).toBe(false);
  expect(await check(null)).toMatchObject({ applied: false, reason: 'TRACKING_NOT_FOUND' });
  const amazon = require('../../src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service');
  const agentId = await createTrackingAgent(shopId);
  const command = await amazon.createSubmission({
    agentId: String(agentId), shopId: String(shopId), shipmentIds: [current.id],
  }, { system: true });
  const real = '1Z1234567899';
  expect(await check(real)).toMatchObject({ applied: false, reason: 'AWAITING_MARKETPLACE_RESULT' });
  expect(await shipments.findById(current.id)).toMatchObject({
    trackingNumber: input.trackingNumber, marketplaceConfirmationStatus: 'SUBMITTED', awaitingVendorTracking: true,
  });
  await shipments.updateMarketplaceConfirmation([current.id], {
    status: 'CONFIRMED', expectedSubmissionId: command.id, confirmedAt: new Date(),
  });
  const discovery = () => vendorSubmission.listTrackingDiscoveryPage({ provider: 'LNG_GROUP', limit: 50 }, { system: true });
  expect((await discovery()).ids).toContain(current.vendorSubmissionId);
  const result = await check(real);
  expect(result).toMatchObject({ applied: true, shipment: {
    trackingNumber: real, marketplaceConfirmationStatus: 'PENDING', marketplaceSubmissionId: null,
    marketplaceConfirmedAt: null, trackingChanged: true,
  } });
  expect(shipmentService.shouldSkipShipment(result.shipment)).toBe(true);
  expect((await discovery()).ids).not.toContain(current.vendorSubmissionId);
  expect(await dbCollection('ordertimelines').countDocuments({
    orderItemId, 'metadata.previousTrackingNumber': input.trackingNumber, 'metadata.trackingNumber': real,
  })).toBe(1);
  for (const includeAmazonPreview of [false, true]) {
    const page = await amazon.listTrackingOrders({
      shopId: String(shopId), page: 1, limit: 20, filter: 'PENDING', includeAmazonPreview,
    }, { system: true });
    expect(page.items[0].shipments[0]).toMatchObject({
      status: 'PENDING', trackingChanged: true, trackingNumber: real,
      ...(includeAmazonPreview && { amazonPreview: { trackingNumber: real, isReady: true } }),
    });
  }
  expect((await shipments.updateMarketplaceConfirmation([current.id], {
    status: 'SUBMITTED', manualVersions: [{ id: current.id, updatedAt: early.updatedAt }],
  })).matchedCount).toBe(0);
  expect((await shipments.updateMarketplaceConfirmation([current.id], {
    status: 'CONFIRMED', expectedSubmissionId: command.id,
  })).matchedCount).toBe(0);
});

test('the same API number preserves Amazon confirmation and a later poll cannot replace it', async () => {
  const { oid, current, input, auth } = await createManualShipment('111-2222222-3333392', 'PRINTWAY');
  await shipmentService.updateManualTracking(current.id, {
    ...input, expectedUpdatedAt: current.updatedAt, shipDate: '2025-02-02',
  }, auth);
  const submissionId = oid();
  await shipments.updateMarketplaceConfirmation([current.id], { status: 'CONFIRMED', submissionId });
  const check = trackingNumber => shipmentService.applyTrackingUpdate(current.vendorSubmissionId, {
    source: 'POLL', provider: 'PRINTWAY', trackingNumber, carrier: 'UPS',
  }, { system: true });
  await check(input.trackingNumber.toLowerCase());
  expect(await shipments.findById(current.id)).toMatchObject({
    awaitingVendorTracking: false, marketplaceConfirmationStatus: 'CONFIRMED', marketplaceSubmissionId: submissionId,
    trackingNumber: input.trackingNumber,
  });
  expect(await check('1Z1234567899')).toMatchObject({ applied: false, reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' });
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

test.each([
  [404, {}],
  [400, { message: 'Order not found.' }],
  [422, { code: 404 }],
])('a BurgerPrints order not found (%i) eight seconds after submission is due again in one minute', async (status, body) => {
  const provider = 'BURGERPRINTS';
  const { current, dbCollection } = await createManualShipment('111-2222222-3333' + status, provider);
  const id = new mongoose.Types.ObjectId(current.vendorSubmissionId);
  await VendorSubmission.collection.updateOne({ _id: id }, {
    $set: { submittedAt: new Date(Date.now() - 8000), 'payloadSnapshot.fulfillQty': 1 },
  });
  const vendor = require('../../src/modules/vendor/public');
  const settings = require('../../src/modules/shipment/services/trackingSyncConfig.service');
  const worker = require('../../src/modules/shipment/workers/vendorTracking.worker');
  const queueEnabled = config.shipment.trackingQueueEnabled;
  try {
    config.shipment.trackingQueueEnabled = false;
    jest.spyOn(settings, 'get').mockResolvedValue({ enabled: true });
    jest.spyOn(vendor, 'getVendorIntegrationAssignment').mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    jest.spyOn(vendor, 'getVendorIntegrationCredential').mockResolvedValue({ accessToken: 'test-token' });
    const warn = jest.spyOn(require('../../src/shared/utils/logger'), 'warn').mockImplementation(() => {});
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status, json: async () => ({ ...body, privateData: 'private' }) });
    await polls.discover([id], new Date(), provider);
    await worker.processTrackingCheck({ data: { vendorSubmissionId: String(id) } });
    const poll = await dbCollection('vendortrackingpolls').findOne({ _id: id });
    expect(poll.nextCheckAt - poll.lastAttemptAt).toBe(60000);
    expect(poll).toMatchObject({ attempt: 1, lastOutcome: 'TRANSIENT_FAILURE' });
    expect(await polls.due(10, poll.nextCheckAt, provider)).toContainEqual({ _id: id });
    expect(warn).toHaveBeenCalledWith('vendor_tracking_poll_finished', {
      vendorSubmissionId: String(id), provider, vendorHttpStatus: status, outcome: 'TRANSIENT_FAILURE',
      attempt: 1, nextCheckAt: poll.nextCheckAt,
    });
  } finally {
    config.shipment.trackingQueueEnabled = queueEnabled;
    jest.restoreAllMocks();
  }
});
