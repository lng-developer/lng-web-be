jest.mock('../../../src/modules/order/models/orderWorkbenchProjection.model', () => ({
  aggregate: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn(),
  find: jest.fn(),
}));

const OrderWorkbenchProjection = require('../../../src/modules/order/models/orderWorkbenchProjection.model');
const repository = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');

describe('orderWorkbenchProjection.repository', () => {
  test('uses the same full-ID equality and partial-ID contains semantics as the source list', () => {
    expect(repository.buildFilter({ orderId: ' 113-7301293-4168246 ' }).externalOrderId).toBe('113-7301293-4168246');
    expect(repository.buildFilter({ orderId: '113' }).externalOrderId).toEqual({ $regex: '113', $options: 'i' });
  });
  test('base refresh atomically merges existing item enrichments instead of resetting them', async () => {
    await repository.upsertBase({ orderId: 'o', shop: null, case: null, hasCurrentPsd: false, items: [{ orderItemId: 'i', item: { sku: 'NEW' } }] }, { preserveEnrichment: true });
    const update = OrderWorkbenchProjection.findOneAndUpdate.mock.calls[0][1];
    expect(Array.isArray(update)).toBe(true);
    expect(update[0].$set).not.toHaveProperty('case');
    expect(update[0].$set.hasCurrentPsd).toEqual({ $ifNull: ['$hasCurrentPsd', false] });
    expect(update[0].$set.items.$map.in.$mergeObjects).toHaveLength(3);
  });
  beforeEach(() => {
    jest.clearAllMocks();
    OrderWorkbenchProjection.aggregate.mockResolvedValue([]);
    OrderWorkbenchProjection.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue({ orderId: 'order-1' }) });
  });

  test('patches only the requested item subtree', async () => {
    await repository.setItemFields('order-1', 'item-1', { production: { qcStatus: 'APPROVED' } });

    expect(OrderWorkbenchProjection.findOneAndUpdate).toHaveBeenCalledWith(
      { orderId: 'order-1' },
      { $set: { 'items.$[item].production': { qcStatus: 'APPROVED' } } },
      expect.objectContaining({
        arrayFilters: [{ 'item.orderItemId': 'item-1' }],
        returnDocument: 'after',
      }),
    );
  });

  test('reads one projection by order id', async () => {
    const chain = { lean: jest.fn().mockResolvedValue({ orderId: 'order-1' }) };
    OrderWorkbenchProjection.findOne.mockReturnValue(chain);

    await expect(repository.findByOrderId('order-1')).resolves.toEqual({ orderId: 'order-1' });
    expect(OrderWorkbenchProjection.findOne).toHaveBeenCalledWith({ orderId: 'order-1' });
  });

  test('materializes a legacy null listing snapshot when syncing a Listing image', async () => {
    OrderWorkbenchProjection.updateMany.mockResolvedValue({ modifiedCount: 1 });

    await repository.setListingImageByListingId('660000000000000000000003', 'https://example.com/listing.jpg');

    expect(OrderWorkbenchProjection.updateMany).toHaveBeenCalledWith(
      { 'items.item.listingId': expect.anything() },
      [expect.objectContaining({ $set: expect.objectContaining({ items: expect.objectContaining({ $map: expect.any(Object) }) }) })],
      expect.objectContaining({ runValidators: true, updatePipeline: true }),
    );
  });

  test('syncs the PSD asset into listing snapshots linked to a listing', async () => {
    OrderWorkbenchProjection.updateMany.mockResolvedValue({ modifiedCount: 1 });

    await repository.setListingPsdTemplateAssetByListingId(
      '660000000000000000000003',
      '660000000000000000000901',
    );

    expect(OrderWorkbenchProjection.updateMany).toHaveBeenCalledWith(
      { 'items.item.listingId': expect.anything() },
      [expect.objectContaining({ $set: expect.objectContaining({ items: expect.objectContaining({ $map: expect.any(Object) }) }) })],
      expect.objectContaining({ runValidators: true, updatePipeline: true }),
    );
  });

  test('syncs the PSD state into variant snapshots linked to a variant', async () => {
    OrderWorkbenchProjection.updateMany.mockResolvedValue({ modifiedCount: 1 });

    await repository.setListingVariantPsdById(
      '660000000000000000000004',
      '660000000000000000000901',
      { status: 'PRESENT' },
    );

    expect(OrderWorkbenchProjection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ $or: expect.any(Array) }),
      [expect.objectContaining({ $set: expect.objectContaining({ items: expect.objectContaining({ $map: expect.any(Object) }) }) })],
      expect.objectContaining({ runValidators: true, updatePipeline: true }),
    );
  });

  test('image patch cannot attach to a projection refreshed with another source', async () => {
    await repository.setItemFields('order-1', 'item-1', { 'item.listingImageAssetId': 'asset' }, { expectedListingImageUrl: 'https://i.etsystatic.com/old.jpg' });
    expect(OrderWorkbenchProjection.findOneAndUpdate).toHaveBeenCalledWith(
      { orderId: 'order-1' }, expect.anything(), expect.objectContaining({
        arrayFilters: [{ 'item.orderItemId': 'item-1', 'item.item.listingImageUrl': 'https://i.etsystatic.com/old.jpg' }],
      }),
    );
  });

  test('reads a paginated projection page with the workbench default ordering', async () => {
    const chain = {
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([{ orderId: 'order-1' }]),
    };
    OrderWorkbenchProjection.find.mockReturnValue(chain);
    OrderWorkbenchProjection.aggregate.mockResolvedValue([{ total: 7, totalItems: 7 }]);

    const result = await repository.findPage({ page: 2, limit: 3, tab: 'ALL', recordId: 'order-1' });

    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith({ orderId: 'order-1' });
    expect(chain.skip).toHaveBeenCalledWith(3);
    expect(result).toEqual({ items: [{ orderId: 'order-1' }], total: 7, page: 2, limit: 3, totalItems: 7 });
  });

  test('scopes projected detail batches by exact order IDs and authorized shops', async () => {
    const recordIds = ['660000000000000000000301', '660000000000000000000302'];
    const shopIds = ['660000000000000000000201'];
    const chain = {
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    };
    OrderWorkbenchProjection.find.mockReturnValue(chain);

    await repository.findPage({ recordIds, shopIds, limit: recordIds.length });

    const [filter] = OrderWorkbenchProjection.find.mock.calls[0];
    expect(filter.orderId.$in.map(String)).toEqual(recordIds);
    expect(filter.shopId.$in.map(String)).toEqual(shopIds);
    expect(OrderWorkbenchProjection.aggregate.mock.calls[0][0][0]).toEqual({ $match: filter });
  });

  test.each(['stable', 'deleted', 'changed'])('reads a large scoped page in selection order (%s)', async (scenario) => {
    const rows = Array.from({ length: 50 }, (_, index) => ({ _id: String(index), updatedAt: new Date(100) }));
    const page = (result) => ({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(result),
    });
    const keys = page(rows.map(row => ({ ...row, signature: scenario + row._id })));
    const fallback = page(rows.slice(1));
    OrderWorkbenchProjection.find.mockImplementation((filter, fields) => {
      expect(filter.salesChannelCode).toBe('AMAZON');
      expect(filter['items.item.sku']).toEqual({ $regex: '^SELLER-', $options: 'i' });
      if (fields) return keys;
      if (!filter._id) return fallback;
      let batch = rows.filter(row => filter._id.$in.includes(row._id)).reverse();
      if (scenario === 'deleted') batch = batch.filter(row => row._id !== '0');
      if (scenario === 'changed') batch = batch.map(row => row._id === '0' ? { ...row, updatedAt: new Date(200) } : row);
      return page(batch);
    });
    OrderWorkbenchProjection.aggregate.mockResolvedValue([{ total: 100, totalItems: 110 }]);
    const result = await repository.findPage({ page: 2, limit: 50, employeeCode: 'SELLER', salesChannelCode: 'AMAZON' });
    expect(keys.skip).toHaveBeenCalledWith(50);
    expect(keys.sort).toHaveBeenCalledWith({ orderedAt: -1, _id: -1 });
    expect(result.items).toEqual(scenario === 'stable' ? rows : rows.slice(1));
    expect(result.totalItems).toBe(110);
    expect(OrderWorkbenchProjection.find).toHaveBeenCalledTimes(scenario === 'stable' ? 5 : 6);
  });

  test('prioritizes tracking pending deadlines without applying the SLA sort to other orders', async () => {
    OrderWorkbenchProjection.aggregate.mockResolvedValue([]);

    const shopId = '660000000000000000000201';
    await repository.findPage({ shopId, sort: 'shipByDate', page: 2, limit: 10 });

    const [pipeline] = OrderWorkbenchProjection.aggregate.mock.calls[0];
    expect(String(pipeline[0].$match.shopId)).toBe(shopId);
    expect(typeof pipeline[0].$match.shopId).toBe('object');
    expect(pipeline[0].$match).not.toHaveProperty('items.item.status');
    expect(pipeline[1].$set.trackingPending.$and).toContainEqual({
      $in: ['TRACKING_PENDING', { $ifNull: ['$items.item.status', []] }],
    });
    expect(pipeline[2].$set.trackingSlaDate.$cond[2]).toBeNull();
    expect(pipeline.slice(3, 6)).toEqual([
      { $sort: { trackingPending: -1, trackingSlaMissing: 1, trackingSlaDate: 1, orderedAt: -1, _id: -1 } },
      { $skip: 10 },
      { $limit: 10 },
    ]);
  });

  test('filters and counts New orders by orderedAt from the last 24 hours', async () => {
    const now = new Date('2026-09-05T12:00:00.000Z');
    jest.useFakeTimers().setSystemTime(now);
    const chain = {
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    };
    OrderWorkbenchProjection.find.mockReturnValue(chain);
    OrderWorkbenchProjection.aggregate.mockResolvedValue([{}]);

    await repository.findPage({ tab: 'NEW_ORDER' });
    await repository.countByTabs();

    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith({
      orderedAt: { $gte: new Date('2026-09-04T12:00:00.000Z') },
      status: { $in: expect.arrayContaining(['IMPORTED', 'PROCESSING']) },
    }, expect.any(Object));
    const countCall = OrderWorkbenchProjection.aggregate.mock.calls.find((call) => call[0].some((stage) => stage.$group && stage.$group.NEW_ORDER));
    const group = countCall[0].find((stage) => stage.$group).$group;
    expect(group.NEW_ORDER).toEqual({
      $sum: {
        $cond: [
          {
            $and: [
              { $gte: ['$orderedAt', new Date('2026-09-04T12:00:00.000Z')] },
              { $ne: ['$status', 'CANCELLED'] },
            ],
          },
          1,
          0,
        ],
      },
    });
    jest.useRealTimers();
  });

  test('applies workbench tab, search, and item filters without joins', async () => {
    OrderWorkbenchProjection.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    });

    await repository.findPage({
      tab: 'NEEDS_MAPPING', search: 'nurse', employeeCode: 'J2501', vendorId: 'vendor-1',
    });

    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith(expect.objectContaining({
      'items.item.status': 'MAPPING_PENDING',
      'items.item.sku': { $regex: '^J2501-', $options: 'i' },
      $or: expect.arrayContaining([
        { externalOrderId: { $regex: 'nurse', $options: 'i' } },
        { 'items.item.title': { $regex: 'nurse', $options: 'i' } },
      ]),
    }), expect.any(Object));
  });

  test('uses source order timestamps for historical filters and sorting', async () => {
    const chain = {
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    };
    OrderWorkbenchProjection.find.mockReturnValue(chain);

    await repository.findPage({ createdAtFrom: '2026-09-01', sort: '-createdAt' });

    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith({ sourceCreatedAt: { $gte: new Date('2026-09-01') } }, expect.any(Object));
    expect(chain.sort).toHaveBeenCalledWith({ sourceCreatedAt: -1, _id: 1 });
  });

  test('matches the current PSD tab using the persisted current-readiness result', async () => {
    OrderWorkbenchProjection.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    });

    await repository.findPage({ tab: 'NO_PSD' });

    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith({
      hasCurrentPsd: false,
      status: { $in: expect.arrayContaining(['IMPORTED', 'PROCESSING']) },
    }, expect.any(Object));
  });

  test('counts all workbench tabs from projection rows without lookups', async () => {
    OrderWorkbenchProjection.aggregate.mockResolvedValueOnce([{ ALL: 7, NO_PSD: 2, NEEDS_MAPPING: 1 }]);

    const result = await repository.countByTabs({
      shopIds: ['shop-1'],
      search: 'nurse',
      employeeCode: 'J2501',
      vendorId: 'vendor-1',
      stage: 'TRACKING_PENDING',
    });

    expect(OrderWorkbenchProjection.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      {
        $match: expect.objectContaining({
          shopId: { $in: ['shop-1'] },
          'items.item.sku': { $regex: '^J2501-', $options: 'i' },
          'items.item.status': 'TRACKING_PENDING',
          $or: expect.any(Array),
          $and: expect.any(Array),
        }),
      },
      expect.objectContaining({ $group: expect.any(Object) }),
      { $project: { _id: 0 } },
    ]));
    const pipeline = OrderWorkbenchProjection.aggregate.mock.calls[0][0];
    expect(pipeline.find((stage) => stage.$group).$group.DELIVERED).toEqual({
      $sum: { $cond: [{ $ne: [{ $ifNull: ['$deliveredAt', null] }, null] }, 1, 0] },
    });
    expect(result).toEqual(expect.objectContaining({ ALL: 7, NO_PSD: 2, NEEDS_MAPPING: 1 }));
  });

  test('filters by stage TRACKING_PENDING and READY_FOR_SCALE', async () => {
    OrderWorkbenchProjection.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    });

    await repository.findPage({ stage: 'TRACKING_PENDING' });
    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith(expect.objectContaining({
      'items.item.status': 'TRACKING_PENDING',
    }), expect.any(Object));

    await repository.findPage({ stage: 'READY_FOR_SCALE' });
    expect(OrderWorkbenchProjection.find).toHaveBeenCalledWith(expect.objectContaining({
      $and: expect.arrayContaining([
        {
          $or: [
            { 'items.production.scaleStatus': 'NEED_SCALE' },
            { 'items.item.status': 'NEED_PRODUCTION' },
          ],
        },
      ]),
    }), expect.any(Object));
  });

  test('excludes CANCELLED orders from operational tabs (NO_PSD, ADDRESS_ISSUE, PAYMENT_PENDING, item tabs)', async () => {
    OrderWorkbenchProjection.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]),
    });

    const operationalTabs = ['NO_PSD', 'ADDRESS_ISSUE', 'PAYMENT_PENDING', 'NEEDS_CUSTOMIZATION', 'NEEDS_MAPPING'];
    for (const tab of operationalTabs) {
      await repository.findPage({ tab });
      const lastCall = OrderWorkbenchProjection.find.mock.calls.at(-1)[0];
      expect(lastCall.status).toBeDefined();
      expect(lastCall.status.$in).toBeDefined();
      expect(lastCall.status.$in).not.toContain('CANCELLED');
    }
  });

  test('tabCountGroupStage excludes CANCELLED orders from count expressions of active tabs', async () => {
    OrderWorkbenchProjection.aggregate.mockResolvedValueOnce([{}]);
    await repository.countByTabs();

    const group = OrderWorkbenchProjection.aggregate.mock.calls.at(-1)[0].find((stage) => stage.$group).$group;
    const activeTabs = ['NEW_ORDER', 'NO_COST_CENTER', 'NO_PSD', 'ADDRESS_ISSUE', 'PAYMENT_PENDING', 'NEEDS_CUSTOMIZATION', 'NEEDS_MAPPING', 'READY_FOR_PRODUCTION', 'SENT_TO_VENDOR', 'TRACKING_PENDING'];
    for (const tab of activeTabs) {
      const cond = group[tab].$sum.$cond[0];
      expect(JSON.stringify(cond)).toContain('{"$ne":["$status","CANCELLED"]}');
    }
  });
});
