const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
jest.mock('../../src/modules/order/services/orderTimeline.service', () => ({ appendTimeline: jest.fn() }));
jest.mock('../../src/modules/order/services/orderNotification.service', () => ({
  notifyAssignedStaff: jest.fn(),
}));
jest.mock('../../src/modules/order/services/orderProductionRecheck.service', () => ({
  recheckProductionForOrder: jest.fn(),
}));
jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
const Order = require('../../src/modules/order/models/order.model');
const Case = require('../../src/modules/order/models/orderCase.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const Submission = require('../../src/modules/vendorSubmission/models/vendorSubmission.model');
const caseService = require('../../src/modules/order/services/orderCase.service');
const {
  reconcileOrderCase,
  reconcileOrderCases,
  cancelOperationalCases,
} = require('../../src/modules/order/services/autoCase.service');
const notify = require('../../src/modules/order/services/orderNotification.service');
const production = require('../../src/modules/order/services/orderProductionRecheck.service');
jest.setTimeout(120000);
let db;
const orderId = new mongoose.Types.ObjectId();
const shopId = new mongoose.Types.ObjectId();
const signal = {
  orderId,
  shopId,
  reasonCode: 'ADDRESS_INVALID',
  scopeId: orderId,
  scopeType: 'ORDER',
  state: 'ACTIVE',
  evidenceAt: new Date(100),
};
const send = (patch) => reconcileOrderCase({ ...signal, ...patch }, { mode: 'live' });
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
  await Case.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
});
beforeEach(async () => {
  await Item.deleteMany({});
  await Submission.deleteMany({});
  await Order.deleteMany({});
  await Case.deleteMany({});
  await mongoose.connection.collection('ordercaseevidence').deleteMany({});
  await Order.collection.insertOne({
    _id: orderId,
    shopId,
    status: 'PROCESSING',
    caseStatus: 'NONE',
    addressValidationStatus: 'INVALID',
  });
  jest.clearAllMocks();
});
test('shadow is read-only, parallel opens create one notification and stale delivery cannot undo recovery', async () => {
  expect((await reconcileOrderCase(signal, { mode: 'shadow' })).effect).toBe('OPENED');
  expect(await Case.countDocuments()).toBe(0);
  const results = await Promise.all([send(), send()]);
  expect(results.map((r) => r.effect).sort()).toEqual(['OPENED', 'UNCHANGED']);
  expect(await Case.countDocuments()).toBe(1);
  expect(notify.notifyAssignedStaff).toHaveBeenCalledTimes(1);
  expect(await Order.findById(orderId).lean()).toMatchObject({
    openCaseCount: 1,
    blockingCaseCount: 1,
    hasBlockingCase: true,
  });
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'VALID' } });
  expect((await send({ state: 'CLEARED', evidenceAt: new Date(200) })).effect).toBe('RESOLVED');
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'INVALID' } });
  await send();
  expect(await Case.countDocuments({ status: 'OPEN' })).toBe(0);
  expect((await send({ evidenceAt: new Date(300) })).effect).toBe('OPENED');
  expect(await Case.countDocuments()).toBe(2);
});
test('warnings and manual rows survive independently and full cancellation preserves refunds', async () => {
  await Case.create({ orderId, shopId, title: 'manual', caseType: 'ADDRESS', source: 'MANUAL' });
  await send({ reasonCode: 'REFUND' });
  expect(production.recheckProductionForOrder).not.toHaveBeenCalled();
  await send();
  await Order.updateOne({ _id: orderId }, { $set: { status: 'CANCELLED' } });
  await cancelOperationalCases(orderId, { mode: 'live' });
  expect(await Case.countDocuments({ status: 'OPEN' })).toBe(2);
  expect(await Case.countDocuments({ status: 'CANCELLED' })).toBe(1);
  expect(await Order.findById(orderId).lean()).toMatchObject({ openCaseCount: 2, blockingCaseCount: 1 });
});
test('legacy and foreign scopes require review, and a clear arriving before a stale open wins', async () => {
  expect((await send({ shopId: new mongoose.Types.ObjectId() })).effect).toBe('REVIEW');
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'VALID' } });
  await send({ state: 'CLEARED', evidenceAt: new Date(200) });
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'INVALID' } });
  expect((await send()).effect).toBe('UNCHANGED');
  await Case.collection.insertOne({ orderId, shopId, status: 'OPEN', caseType: 'ADDRESS', title: 'legacy' });
  expect((await send({ evidenceAt: new Date(300) })).effect).toBe('REVIEW');
});

test('rejects stale address evidence even when no case has existed', async () => {
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'OVERRIDDEN' } });
  expect((await send()).effect).toBe('REVIEW');
});
test('simultaneous warnings for one item produce one notification and never block a sibling', async () => {
  const itemId = new mongoose.Types.ObjectId();
  await require('../../src/modules/order/models/orderItem.model').collection.insertOne({
    _id: itemId,
    orderId,
    shopId,
    status: 'PROCESSING',
  });
  const { reconcileOrderCases } = require('../../src/modules/order/services/autoCase.service');
  const signals = ['SHIP_BY_OVERDUE', 'TRACKING_DELAYED'].map((reasonCode) => ({
    ...signal,
    reasonCode,
    scopeType: 'ITEM',
    scopeId: itemId,
    orderItemId: itemId,
  }));
  await reconcileOrderCases(signals, { mode: 'live' });
  expect(await Order.findById(orderId).lean()).toMatchObject({ openCaseCount: 2, hasBlockingCase: false });
  expect(notify.notifyAssignedStaff).toHaveBeenCalledTimes(1);
  expect(production.recheckProductionForOrder).not.toHaveBeenCalled();
});
test('a distinct confirmed refund after manual resolution opens a new episode, replaying the old report never does', async () => {
  const refund = { reasonCode: 'REFUND', incidentId: 'receipt-1' };
  await send(refund);
  await Case.updateOne({ orderId }, { $set: { resolvedSource: 'MANUAL', status: 'RESOLVED' } });
  expect((await send({ ...refund, evidenceAt: new Date(200) })).effect).toBe('UNCHANGED');
  expect((await send({ ...refund, incidentId: 'receipt-2', evidenceAt: new Date(300) })).effect).toBe(
    'OPENED',
  );
  expect(await Case.countDocuments()).toBe(2);
});

test('workbench pipeline casts API ids, keeps the blocking case ahead of a newer warning and reads both from the list', async () => {
  await send();
  await send({ reasonCode: 'REFUND' });
  const repo = require('../../src/modules/order/repositories/orderCase.repository');
  const [lead] = await repo.listLatestOpenByOrderIds([String(orderId)]);
  expect(lead?.reasonCode).toBe('ADDRESS_INVALID');
  const service = require('../../src/modules/order/services/orderCase.service');
  const page = await service.listOrderCases(
    { orderId: String(orderId) },
    { permissions: ['ORDERS:READ', 'ORDERS:WRITE'] },
  );
  expect(page.caseFiltersSupported).toBe(true);
  expect(page.items).toHaveLength(2);
  expect(page.items[0].allowedActions).toContain('COMMENT');
});

async function vendorFixture(status = 'FAILED') {
  const orderItemId = new mongoose.Types.ObjectId();
  const vendorSubmissionId = new mongoose.Types.ObjectId();
  const vendorId = new mongoose.Types.ObjectId();
  await Item.collection.insertOne({ _id: orderItemId, externalItemId: String(orderItemId), orderId, shopId, status: 'PROCESSING' });
  await Submission.collection.insertOne({
    _id: vendorSubmissionId, orderId, orderItemId, shopId, status, provider: 'PRINTWAY',
    productionTaskId: new mongoose.Types.ObjectId(),
    submittedAt: status === 'SUBMITTED' ? new Date(1) : null,
    payloadSnapshot: { vendorProduct: { vendor: { id: String(vendorId), name: 'Example' } } },
  });
  return { ...signal, orderItemId, vendorSubmissionId, vendorId, scopeType: 'SUBMISSION',
    scopeId: vendorSubmissionId, reasonCode: 'VENDOR_SUBMIT_FAILED' };
}

test('a hold warning on A cannot absorb a compatibility blocker on B, even on replay', async () => {
  const first = await vendorFixture('SUBMITTED');
  await send({ ...first, reasonCode: 'VENDOR_ON_HOLD' });
  const second = await vendorFixture();
  const failure = { orderId, orderItemId: second.orderItemId, caseType: 'VENDOR_SUBMISSION', title: 'Submission rejected' };
  const opened = await caseService.ensureOpenOrderCase(failure);
  const repeated = await caseService.ensureOpenOrderCase(failure);
  expect(opened).toMatchObject({ source: 'SYSTEM', blocking: true, orderItemId: String(second.orderItemId) });
  expect(repeated.id).toBe(opened.id);
  expect(await Order.findById(orderId).lean()).toMatchObject({ openCaseCount: 2, blockingCaseCount: 1 });
});

test('an address warning created by staff cannot hide or be closed by the compatibility writer', async () => {
  const warning = await Case.create({ orderId, shopId, caseType: 'ADDRESS', source: 'MANUAL', blocking: false, title: 'Note' });
  const input = { orderId, caseType: 'ADDRESS', title: 'Address invalid' };
  const blocker = await caseService.ensureOpenOrderCase(input);
  expect(blocker).toMatchObject({ source: 'SYSTEM', blocking: true });
  await Order.updateOne({ _id: orderId }, { $set: { addressValidationStatus: 'VALID' } });
  expect(await caseService.resolveOpenOrderCaseByType(input)).toMatchObject({ id: blocker.id, status: 'RESOLVED' });
  expect((await Case.findById(warning._id).lean()).status).toBe('OPEN');
});

test('tracking cases store the vendor from the validated submission and survive server filtering', async () => {
  const { vendorId, ...late } = await vendorFixture('SUBMITTED');
  await send({ ...late, reasonCode: 'TRACKING_DELAYED' });
  const persisted = await Case.findOne({ orderId }).lean();
  expect(String(persisted.vendorId)).toBe(String(vendorId));
  const page = await caseService.listOrderCases({ orderId, vendorId }, { permissions: ['ORDERS:READ'] });
  expect(page.total).toBe(1);
  expect(page.items[0]).toMatchObject({ vendorId: String(vendorId), evidenceAt: signal.evidenceAt });
});

test.each(['VENDOR_SUBMIT_FAILED', 'VENDOR_OUT_OF_STOCK'])(
  'explicit resend clears only the eligibility guard for its own %s blocker',
  async reasonCode => {
    const vendor = require('../../src/modules/vendorSubmission/services/vendorSubmission.service');
    const repository = require('../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
    const { retrySchema } = require('../../src/modules/vendorSubmission/validators/vendorSubmission.validator');
    const auth = { accountId: String(new mongoose.Types.ObjectId()), permissions: ['ORDERS:READ', 'VENDOR_SUBMISSIONS:WRITE'] };
    const failed = await vendorFixture();
    const opened = await send({ ...failed, reasonCode });
    const detail = await caseService.getOrderCase(opened.caseId, auth);
    expect(detail.allowedActions).toContain('RETRY_VENDOR');
    const input = retrySchema.validate({ reason: 'Verified failed', resend: true });
    expect(input.error).toBeUndefined();
    // Stop at the first write so the test exercises real guard queries without contacting a vendor.
    const transition = jest.spyOn(repository, 'transitionStatus').mockResolvedValue(null);
    try {
      await expect(vendor.retry(detail.vendorSubmissionId, { reason: input.value.reason }, auth))
        .rejects.toMatchObject({ statusCode: 409, details: { reason: 'CASE_BLOCKED' } });
      expect(transition).not.toHaveBeenCalled();
      await expect(vendor.retry(detail.vendorSubmissionId, input.value, auth)).rejects.toThrow('changed during retry');
      expect(transition).toHaveBeenCalledWith(detail.vendorSubmissionId, ['FAILED'], expect.objectContaining({ status: 'READY' }));
      await send();
      await expect(vendor.retry(detail.vendorSubmissionId, input.value, auth))
        .rejects.toMatchObject({ statusCode: 409, details: { reason: 'CASE_BLOCKED' } });
      expect(transition).toHaveBeenCalledTimes(1);
    } finally { transition.mockRestore(); }
  },
);

test('recovery of two submissions rechecks only their items, never an unrelated third item', async () => {
  const pair = [await vendorFixture(), await vendorFixture()];
  await vendorFixture();
  await reconcileOrderCases(pair, { mode: 'live' });
  await Submission.updateMany({ _id: { $in: pair.map(s => s.vendorSubmissionId) } },
    { $set: { status: 'SUBMITTED', submittedAt: new Date(200) } });
  const productionPort = require('../../src/modules/production/public');
  const recheck = jest.spyOn(productionPort, 'createOrRecheckTaskForOrderItem').mockResolvedValue({});
  production.recheckProductionForOrder.mockImplementationOnce(
    jest.requireActual('../../src/modules/order/services/orderProductionRecheck.service').recheckProductionForOrder,
  );
  try {
    const results = await reconcileOrderCases(
      pair.map(s => ({ ...s, state: 'CLEARED', evidenceAt: new Date(200) })), { mode: 'live' },
    );
    expect(results.map(r => r.effect)).toEqual(['RESOLVED', 'RESOLVED']);
    expect(recheck.mock.calls.map(([id]) => String(id)).sort()).toEqual(pair.map(s => String(s.orderItemId)).sort());
  } finally { recheck.mockRestore(); }
});
