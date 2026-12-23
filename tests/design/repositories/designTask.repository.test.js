const mockAggregate = jest.fn();
const mockFind = jest.fn();
const mockFindOne = jest.fn();
const mockCountDocuments = jest.fn();
const mockFindOneAndUpdate = jest.fn();

jest.mock('../../../src/modules/design/models/designTask.model', () => ({
  aggregate: mockAggregate,
  find: mockFind,
  findOne: mockFindOne,
  countDocuments: mockCountDocuments,
  findOneAndUpdate: mockFindOneAndUpdate,
}));

const mongoose = require('mongoose');
const repository = require('../../../src/modules/design/repositories/designTask.repository');

describe('designTask.repository', () => {
  test('requires the exact approved PSD output within the design query scope', async () => {
    mockFindOne.mockReturnValueOnce({ select: () => ({ lean: async () => null }) });
    await repository.findApprovedPsdTaskByAsset('asset-a', { shopIds: ['shop-a'] });
    expect(mockFindOne).toHaveBeenCalledWith({
      taskType: 'PSD_TEMPLATE', status: 'APPROVED', approvedAssetId: 'asset-a', ideaScope: { $ne: 'TEAM' },
      shopId: { $in: ['shop-a'] },
    });
  });

  test('PSD ownership remains an AND constraint when search targets another listing', () => {
    const filter = repository.buildFilter({ search: 'OTHER', sellerRequestedByAccountId: 'seller-a', sellerListingIds: ['listing-a'] });
    expect(filter.$and).toEqual([{ $or: [{ requestedByAccountId: 'seller-a' }, { listingId: { $in: ['listing-a'] } }] }]);
    expect(filter.$or).toBeDefined();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('conditional updates match the observed status and recipient atomically', async () => {
    mockFindOneAndUpdate.mockReturnValue({ lean: async () => null });
    const result = await repository.updateById('task', { status: 'IN_PROGRESS' }, {
      status: 'ASSIGNED', assignedDesignerId: 'member-a',
    });
    expect(result).toBeNull();
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'task', status: 'ASSIGNED', assignedDesignerId: 'member-a' },
      { $set: { status: 'IN_PROGRESS' } },
      expect.objectContaining({ runValidators: true }),
    );
  });

  test('buildFilter supports UI search, dates, priority, and listing PSD status', () => {
    const taskId = '660000000000000000510001';
    const filter = repository.buildFilter({
      search: taskId,
      dateFrom: '2026-07-01',
      dateTo: '2026-07-14',
      priority: 'HIGH',
      psdStatus: 'MISSING',
      salesChannelCode: 'ETSY',
    });

    expect(filter.priority).toBe('HIGH');
    expect(filter['listingSnapshot.psdStatus']).toBe('MISSING');
    expect(filter['listingSnapshot.salesChannelCode']).toBe('ETSY');
    expect(filter.createdAt).toMatchObject({
      $gte: new Date('2026-07-01'),
      $lte: new Date('2026-07-14'),
    });
    expect(filter.$or).toEqual(expect.arrayContaining([
      { _id: new mongoose.Types.ObjectId(taskId) },
      expect.objectContaining({ 'listingSnapshot.asin': expect.any(RegExp) }),
      expect.objectContaining({ 'listingSnapshot.etsyListingId': expect.any(RegExp) }),
      expect.objectContaining({ 'listingSnapshot.sku': expect.any(RegExp) }),
      expect.objectContaining({ 'listingSnapshot.title': expect.any(RegExp) }),
    ]));
  });


  test('buildFilter supports explicit asin and etsyListingId filters', () => {
    const filter = repository.buildFilter({
      asin: 'B0HGD12L9P',
      etsyListingId: '1793859852095',
    });
    expect(filter['listingSnapshot.asin']).toBe('B0HGD12L9P');
    expect(filter['listingSnapshot.etsyListingId']).toBe('1793859852095');
  });
  test('buildSort only allows known fields and defaults to updatedAt desc', () => {
    expect(repository.buildSort({ sortBy: 'createdAt', sortOrder: 'asc' })).toEqual({ createdAt: 1, _id: 1 });
    expect(repository.buildSort({ sortBy: 'bad', sortOrder: 'asc' })).toEqual({ updatedAt: -1, _id: -1 });
  });

  test('overlapping IDEA pages reuse reads only within the same filter and scope', async () => {
    const cursor = {
      sort: () => cursor,
      skip: () => cursor,
      limit: () => cursor,
      lean: async () => [{ _id: 'idea' }],
    };
    mockFind.mockReturnValue(cursor);
    mockCountDocuments.mockResolvedValue(1);
    const scoped = { taskType: 'IDEA', shopIds: ['660000000000000000510001'], search: 'shirt', page: 1, limit: 10 };

    const [first, same] = await Promise.all([
      repository.list(scoped),
      repository.list({ ...scoped, search: ' shirt ' }),
      repository.list({ ...scoped, search: 'hoodie' }),
      repository.list({ ...scoped, shopIds: ['660000000000000000510002'] }),
    ]);

    expect(first).toEqual(same);
    expect(mockFind).toHaveBeenCalledTimes(3);
    expect(mockCountDocuments).toHaveBeenCalledTimes(3);
    await repository.list(scoped);
    expect(mockFind).toHaveBeenCalledTimes(4);
    expect(mockCountDocuments).toHaveBeenCalledTimes(4);
  });

  test('listTaskFileLinks filters by task type and paginates flattened file roles in the database', async () => {
    mockAggregate.mockResolvedValue([{ items: [], byRole: [{ _id: 'APPROVED', count: 23 }] }]);

    const result = await repository.listTaskFileLinks({ taskType: 'PSD_TEMPLATE', role: 'APPROVED', page: 2, limit: 10 });

    const pipeline = mockAggregate.mock.calls[0][0];
    const serialized = JSON.stringify(pipeline);
    const facet = pipeline.find((stage) => stage.$facet).$facet;
    expect(pipeline[0].$match).toMatchObject({ taskType: 'PSD_TEMPLATE' });
    expect(serialized).toContain('REFERENCE');
    expect(serialized).toContain('SUBMISSION');
    expect(serialized).toContain('APPROVED');
    expect(facet).toEqual(expect.objectContaining({
      items: expect.any(Array),
      byRole: [{ $group: { _id: '$fileLinks.role', count: { $sum: 1 } } }],
    }));
    expect(result).toMatchObject({ total: 23, byRole: { APPROVED: 23 } });
    expect(facet.items[0]).toEqual({ $match: { 'fileLinks.role': 'APPROVED' } });
    expect(serialized).toContain('$skip');
    expect(serialized).toContain('$limit');
  });

  test('PSD file export uses the same role and submitter filters without page limits', async () => {
    const submitter = new mongoose.Types.ObjectId();
    mockAggregate.mockResolvedValue([]);

    await repository.listTaskFileLinks({
      role: 'SUBMISSION', salesChannelCode: 'ETSY', submitterId: String(submitter), page: 4, limit: 10,
    }, { exportLimit: 5001 });

    const [pipeline] = mockAggregate.mock.lastCall;
    expect(pipeline[0].$match).toMatchObject({ 'listingSnapshot.salesChannelCode': 'ETSY' });
    expect(pipeline).toContainEqual({ $match: { 'fileLinks.submittedBy': submitter } });
    expect(pipeline).toContainEqual({ $match: { 'fileLinks.role': 'SUBMISSION' } });
    expect(pipeline.at(-1)).toEqual({ $limit: 5001 });
    expect(pipeline.some((stage) => stage.$skip || stage.$facet)).toBe(false);
  });

  test('listTaskFileLinks filters and stably sorts createdAt by the link relationship date', async () => {
    mockAggregate.mockResolvedValue([{ items: [], total: [{ count: 0 }] }]);

    await repository.listTaskFileLinks({
      dateFrom: '2026-07-01',
      dateTo: '2026-07-14',
      sortBy: 'createdAt',
      sortOrder: 'asc',
    });

    let pipeline = mockAggregate.mock.calls[0][0];
    let serialized = JSON.stringify(pipeline);
    let sort = pipeline.find((stage) => stage.$facet).$facet.items[0].$sort;
    const unwindIndex = pipeline.findIndex((stage) => stage.$unwind === '$fileLinks');
    const linkDateMatchIndex = pipeline.findIndex(
      (stage) => stage.$match?.['fileLinks.linkedAt'],
    );
    expect(pipeline[0].$match).not.toHaveProperty('createdAt');
    expect(linkDateMatchIndex).toBeGreaterThan(unwindIndex);
    expect(pipeline[linkDateMatchIndex].$match['fileLinks.linkedAt']).toEqual({
      $gte: new Date('2026-07-01'),
      $lte: new Date('2026-07-14T23:59:59.999Z'),
    });
    expect(serialized).toContain('linkIdentity');
    expect(serialized).toContain('$fileLinks.assetId');
    expect(serialized).toContain('$fileLinks.role');
    expect(serialized).toContain('$fileLinks.submissionId');
    expect(sort).toEqual({ 'fileLinks.linkedAt': 1, _id: 1, linkIdentity: 1 });

    mockAggregate.mockClear();
    mockAggregate.mockResolvedValue([{ items: [], total: [{ count: 0 }] }]);
    await repository.listTaskFileLinks({ sortBy: 'submittedAt', sortOrder: 'asc' });

    pipeline = mockAggregate.mock.calls[0][0];
    sort = pipeline.find((stage) => stage.$facet).$facet.items[0].$sort;
    expect(sort).toEqual({ 'fileLinks.linkedAt': 1, _id: 1, linkIdentity: 1 });
  });

  test('listTaskFileLinks searches by normalized task reference without projecting it', async () => {
    const taskId = '660000000000000000510001';
    mockAggregate.mockResolvedValue([{ items: [], total: [{ count: 0 }] }]);

    await repository.listTaskFileLinks({ search: `  ${taskId}  ` });

    const pipeline = mockAggregate.mock.calls[0][0];
    const searchMatch = pipeline.find((stage) => stage.$match?.$or).$match;
    expect(searchMatch.$or).toEqual(expect.arrayContaining([
      { _id: new mongoose.Types.ObjectId(taskId) },
    ]));
    expect(pipeline.some((stage) => stage.$set?.taskReference)).toBe(false);
  });
});

test('urgent design queue uses explicit priority rank then age before pagination', async () => {
  mockAggregate.mockResolvedValue([]);
  mockCountDocuments.mockResolvedValue(0);
  await repository.list({ sortBy: 'urgency', page: 2, limit: 10 });
  const pipeline = mockAggregate.mock.calls.at(-1)[0];
  expect(pipeline.find(s => s.$set).$set.queuePriority.$indexOfArray[0]).toEqual(['URGENT', 'HIGH', 'NORMAL', 'LOW']);
  expect(pipeline.find(s => s.$sort).$sort).toEqual({ queueClosed: 1, queuePriority: 1, createdAt: 1, _id: 1 });
  expect(pipeline.findIndex(s => s.$sort)).toBeLessThan(pipeline.findIndex(s => s.$skip));
});

test('unassigned filter cannot override an own-designer access restriction', () => {
  expect(repository.buildFilter({ assignedDesignerId: 'own', unassigned: true })).toEqual({ _id: null });
  expect(repository.buildFilter({ assignedDesignerIds: ['team'], unassigned: true })).toEqual({ _id: null });
  expect(repository.buildFilter({ assignedDesignerIds: ['team'], includeUnassignedDesigner: true, unassigned: true })).toEqual({ assignedDesignerId: null, ideaScope: { $ne: 'TEAM' } });
});
