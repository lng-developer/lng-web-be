jest.mock('../../../src/modules/production/models/productionTask.model', () => ({
  aggregate: jest.fn(),
  countDocuments: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

const mongoose = require('mongoose');
const ProductionTask = require('../../../src/modules/production/models/productionTask.model');
const repository = require('../../../src/modules/production/repositories/productionTask.repository');

describe('productionTask.repository', () => {
  test('Seller asset lookup requires both an owned item and a matching input or output asset', async () => {
    const chain = { select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(null) };
    ProductionTask.findOne.mockReturnValueOnce(chain);
    await expect(repository.findSellerTaskReferencingAsset('asset-a', ['item-a'])).resolves.toBeNull();
    expect(ProductionTask.findOne).toHaveBeenCalledWith(expect.objectContaining({ orderItemId: { $in: ['item-a'] },
      $or: expect.arrayContaining([{ 'fileChecks.inputAssetId': 'asset-a' }, { 'fileChecks.outputAssetId': 'asset-a' }]),
    }));
  });
  test('input lookup intersects exact asset references with current assignee', async () => {
    const chain = { select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(null) };
    ProductionTask.findOne.mockReturnValueOnce(chain);
    await expect(repository.findAssignedTaskReferencingInputAsset('asset', 'designer')).resolves.toBeNull();
    expect(ProductionTask.findOne).toHaveBeenCalledWith({ assignedDesignUserId: 'designer', $or: [
      { 'fileChecks.inputAssetId': 'asset' },
      { 'listingSnapshot.psdTemplateAssetId': 'asset' },
      { 'customizationSnapshot.customerInputs.images.assetId': 'asset' },
      { 'customizationSnapshot.imageAssets.assetId': 'asset' },
    ] });
    expect(chain.select).toHaveBeenCalledWith('_id');
    expect(chain.lean).toHaveBeenCalled();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function mockFind(items = []) {
    const chain = {
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(items),
    };
    ProductionTask.find.mockReturnValue(chain);
    ProductionTask.countDocuments.mockResolvedValue(items.length);
    return chain;
  }

  test('reads the urgency table page once with a narrow projection and the scoped count', async () => {
    ProductionTask.aggregate.mockResolvedValueOnce([]);
    await repository.list({ projection: 'table', sort: 'urgency', limit: 100, shopId: 'shop-a' });
    expect(ProductionTask.aggregate).toHaveBeenCalledTimes(1);
    const pipeline = ProductionTask.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toEqual({ shopId: 'shop-a' });
    expect(ProductionTask.countDocuments).toHaveBeenCalledWith(pipeline[0].$match);
    const projection = pipeline[1].$project;
    expect(projection).toMatchObject({ 'orderItemSnapshot.externalOrderId': 1, assignedDesignUserId: 1 });
    expect(Object.keys(projection).join(' ')).not.toMatch(/customization|fileChecks|templateSnapshot|vendor/i);
    const chain = mockFind();
    await repository.list({ projection: 'table' });
    expect(chain.select).toHaveBeenCalledWith(projection);
  });

  test('type filter is shared by pagination, totals and export; PNG includes its full lifecycle', async () => {
    mockFind();
    ProductionTask.aggregate.mockResolvedValue([]);
    const query = { view: 'SCALE', designType: 'CUSTOM_IMAGE', assignedDesignUserId: null };
    await repository.list(query);
    const filter = ProductionTask.find.mock.calls[0][0];
    expect(filter).toMatchObject({ designType: 'CUSTOM_IMAGE', assignedDesignUserId: null });
    expect(filter.status).toBeUndefined();
    expect(ProductionTask.countDocuments).toHaveBeenCalledWith(filter);
    await repository.summarize(query);
    expect(ProductionTask.aggregate.mock.calls[0][0][0].$match).toEqual(filter);
    await repository.listForExport(query);
    expect(ProductionTask.find).toHaveBeenLastCalledWith(filter);
  });

  test('shares identical in-flight urgency table reads within the scoped filter only', async () => {
    ProductionTask.aggregate.mockResolvedValue([]);
    ProductionTask.countDocuments.mockResolvedValue(0);
    const query = { projection: 'table', sort: 'urgency', limit: 10, shopId: 'shop-a' };
    await Promise.all([repository.list(query), repository.list({ ...query }), repository.list({ ...query, shopId: 'shop-b' })]);
    expect(ProductionTask.aggregate).toHaveBeenCalledTimes(2);
    expect(ProductionTask.countDocuments).toHaveBeenCalledTimes(2);

    await repository.list(query);
    expect(ProductionTask.aggregate).toHaveBeenCalledTimes(3);
  });

  test('QC team restriction intersects search and is reused for totals and export', async () => {
    mockFind();
    const member = '660000000000000000000201';
    await repository.list({ view: 'QC', qcTeamAccountIds: [member], search: 'napkin' });
    const filter = ProductionTask.find.mock.calls[0][0];
    const memberId = new (require('mongoose').Types.ObjectId)(member);
    expect(filter.qcStatus).toEqual({ $in: ['PENDING', 'PASSED', 'REJECTED'] });
    expect(filter.status).toEqual({ $ne: 'CANCELLED' });
    expect(filter.$and).toContainEqual({ $or: [
      { assignedDesignUserId: { $in: [memberId] } },
      { csAssigneeId: { $in: [memberId] } },
      { 'fileChecks.outputWorkerId': { $in: [memberId] } },
    ] });
    expect(ProductionTask.countDocuments).toHaveBeenCalledWith(filter);
    await repository.listForExport({ view: 'QC', qcTeamAccountIds: [member], search: 'napkin' });
    expect(ProductionTask.find).toHaveBeenLastCalledWith(filter);
  });

  test('QC team aggregation uses BSON identities rather than uncast string ids', async () => {
    ProductionTask.aggregate.mockResolvedValueOnce([]);
    await repository.summarizeQueueCounts({ view: 'QC', qcTeamAccountIds: ['660000000000000000000201'] });
    const match = ProductionTask.aggregate.mock.calls[0][0][0].$match;
    const id = match.$or[0].assignedDesignUserId.$in[0];
    expect(id).toBeInstanceOf(require('mongoose').Types.ObjectId);
    expect(String(id)).toBe('660000000000000000000201');
  });

  test('summarizeQueueCounts casts string assignedDesignUserId and shopId to BSON ObjectIds for aggregation match', async () => {
    ProductionTask.aggregate.mockResolvedValueOnce([]);
    await repository.summarizeQueueCounts({
      assignedDesignUserId: '660000000000000000000903',
      shopId: '660000000000000000000201',
    });
    const match = ProductionTask.aggregate.mock.calls[0][0][0].$match;
    expect(match.assignedDesignUserId).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(match.assignedDesignUserId)).toBe('660000000000000000000903');
    expect(match.shopId).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(match.shopId)).toBe('660000000000000000000201');
  });

  test('list builds filters, search query, and pagination', async () => {
    const chain = mockFind([{ _id: 'task-1' }]);

    const result = await repository.list({
      status: 'NEED_SCALE',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'NOT_READY',
      salesChannelCode: 'AMAZON',
      blocker: 'SCALED_OUTPUT_MISSING',
      designAssignmentStatus: 'UNASSIGNED',
      assignedDesignUserId: null,
      csStatus: 'UNASSIGNED',
      csUnassigned: true,
      shopId: '660000000000000000000201',
      search: 'J2605',
      page: 2,
      limit: 10,
    });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      status: 'NEED_SCALE',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'NOT_READY',
      'orderItemSnapshot.salesChannelCode': 'AMAZON',
      blockers: 'SCALED_OUTPUT_MISSING',
      assignedDesignUserId: null,
      csAssigneeId: null,
      csStatus: 'UNASSIGNED',
      shopId: new mongoose.Types.ObjectId('660000000000000000000201'),
      $or: expect.arrayContaining([
        { 'orderItemSnapshot.externalOrderId': expect.any(RegExp) },
        { 'orderItemSnapshot.externalItemId': expect.any(RegExp) },
        { 'orderItemSnapshot.sku': expect.any(RegExp) },
        { 'orderItemSnapshot.asin': expect.any(RegExp) },
        { 'orderItemSnapshot.title': expect.any(RegExp) },
      ]),
    }));
    expect(chain.select).toHaveBeenCalledWith(expect.stringContaining('orderItemSnapshot'));
    expect(chain.select).toHaveBeenCalledWith(expect.not.stringContaining('statusHistory'));
    expect(chain.sort).toHaveBeenCalledWith({ updatedAt: -1 });
    expect(chain.skip).toHaveBeenCalledWith(10);
    expect(chain.limit).toHaveBeenCalledWith(10);
    expect(result).toEqual({ items: [{ _id: 'task-1' }], total: 1, page: 2, limit: 10 });
  });

  test('list filters seller code and failed tab without losing search', async () => {
    mockFind([]);

    await repository.list({
      sellerCode: 'J2605',
      tab: 'FAILED',
      search: 'ORDER-1',
    });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      'orderItemSnapshot.sku': expect.any(RegExp),
      $and: expect.arrayContaining([
        { $or: expect.arrayContaining([{ status: 'QC_REJECTED' }, { status: 'CANCELLED' }]) },
        { $or: expect.arrayContaining([{ 'orderItemSnapshot.externalOrderId': expect.any(RegExp) }]) },
      ]),
    }));
  });

  test('list maps address invalid tab to order address status', async () => {
    mockFind([]);

    await repository.list({ tab: 'ADDRESS_INVALID' });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      'orderSnapshot.addressValidationStatus': 'INVALID',
    }));
  });

  test('updates scaled output only while the task is mutable', async () => {
    const lean = jest.fn().mockResolvedValue({ _id: 'task-1', status: 'QC_PENDING' });
    ProductionTask.findOneAndUpdate.mockReturnValue({ lean });

    const result = await repository.updateScaledOutputIfMutable('task-1', {
      fileChecks: [],
      status: 'QC_PENDING',
    });

    expect(ProductionTask.findOneAndUpdate).toHaveBeenCalledWith({
      _id: 'task-1',
      status: { $nin: ['READY_TO_SEND_VENDOR', 'SENT_TO_VENDOR', 'CANCELLED'] },
      qcStatus: { $ne: 'PASSED' },
    }, {
      $set: { fileChecks: [], status: 'QC_PENDING' },
    }, {
      returnDocument: 'after',
      runValidators: true,
    });
    expect(result).toEqual({ _id: 'task-1', status: 'QC_PENDING' });
  });

  test('Designer upload and slot creation atomically require the expected assignee', async () => {
    ProductionTask.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    const options = { assignedDesignUserId: '660000000000000000000201' };
    await repository.appendFileCheckIfMutable('task-1', { slotKey: 'FRONT' }, options);
    await repository.updateFileCheckOutputIfMutable('task-1', 'check-1', {}, { outputAssetId: 'asset-1' }, options);
    for (const [filter] of ProductionTask.findOneAndUpdate.mock.calls) {
      expect(filter.assignedDesignUserId).toBe(options.assignedDesignUserId);
      expect(filter.status.$nin).toContain('CANCELLED');
    }
  });

  test('findByOrderItem joins the caller transaction', async () => {
    const session = {};
    const query = {
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ _id: 'task-1' }),
    };
    ProductionTask.findOne.mockReturnValue(query);

    await repository.findByOrderItem('item-1', { session });

    expect(query.session).toHaveBeenCalledWith(session);
  });

  test.each([
    [{ value: { _id: 'task-1' }, lastErrorObject: { updatedExisting: false } }, true],
    [{ value: { _id: 'task-1' }, lastErrorObject: { updatedExisting: true } }, false],
  ])('reports whether an order-item upsert created the task', async (metadata, created) => {
    const lean = jest.fn().mockResolvedValue(metadata);
    ProductionTask.findOneAndUpdate.mockReturnValue({ lean });

    const result = await repository.upsertByOrderItemWithResult(
      'item-1',
      { orderSnapshot: { status: 'PROCESSING' } },
      { setOnInsert: { status: 'NEED_SCALE', designNote: null } },
    );

    expect(ProductionTask.findOneAndUpdate).toHaveBeenCalledWith(
      { orderItemId: 'item-1' },
      {
        $set: { orderSnapshot: { status: 'PROCESSING' } },
        $setOnInsert: { status: 'NEED_SCALE', designNote: null },
      },
      expect.objectContaining({
        upsert: true,
        returnDocument: 'after',
        includeResultMetadata: true,
      }),
    );
    expect(result).toEqual({ task: { _id: 'task-1' }, created });
  });

  test('appends one file check only when the task is mutable and the slot is absent', async () => {
    const lean = jest.fn().mockResolvedValue({ _id: 'task-1' });
    ProductionTask.findOneAndUpdate.mockReturnValue({ lean });
    const fileCheck = { slotKey: 'FRONT', qcStatus: 'NOT_READY' };

    await repository.appendFileCheckIfMutable('task-1', fileCheck);

    expect(ProductionTask.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'task-1',
        'fileChecks.slotKey': { $ne: 'FRONT' },
        qcStatus: { $ne: 'PASSED' },
      }),
      { $push: { fileChecks: fileCheck } },
      expect.objectContaining({ returnDocument: 'after', runValidators: true }),
    );
  });

  test('updates one file check only when its authoritative snapshot still matches', async () => {
    const lean = jest.fn().mockResolvedValue({ _id: 'task-1' });
    ProductionTask.findOneAndUpdate.mockReturnValue({ lean });
    const expected = { outputAssetId: 'old', scaleStatus: 'SCALED', qcStatus: 'PENDING' };
    const patch = { outputAssetId: 'new', qcStatus: 'PENDING' };

    await repository.updateFileCheckOutputIfMutable('task-1', 'check-1', expected, patch);

    expect(ProductionTask.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'task-1',
        fileChecks: { $elemMatch: expect.objectContaining({ _id: 'check-1', ...expected }) },
        qcStatus: { $ne: 'PASSED' },
      }),
      { $set: { 'fileChecks.$[check].outputAssetId': 'new', 'fileChecks.$[check].qcStatus': 'PENDING' } },
      expect.objectContaining({
        arrayFilters: [{ 'check._id': 'check-1' }],
        returnDocument: 'after',
        runValidators: true,
      }),
    );
  });

  test('summarize returns status, assignment, and channel count maps', async () => {
    ProductionTask.aggregate.mockResolvedValueOnce([
      {
        totals: [{
          total: 5,
          unassigned: 1,
          assigned: 4,
          blocked: 1,
          needScale: 2,
          qcPending: 1,
          scaleQueue: 3,
          qcQueue: 1,
          readyToSendVendor: 1,
          addressInvalid: 0,
          failed: 0,
          csUnassigned: 2,
          csAssigned: 3,
        }],
        blockers: [{ _id: 'SCALED_OUTPUT_MISSING', count: 2 }],
        scaleStatuses: [{ _id: 'NEED_SCALE', count: 2 }, { _id: 'SCALED', count: 3 }],
        qcStatuses: [{ _id: 'NOT_READY', count: 2 }, { _id: 'PASSED', count: 3 }],
        assignmentStatuses: [{ _id: 'UNASSIGNED', count: 1 }, { _id: 'ASSIGNED', count: 2 }, { _id: 'OUTPUT_UPLOADED', count: 2 }],
        csStatuses: [{ _id: 'UNASSIGNED', count: 2 }, { _id: 'DONE', count: 3 }],
        salesChannels: [{ _id: 'AMAZON', count: 4 }, { _id: 'ETSY', count: 1 }],
      },
    ]);

    const result = await repository.summarize({ salesChannelCode: 'AMAZON' });

    expect(ProductionTask.countDocuments).not.toHaveBeenCalled();
    expect(ProductionTask.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      { $match: expect.objectContaining({ 'orderItemSnapshot.salesChannelCode': 'AMAZON' }) },
    ]));
    expect(result).toMatchObject({
      total: 5,
      scaleQueue: 3,
      qcQueue: 1,
      byScaleStatus: { NEED_SCALE: 2, SCALED: 3 },
      byQcStatus: { NOT_READY: 2, PASSED: 3 },
      byAssignmentStatus: { UNASSIGNED: 1, ASSIGNED: 2, OUTPUT_UPLOADED: 2 },
      addressInvalid: 0,
      failed: 0,
      csUnassigned: 2,
      csAssigned: 3,
      byCsStatus: { UNASSIGNED: 2, DONE: 3 },
      bySalesChannelCode: { AMAZON: 4, ETSY: 1 },
      blockers: { SCALED_OUTPUT_MISSING: 2 },
    });
  });

  test('list maps OUTPUT_UPLOADED assignment status to output statuses', async () => {
    mockFind([]);

    await repository.list({ designAssignmentStatus: 'OUTPUT_UPLOADED' });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      status: { $in: ['QC_PENDING', 'QC_REJECTED', 'READY_TO_SEND_VENDOR', 'SENT_TO_VENDOR'] },
    }));
  });

  test('list limits the QC view to tasks pending QC', async () => {
    mockFind([]);

    await repository.list({ view: 'QC', qcStatus: 'REJECTED' });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      qcStatus: 'REJECTED',
      status: { $ne: 'CANCELLED' },
    }));
  });

  test('list limits the Scale view to tasks requiring design work', async () => {
    mockFind([]);

    await repository.list({ view: 'SCALE' });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      status: { $in: ['NEED_SCALE', 'QC_REJECTED', 'QC_PENDING', 'READY_TO_SEND_VENDOR', 'SENT_TO_VENDOR', 'BLOCKED'] },
    }));
  });

  test('list honors an explicit status in the Scale view', async () => {
    mockFind([]);

    await repository.list({ view: 'SCALE', status: 'QC_REJECTED' });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      status: 'QC_REJECTED',
    }));
  });

  test('summarizeQueueCounts returns canonical scale, QC, and blocked totals in one aggregation', async () => {
    ProductionTask.aggregate.mockResolvedValueOnce([
      { total: 10, blocked: 3, scaleQueue: 5, needScale: 4, qcRejected: 1, qcPending: 0, qcQueue: 2, ready: 1, sent: 2, cancelled: 1, unclassified: 0 },
    ]);

    const result = await repository.summarizeQueueCounts({ salesChannelCode: 'AMAZON' });

    expect(ProductionTask.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      { $match: expect.objectContaining({ 'orderItemSnapshot.salesChannelCode': 'AMAZON' }) },
    ]));
    expect(result).toEqual({
      total: 10, blocked: 3, scaleQueue: 5, needScale: 4, qcRejected: 1, qcPending: 0, qcQueue: 2, ready: 1, sent: 2, cancelled: 1, unclassified: 0, unassigned: 0,
    });
  });

  test('list can hide tasks without a PSD template input', async () => {
    mockFind([]);

    await repository.list({ psdReadyOnly: true });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      fileChecks: {
        $elemMatch: {
          sourceType: 'PSD_TEMPLATE',
          inputAssetId: { $exists: true, $ne: null },
        },
      },
    }));
  });

  test('list filters ready-for-scale tasks to a valid address, matched vendor, PSD, and no blockers', async () => {
    mockFind([]);

    await repository.list({ readyForScale: true });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      vendorProductSnapshot: { $ne: null },
      vendorCostCenterSnapshot: { $ne: null },
      'orderSnapshot.addressValidationStatus': { $in: ['VALID', 'OVERRIDDEN'] },
      $and: expect.arrayContaining([
        { $or: [{ blockers: { $size: 0 } }, { blockers: { $exists: false } }] },
        { fileChecks: { $elemMatch: { sourceType: 'PSD_TEMPLATE', inputAssetId: { $ne: null } } } },
      ]),
    }));
  });

  test('list filters by date ranges, scale/qc users, and custom sort', async () => {
    const chain = mockFind([]);
    const createdFrom = new Date('2026-07-01T00:00:00.000Z');
    const createdTo = new Date('2026-07-02T00:00:00.000Z');
    const assignedFrom = new Date('2026-07-03T00:00:00.000Z');
    const readyTo = new Date('2026-07-04T00:00:00.000Z');

    await repository.list({
      dateFrom: createdFrom,
      dateTo: createdTo,
      assignedAtFrom: assignedFrom,
      readyAtTo: readyTo,
      assignedDesignUserId: '660000000000000000000903',
      qcBy: '660000000000000000000904',
      csAssigneeId: '660000000000000000000905',
      csStatus: 'IN_PROGRESS',
      sort: '-readyAt,assignedAt',
    });

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      createdAt: { $gte: createdFrom, $lte: createdTo },
      assignedAt: { $gte: assignedFrom },
      readyAt: { $lte: readyTo },
      assignedDesignUserId: new mongoose.Types.ObjectId('660000000000000000000903'),
      qcBy: new mongoose.Types.ObjectId('660000000000000000000904'),
      csAssigneeId: new mongoose.Types.ObjectId('660000000000000000000905'),
      csStatus: 'IN_PROGRESS',
    }));
    expect(chain.sort).toHaveBeenCalledWith({ readyAt: -1, assignedAt: 1, _id: 1 });
  });

  test('listPsdBlockedByListingId returns compact PSD-blocked tasks for listing', async () => {
    const chain = mockFind([{ _id: 'task-1' }]);

    const result = await repository.listPsdBlockedByListingId('660000000000000000000501');

    expect(ProductionTask.find).toHaveBeenCalledWith(expect.objectContaining({
      blockers: 'PSD_MISSING',
      $or: expect.arrayContaining([
        { 'listingSnapshot.id': '660000000000000000000501' },
        { 'listingSnapshot._id': '660000000000000000000501' },
      ]),
    }));
    expect(chain.select).toHaveBeenCalledWith('_id orderItemId shopId blockers orderItemSnapshot');
    expect(result).toEqual([{ _id: 'task-1' }]);
  });

  test('bulk listing lookup supports string and legacy ObjectId snapshots with lean results', async () => {
    const chain = mockFind([{ _id: 'task-1' }]);
    const id = '660000000000000000000501';
    await expect(repository.listPsdBlockedByListingIds([id])).resolves.toEqual([{ _id: 'task-1' }]);
    expect(ProductionTask.find).toHaveBeenCalledWith({ blockers: 'PSD_MISSING', $or: [
      { 'listingSnapshot.id': { $in: [id] } },
      { 'listingSnapshot._id': { $in: [id, new mongoose.Types.ObjectId(id)] } },
    ] });
    expect(chain.select).toHaveBeenCalledWith('_id orderItemId shopId blockers orderItemSnapshot listingSnapshot');
    expect(chain.lean).toHaveBeenCalledTimes(1);
    ProductionTask.find.mockClear();
    await expect(repository.listPsdBlockedByListingIds([])).resolves.toEqual([]);
    expect(ProductionTask.find).not.toHaveBeenCalled();
  });

  test('listPsdBlockedByOrderItemIds returns compact tasks for stale listing snapshots', async () => {
    const chain = mockFind([{ _id: 'task-1' }]);
    const orderItemIds = ['660000000000000000000401'];

    const result = await repository.listPsdBlockedByOrderItemIds(orderItemIds);

    expect(ProductionTask.find).toHaveBeenCalledWith({
      blockers: 'PSD_MISSING',
      orderItemId: { $in: orderItemIds },
    });
    expect(chain.select).toHaveBeenCalledWith('_id orderItemId shopId blockers orderItemSnapshot listingSnapshot');
    expect(result).toEqual([{ _id: 'task-1' }]);
  });

  test('lists only QC-passed tasks for score recovery', async () => {
    const chain = mockFind([{ _id: 'task-1' }]);

    await expect(repository.listQcPassedForWorkScore(25)).resolves.toEqual([{ _id: 'task-1' }]);

    expect(ProductionTask.find).toHaveBeenCalledWith({ qcStatus: 'PASSED' });
    expect(chain.limit).toHaveBeenCalledWith(25);
  });
});

test('urgency sorts deadline then order age before pagination, with missing dates last', async () => {
  ProductionTask.aggregate.mockResolvedValue([]); ProductionTask.countDocuments.mockResolvedValue(0);
  await repository.list({ sort: 'urgency', page: 2, limit: 10 });
  const pipeline = ProductionTask.aggregate.mock.calls.at(-1)[0];
  expect(pipeline.find(s => s.$sort).$sort).toEqual({ queueClosed: 1, queueDeadline: 1, queueOrderedAt: 1, _id: 1 });
  expect(pipeline.findIndex(s => s.$sort)).toBeLessThan(pipeline.findIndex(s => s.$skip));
  expect(pipeline.find(s => s.$skip)).toEqual({ $skip: 10 });
  expect(pipeline.find(s => s.$set).$set.queueDeadline.$ifNull[0]).toBe('$orderSnapshot.shipByDate');
  expect(pipeline.find(s => s.$set).$set.queueOrderedAt).toEqual({ $ifNull: ['$orderSnapshot.orderedAt', '$createdAt'] });
});
