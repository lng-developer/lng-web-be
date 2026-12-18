const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../src/modules/media/public', () => ({ assertMediaAssetExists: jest.fn() }));
jest.mock('../../src/modules/mapping/public', () => ({ getFulfillmentPlanForOrderItem: jest.fn() }));
jest.mock('../../src/modules/catalog/public', () => ({
  getInternalTemplateById: jest.fn(), getListingById: jest.fn(), getListingPsdReadiness: jest.fn(),
}));
jest.mock('../../src/modules/customization/public', () => ({
  getOrderItemCustomizationView: jest.fn(), listOrderItemCustomizationViews: jest.fn(),
}));
jest.mock('../../src/modules/shop/public', () => ({ findById: jest.fn() }));
jest.mock('../../src/modules/hr/public', () => ({
  listEmployeeProfilesByAccountIds: jest.fn(), listEmployeeProfilesByEmployeeCodes: jest.fn(),
}));
jest.mock('../../src/modules/organization/public', () => ({ listAccountOrganizationSummaries: jest.fn() }));
jest.mock('../../src/modules/vendorSubmission/public', () => ({ listLatestByProductionTaskIds: jest.fn(), dispatchAfterQc: jest.fn() }));
jest.mock('../../src/modules/order/public', () => ({
  assertMarketplaceAllowsFulfillment: jest.fn(),
  addressValidationStatuses: { VALID: 'VALID', OVERRIDDEN: 'OVERRIDDEN' },
  appendTimeline: jest.fn(),
  deriveOrderItemWorkflow: jest.requireActual('../../src/modules/order/services/orderWorkflow.service').deriveOrderItemWorkflow,
  findById: jest.fn(),
  findItemById: jest.fn(),
  transitionItemStatus: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

const auditPublic = require('../../src/modules/audit/public');
const mediaPublic = require('../../src/modules/media/public');
const mappingPublic = require('../../src/modules/mapping/public');
const catalogPublic = require('../../src/modules/catalog/public');
const customizationPublic = require('../../src/modules/customization/public');
const shopPublic = require('../../src/modules/shop/public');
const hrPublic = require('../../src/modules/hr/public');
const organizationPublic = require('../../src/modules/organization/public');
const vendorSubmissionPublic = require('../../src/modules/vendorSubmission/public');
const orderPublic = require('../../src/modules/order/public');
const ProductionTask = require('../../src/modules/production/models/productionTask.model');
const repository = require('../../src/modules/production/repositories/productionTask.repository');
const service = require('../../src/modules/production/services/productionTask.service');

const qcWorker = require('../../src/modules/production/services/qcDispatchScheduler.service');

describe('Production concurrent mutation persistence', () => {
  let database;

  beforeAll(async () => {
    database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(database.getUri());
    await ProductionTask.init();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await database.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await ProductionTask.deleteMany({});
    auditPublic.record.mockResolvedValue({});
    mediaPublic.assertMediaAssetExists.mockResolvedValue({});
    orderPublic.appendTimeline.mockResolvedValue({});
    orderPublic.transitionItemStatus.mockResolvedValue({});
    customizationPublic.listOrderItemCustomizationViews.mockResolvedValue([]);
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([]);
    organizationPublic.listAccountOrganizationSummaries.mockResolvedValue([]);
    vendorSubmissionPublic.listLatestByProductionTaskIds.mockResolvedValue([]);
  });

  function mockRecheckInputs({ orderId, orderItemId, shopId, inputAssetId }) {
    orderPublic.findItemById.mockResolvedValue({
      _id: orderItemId, orderId, shopId, quantity: 1, status: 'NEED_PRODUCTION',
    });
    orderPublic.findById.mockResolvedValue({ _id: orderId, shopId, addressValidationStatus: 'VALID' });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      id: String(new mongoose.Types.ObjectId()),
      status: 'READY',
      listing: { id: String(new mongoose.Types.ObjectId()) },
      internalTemplate: { id: String(new mongoose.Types.ObjectId()) },
      vendorProduct: null,
      vendorCostCenter: null,
    });
    catalogPublic.getListingById.mockResolvedValue({
      id: mappingPublic.getFulfillmentPlanForOrderItem.mock.results[0]?.value?.listing?.id,
      psdTemplateAssetId: String(new mongoose.Types.ObjectId()),
    });
    catalogPublic.getListingPsdReadiness.mockResolvedValue({ ready: true });
    catalogPublic.getInternalTemplateById.mockResolvedValue({
      id: String(new mongoose.Types.ObjectId()),
      artworkSlots: [{ key: 'FRONT', label: 'Front', required: true }],
      designAssets: [],
    });
    customizationPublic.getOrderItemCustomizationView.mockResolvedValue({
      imageAssets: [{ assetId: inputAssetId }],
      customerInputs: { images: [{ assetId: inputAssetId, slotKey: 'FRONT' }] },
    });
    shopPublic.findById.mockResolvedValue({ _id: shopId, name: 'Shop' });
  }

  async function seedPendingQc() {
    const _id = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    await ProductionTask.collection.insertOne({
      _id, orderItemId, orderId, shopId, status: 'QC_PENDING', scaleStatus: 'SCALED', qcStatus: 'PENDING', fileChecks: [],
    });
    orderPublic.findItemById.mockResolvedValue({ _id: orderItemId, orderId, shopId, status: 'IN_PRODUCTION' });
    return String(_id);
  }

  test('approval commits before dispatch, survives a restart and concurrent workers claim only once', async () => {
    const id = await seedPendingQc();
    const approve = () => service.submitQc(id, { decision: 'PASSED' }, { system: true });
    const result = await approve();
    expect(result).toMatchObject({ qcStatus: 'PASSED', status: 'READY_TO_SEND_VENDOR' });
    expect(result).not.toHaveProperty('qcDispatch');
    await approve();
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
    expect(vendorSubmissionPublic.dispatchAfterQc).not.toHaveBeenCalled();
    const stamp = (await ProductionTask.findById(id).lean()).updatedAt;
    expect((await Promise.all([qcWorker.processNext(), qcWorker.processNext()])).sort()).toEqual([false, true]);
    expect(vendorSubmissionPublic.dispatchAfterQc).toHaveBeenCalledTimes(1);
    expect(await ProductionTask.findById(id).lean()).toMatchObject({ updatedAt: stamp });
    expect(await qcWorker.processNext()).toBe(false);
  });

  test('resolving the last case dispatches a previously approved task once, after commit', async () => {
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const inputAssetId = new mongoose.Types.ObjectId();
    mockRecheckInputs({ orderId, orderItemId, shopId, inputAssetId });
    const { insertedId } = await ProductionTask.collection.insertOne({
      orderId, orderItemId, shopId, fulfillmentPlanId: new mongoose.Types.ObjectId(),
      status: 'BLOCKED', blockers: ['OPEN_CASE'], scaleStatus: 'NEED_SCALE', qcStatus: 'NOT_READY',
      fileChecks: [{
        slotKey: 'FRONT', required: true, sourceType: 'CUSTOMER_IMAGE', inputAssetId,
        outputAssetId: new mongoose.Types.ObjectId(), scaleStatus: 'SCALED', qcStatus: 'PASSED', blockers: [],
      }],
    });
    const resolve = () => service.createOrRecheckTaskForOrderItem(String(orderItemId), {
      system: true, source: 'ORDER_CASE_RESOLVED',
    });
    orderPublic.assertMarketplaceAllowsFulfillment
      .mockResolvedValueOnce({ _id: orderId, caseStatus: 'OPEN' })
      .mockResolvedValueOnce({ _id: orderId, caseStatus: 'NONE' })
      .mockResolvedValueOnce({ _id: orderId, caseStatus: 'NONE' });

    expect((await resolve()).status).toBe('BLOCKED');
    expect(await qcWorker.processNext()).toBe(false);
    expect((await resolve()).status).toBe('READY_TO_SEND_VENDOR');
    expect(vendorSubmissionPublic.dispatchAfterQc).not.toHaveBeenCalled();
    expect(await qcWorker.processNext()).toBe(true);
    expect(vendorSubmissionPublic.dispatchAfterQc).toHaveBeenCalledWith(String(insertedId), expect.any(Object));
    await resolve();
    expect(await qcWorker.processNext()).toBe(false);
  });

  test('rolled back QC leaves no job, lost leases can be reclaimed and stale acknowledgements are ignored', async () => {
    const id = await seedPendingQc();
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));
    const approve = () => service.submitQc(id, { decision: 'PASSED' }, { system: true });
    await expect(approve()).rejects.toThrow('audit unavailable');
    expect(await qcWorker.processNext()).toBe(false);
    await approve();
    const expired = new Date(Date.now() - 1000);
    const task = await repository.claimQcDispatch(new Date(), expired, 'old-claim');
    const recovered = await repository.claimQcDispatch(new Date(), new Date(Date.now() + 60000), 'new-claim');
    expect(recovered._id).toEqual(task._id);
    const stale = await repository.finishQcDispatch(id, 'old-claim');
    expect(stale.modifiedCount).toBe(0);
    await repository.finishQcDispatch(id, 'new-claim', expired);
    vendorSubmissionPublic.dispatchAfterQc.mockRejectedValueOnce(new Error('before vendor call'));
    await qcWorker.processNext();
    expect(await qcWorker.processNext()).toBe(false);
    const stored = await ProductionTask.findById(id).lean();
    expect(stored.qcDispatch.attempts).toBe(3);
    expect(stored.qcDispatch.dueAt.getTime()).toBeGreaterThan(Date.now());
    await ProductionTask.updateOne({ _id: id }, { $set: { 'qcDispatch.dueAt': expired } });
    await qcWorker.processNext();
    expect(await qcWorker.processNext()).toBe(false);
  });

  test('recheck updates snapshots without replacing operational state', async () => {
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const fulfillmentPlanId = new mongoose.Types.ObjectId();
    const assigneeId = new mongoose.Types.ObjectId();
    const outputAssetId = new mongoose.Types.ObjectId();
    const initial = await repository.upsertByOrderItemWithResult(
      orderItemId,
      { orderId, shopId, fulfillmentPlanId, orderSnapshot: { status: 'PROCESSING' } },
      {
        setOnInsert: {
          status: 'QC_PENDING',
          scaleStatus: 'SCALED',
          qcStatus: 'PENDING',
          assignedDesignUserId: assigneeId,
          designNote: 'operator note',
          fileChecks: [{
            slotKey: 'FRONT', sourceType: 'CUSTOMER_IMAGE', outputAssetId,
            scaleStatus: 'SCALED', qcStatus: 'PENDING',
          }],
        },
      },
    );
    const rechecked = await repository.upsertByOrderItemWithResult(
      orderItemId,
      { orderId, shopId, fulfillmentPlanId, orderSnapshot: { status: 'ON_HOLD' } },
      {
        setOnInsert: {
          status: 'NEED_SCALE', assignedDesignUserId: null, designNote: null, fileChecks: [],
        },
      },
    );

    expect(initial.created).toBe(true);
    expect(rechecked.created).toBe(false);
    expect(rechecked.task).toMatchObject({
      status: 'QC_PENDING', assignedDesignUserId: assigneeId, designNote: 'operator note',
      orderSnapshot: { status: 'ON_HOLD' },
    });
    expect(rechecked.task.fileChecks[0].outputAssetId).toEqual(outputAssetId);
  });

  test('same-status scaled writers retain one winner and emit no loser audit', async () => {
    const taskId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const fileCheckId = new mongoose.Types.ObjectId();
    const outputIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await ProductionTask.collection.insertOne({
      _id: taskId,
      orderId,
      orderItemId,
      shopId,
      fulfillmentPlanId: new mongoose.Types.ObjectId(),
      status: 'QC_PENDING',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'PENDING',
      blockers: ['SCALED_OUTPUT_MISSING'],
      fileChecks: [{
        _id: fileCheckId,
        slotKey: 'FRONT',
        required: true,
        sourceType: 'CUSTOMER_IMAGE',
        inputAssetId: new mongoose.Types.ObjectId(),
        outputAssetId: null,
        scaleStatus: 'NEED_SCALE',
        qcStatus: 'PENDING',
        blockers: ['SCALED_OUTPUT_MISSING'],
      }],
    });
    orderPublic.findById.mockResolvedValue({ _id: orderId, shopId, addressValidationStatus: 'VALID' });
    orderPublic.findItemById.mockResolvedValue({ _id: orderItemId, orderId, shopId });
    const authContext = {
      accountId: String(new mongoose.Types.ObjectId()),
      permissions: ['PRODUCTION:WRITE'],
      auditContext: {},
    };

    const results = await Promise.allSettled(outputIds.map((outputId) => (
      service.uploadScaledFile(String(taskId), String(fileCheckId), String(outputId), authContext)
    )));

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ statusCode: 409 }) }),
    ]);
    const stored = await ProductionTask.findById(taskId).lean();
    expect(outputIds).toContainEqual(stored.fileChecks[0].outputAssetId);
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
  });

  test('service recheck clears derived blockers and preserves operator file state', async () => {
    const taskId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const fileCheckId = new mongoose.Types.ObjectId();
    const inputAssetId = new mongoose.Types.ObjectId();
    const outputAssetId = new mongoose.Types.ObjectId();
    const assigneeId = new mongoose.Types.ObjectId();
    await ProductionTask.collection.insertOne({
      _id: taskId, orderId, orderItemId, shopId, fulfillmentPlanId: new mongoose.Types.ObjectId(),
      status: 'BLOCKED', scaleStatus: 'NEED_SCALE', qcStatus: 'NOT_READY', blockers: ['PSD_MISSING'],
      assignedDesignUserId: assigneeId, designNote: 'operator note',
      fileChecks: [{
        _id: fileCheckId, slotKey: 'FRONT', slotLabel: 'Old label', required: true,
        sourceType: 'CUSTOMER_IMAGE', inputAssetId, outputAssetId,
        scaleStatus: 'SCALED', qcStatus: 'PENDING', blockers: [], note: 'check note',
      }],
    });
    mockRecheckInputs({ orderId, orderItemId, shopId, inputAssetId });

    await service.createOrRecheckTaskForOrderItem(String(orderItemId), {
      permissions: ['PRODUCTION:WRITE'], auditContext: {},
    });

    const stored = await ProductionTask.findById(taskId).lean();
    expect(stored).toMatchObject({
      status: 'QC_PENDING', blockers: [], assignedDesignUserId: assigneeId, designNote: 'operator note',
    });
    const front = stored.fileChecks.find((check) => check.slotKey === 'FRONT');
    expect(front).toMatchObject({
      _id: fileCheckId, slotLabel: 'Front', outputAssetId, qcStatus: 'PENDING', note: 'check note',
    });
  });

  test('recheck retries from current state instead of overwriting a concurrent operator note', async () => {
    const taskId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const orderItemId = new mongoose.Types.ObjectId();
    const shopId = new mongoose.Types.ObjectId();
    const inputAssetId = new mongoose.Types.ObjectId();
    await ProductionTask.create({
      _id: taskId, orderId, orderItemId, shopId, fulfillmentPlanId: new mongoose.Types.ObjectId(),
      status: 'BLOCKED', scaleStatus: 'NEED_SCALE', qcStatus: 'NOT_READY', blockers: ['PSD_MISSING'],
      designNote: 'old note',
      fileChecks: [{
        slotKey: 'FRONT', required: true, sourceType: 'CUSTOMER_IMAGE', inputAssetId,
        scaleStatus: 'NEED_SCALE', qcStatus: 'NOT_READY', blockers: ['SCALED_OUTPUT_MISSING'],
      }],
    });
    mockRecheckInputs({ orderId, orderItemId, shopId, inputAssetId });
    const originalFind = repository.findByOrderItem;
    let releaseRead;
    let markRead;
    const read = new Promise((resolve) => { markRead = resolve; });
    const release = new Promise((resolve) => { releaseRead = resolve; });
    let paused = false;
    const findSpy = jest.spyOn(repository, 'findByOrderItem').mockImplementation(async (id, options) => {
      const current = await originalFind(id, options);
      if (options?.session && !paused) {
        paused = true;
        markRead();
        await release;
      }
      return current;
    });

    const recheck = service.createOrRecheckTaskForOrderItem(String(orderItemId), {
      permissions: ['PRODUCTION:WRITE'], auditContext: {},
    });
    await read;
    await ProductionTask.updateOne({ _id: taskId }, { $set: { designNote: 'concurrent note' } });
    releaseRead();
    await recheck;
    findSpy.mockRestore();

    const stored = await ProductionTask.findById(taskId).lean();
    expect(stored).toMatchObject({ designNote: 'concurrent note', status: 'NEED_SCALE' });
    expect(stored.blockers).toEqual(['SCALED_OUTPUT_MISSING']);
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
  }, 30000);
});
