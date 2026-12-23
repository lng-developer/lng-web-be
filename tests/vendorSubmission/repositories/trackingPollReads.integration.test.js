const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const VendorSubmission = require('../../../src/modules/vendorSubmission/models/vendorSubmission.model');
const repository = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const { packBsonFields } = require('../../../src/shared/utils/packedBson');

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test.each(['BURGERPRINTS', null, 'LNG_GROUP'])('tracking projection preserves required packed fields for %s', async provider => {
  const snapshot = { vendorCostCenter: { sku: 'TEST', detail: 'x'.repeat(1000) }, orderItem: { externalOrderId: 'external' } };
  const submittedAt = new Date();
  const { insertedId } = await VendorSubmission.collection.insertOne({
    provider, submittedAt, submittedResponse: { details: 'full response' }, payloadSnapshot: packBsonFields(snapshot, ['vendorCostCenter']),
  });
  const tracking = await repository.findTrackingContextById(insertedId);
  expect(tracking.submittedAt).toEqual(submittedAt);
  expect(tracking.payloadSnapshot.orderItem.externalOrderId).toBe('external');
  expect(tracking.payloadSnapshot.vendorCostCenter?.sku).toBe(provider === 'LNG_GROUP' ? undefined : 'TEST');
  expect(tracking.submittedResponse).toBeUndefined();
  expect((await repository.findById(insertedId)).submittedResponse.details).toBe('full response');
});

test('latest shipment determines poll eligibility and submissions without a shipment stay eligible', async () => {
  const ids = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
  await VendorSubmission.collection.insertMany(ids.map(_id => ({
    _id, provider: 'MERCHIZE', vendorExternalOrderId: String(_id), status: 'SUBMITTED',
  })));
  const shipments = mongoose.connection.collection('shipments');
  for (const [i, statuses] of [[0, ['CANCELLED', 'TRACKING_PENDING']], [1, ['TRACKING_PENDING', 'CANCELLED']]]) {
    await shipments.insertMany(statuses.map((status, j) => ({ vendorSubmissionId: ids[i], status, updatedAt: new Date(j) })));
  }
  const rows = await repository.listSubmittedForTracking({ provider: 'MERCHIZE' }, 'orders');
  expect(rows.map(row => String(row._id)).sort()).toEqual([ids[0], ids[2]].map(String).sort());
});

test('tracking discovery excludes cancelled orders and shipped labels before the limit even without carrier or dispatch', async () => {
  const provider = 'TWINKLPRINT';
  const orders = ['CANCELLED', 'CANCELLED', 'SHIPPED', 'SHIPPED', 'PROCESSING'].map(status => ({
    _id: new mongoose.Types.ObjectId(), status,
  }));
  await mongoose.connection.collection('orders').insertMany(orders);
  const submissions = orders.map(({ _id: orderId }, i) => ({
    _id: new mongoose.Types.ObjectId(), provider, orderId, status: 'SUBMITTED',
    vendorExternalOrderId: String(orderId), updatedAt: new Date(i),
  }));
  await VendorSubmission.collection.insertMany(submissions);
  await mongoose.connection.collection('shipments').insertMany([
    { vendorSubmissionId: submissions[1]._id, status: 'TRACKING_PENDING' },
    { vendorSubmissionId: submissions[2]._id, status: 'SHIPPED', trackingNumber: '9214490123456700000018' },
    { vendorSubmissionId: submissions[3]._id, status: 'SHIPPED', trackingNumber: 'TRACK', carrier: 'USPS',
      marketplaceConfirmationStatus: 'CONFIRMED' },
  ]);

  const tracking = require('../../../src/modules/vendorSubmission/public');
  const rows = await tracking.listSubmittedForTracking({ provider, limit: 1 }, { system: true });
  expect(rows.map(row => row.id)).toEqual([String(submissions[4]._id)]);
  const page = await tracking.listTrackingDiscoveryPage({ provider, limit: 10 }, { system: true });
  expect(page.ids).toEqual([String(submissions[4]._id)]);
});

test('a late importer result cannot change the order after a manual Merchize link', async () => {
  const saved = await VendorSubmission.create({
    orderId: new mongoose.Types.ObjectId(), orderItemId: new mongoose.Types.ObjectId(),
    shopId: new mongoose.Types.ObjectId(), productionTaskId: new mongoose.Types.ObjectId(),
    provider: 'MERCHIZE', status: 'SUBMITTING', vendorExternalOrderId: 'receipt-old',
    merchizeImport: { receiptId: 'receipt-old', stage: 'PENDING' },
  });
  const [oldAttempt] = await repository.listMerchizeImports(10);
  expect(String(oldAttempt._id)).toBe(String(saved._id));
  const pending = await repository.updateMerchizeImport(oldAttempt, {});
  expect(pending).toMatchObject({ status: 'SUBMITTING', vendorExternalOrderId: 'receipt-old' });

  // Intentionally retain the old import marker to exercise the identity guard.
  await VendorSubmission.collection.updateOne({ _id: saved._id }, { $set: { vendorExternalOrderId: 'manual-order' } });
  await expect(repository.updateMerchizeImport(pending, { status: 'FAILED', merchizeImport: null })).resolves.toBeNull();
  await VendorSubmission.collection.updateOne({ _id: saved._id }, {
    $set: { status: 'SUBMITTED', vendorExternalOrderId: 'manual-order', vendorOrderCode: 'RV-55246-57532' },
  });
  await expect(repository.updateMerchizeImport(pending, { status: 'FAILED', merchizeImport: null })).resolves.toBeNull();
  expect(await VendorSubmission.findById(saved._id).lean()).toMatchObject({
    status: 'SUBMITTED', vendorExternalOrderId: 'manual-order', vendorOrderCode: 'RV-55246-57532',
  });
  expect(await repository.listMerchizeImports(10)).toHaveLength(0);
});
