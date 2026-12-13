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
  const { insertedId } = await VendorSubmission.collection.insertOne({
    provider, submittedResponse: { details: 'full response' }, payloadSnapshot: packBsonFields(snapshot, ['vendorCostCenter']),
  });
  const tracking = await repository.findTrackingContextById(insertedId);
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
  const rows = await repository.listSubmittedForTracking({ provider: 'MERCHIZE' });
  expect(rows.map(row => String(row._id)).sort()).toEqual([ids[0], ids[2]].map(String).sort());
});
