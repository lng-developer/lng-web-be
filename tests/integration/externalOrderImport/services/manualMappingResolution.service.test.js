const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Raw = require('../../../../src/modules/integration/externalOrderImport/models/externalOrderRawRecord.model');
const repository = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository');
const Task = require('../../../../src/modules/production/models/productionTask.model');
const taskRepository = require('../../../../src/modules/production/repositories/productionTask.repository');
const { toProductionTaskSummaryDto } = require('../../../../src/modules/production/dtos/productionTask.dto');
const { resolveManualMapping, reconcileMappingReviews } = require('../../../../src/modules/integration/externalOrderImport/services/manualMappingResolution.service');

jest.mock('../../../../src/modules/mapping/public', () => ({ listFulfillmentPlansByOrderItemIds: jest.fn() }));
jest.mock('../../../../src/modules/production/public', () => ({ listWorkbenchTaskSummariesByOrderItemIds: jest.fn() }));

const id = () => new mongoose.Types.ObjectId().toString();
const plan = {
  id: id(), orderId: id(), orderItemId: id(), selectionMode: 'MANUAL', status: 'READY',
  resolvedAt: new Date('2026-12-12T02:00:00Z'), vendorProduct: { id: id() }, vendorCostCenter: { id: id() },
};
const task = {
  id: id(), orderItemId: plan.orderItemId, fulfillmentPlanId: plan.id,
  vendorProduct: plan.vendorProduct, vendorCostCenter: plan.vendorCostCenter,
  productionStatus: 'BLOCKED', blockers: ['PSD_MISSING'],
};
const row = {
  importJobId: id(), rowNumber: 1, source: 'AMAZON_EXTENSION_REPORT', rawRecord: { sku: 'test' },
  rawRecordHash: 'hash', orderId: plan.orderId, orderItemId: plan.orderItemId, importStatus: 'IMPORTED',
  postImportStatus: 'FAILED', postImportStep: 'MAPPING', postImportErrorCode: 'MAPPING_REVIEW_REQUIRED',
  postImportErrorMessage: 'NO_VENDOR_PRODUCT_CANDIDATE', postImportFinishedAt: new Date('2026-12-12T01:00:00Z'),
};
let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: '7.0.24' } });
  await mongoose.connect(mongo.getUri());
  await Raw.init();
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
beforeEach(async () => { await Raw.deleteMany({}); });

test('atomically resolves only mapping reviews and retains the original failure across retries', async () => {
  const protectedRows = [
    { postImportErrorCode: 'ADDRESS_VALIDATION_FAILED' }, { postImportStep: 'PRODUCTION' },
    { postImportLeaseToken: 'busy' }, { postImportLeaseExpiresAt: new Date() }, { postImportStatus: 'PROCESSING' },
    { orderId: id() }, { orderItemId: id() }, { postImportFinishedAt: new Date('2026-12-13') },
    { importStatus: 'SKIPPED' },
  ];
  await Raw.insertMany([row, { ...row, importJobId: id() }, ...protectedRows.map((patch, i) => ({
    ...row, ...patch, rowNumber: i + 2,
  }))]);
  const before = await repository.countStatusesByJob(row.importJobId);
  const writes = await Promise.all([resolveManualMapping(plan, task), resolveManualMapping(plan, task)]);
  expect(writes[0] + writes[1]).toBe(2);
  expect(await resolveManualMapping(plan, task)).toBe(0);
  const after = await repository.countStatusesByJob(row.importJobId);
  expect(after.postImportFailed).toBe(before.postImportFailed - 1);
  expect(after.postImportCompleted).toBe(1);
  const fixed = await Raw.findOne({ importJobId: row.importJobId, rowNumber: 1 }).lean();
  expect(fixed).toMatchObject({
    postImportStatus: 'COMPLETED', postImportStep: 'PRODUCTION', postImportErrorCode: null, postImportErrorMessage: null,
    manualMappingResolution: {
      previousErrorCode: row.postImportErrorCode, previousErrorMessage: row.postImportErrorMessage,
      failedAt: row.postImportFinishedAt, mappedAt: plan.resolvedAt, reconciledAt: expect.any(Date),
    },
  });
  expect(String(fixed.manualMappingResolution.productionTaskId)).toBe(task.id);
  expect(String(fixed.manualMappingResolution.fulfillmentPlanId)).toBe(plan.id);
});

test('unresolved, automatic, absent or mismatched task evidence leaves the failure intact', async () => {
  await Raw.create(row);
  for (const patch of [{ status: 'BLOCKED' }, { selectionMode: 'AUTO' }, { resolvedAt: null }]) {
    expect(await resolveManualMapping({ ...plan, ...patch }, task)).toBe(0);
  }
  expect(await resolveManualMapping(plan, null)).toBe(0);
  for (const patch of [{ orderItemId: id() }, { fulfillmentPlanId: id() }, { vendorProduct: null }, { vendorCostCenter: { id: id() } }]) {
    expect(await resolveManualMapping(plan, { ...task, ...patch })).toBe(0);
  }
  expect(await Raw.countDocuments({ postImportStatus: 'FAILED' })).toBe(1);
});

test('recovery moves past outstanding reviews and never replays production', async () => {
  const first = await Raw.create({ ...row, orderItemId: id() });
  await Raw.create({ ...row, rowNumber: 2 });
  const mapping = require('../../../../src/modules/mapping/public');
  const production = require('../../../../src/modules/production/public');
  mapping.listFulfillmentPlansByOrderItemIds.mockResolvedValueOnce([]).mockResolvedValueOnce([plan]);
  await Task.collection.insertOne({
    _id: new mongoose.Types.ObjectId(task.id), orderItemId: new mongoose.Types.ObjectId(task.orderItemId),
    fulfillmentPlanId: new mongoose.Types.ObjectId(plan.id), status: task.productionStatus,
    vendorProductSnapshot: task.vendorProduct, vendorCostCenterSnapshot: task.vendorCostCenter,
  });
  production.listWorkbenchTaskSummariesByOrderItemIds.mockImplementation(async ids => (
    (await taskRepository.listSummariesByOrderItemIds(ids)).map(toProductionTaskSummaryDto)
  ));
  const { nextId, completed } = await reconcileMappingReviews({ limit: 1 });
  expect(completed).toBe(0);
  expect(String(nextId)).toBe(String(first._id));
  expect(await reconcileMappingReviews({ limit: 2, afterId: nextId })).toEqual({ completed: 1, nextId: null });
});
