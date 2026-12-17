jest.mock('../../../src/modules/catalog/models/listing.model', () => ({
  findOneAndUpdate: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
  aggregate: jest.fn(),
}));

const { Types } = require('mongoose');
const Listing = require('../../../src/modules/catalog/models/listing.model');
const repository = require('../../../src/modules/catalog/repositories/listing.repository');

function chain() {
  return {
    populate: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  };
}

describe('listing.repository', () => {
  test('general search matches Etsy listing IDs while preserving shop and channel scope', async () => {
    Listing.find.mockReturnValue(chain());
    Listing.countDocuments.mockResolvedValue(0);

    await repository.list({ shopId: 'shop-1', salesChannelCode: 'ETSY', search: ' 456156 ', page: 1, limit: 10 });

    const filter = Listing.find.mock.calls[0][0];
    expect(filter).toMatchObject({ shopId: 'shop-1', salesChannelCode: 'ETSY' });
    const idSearch = filter.$or.find((condition) => condition.etsyListingId)?.etsyListingId;
    expect(idSearch).toBeInstanceOf(RegExp);
    expect(idSearch.test('4561569753')).toBe(true);
    expect(idSearch.test('14561569753')).toBe(false);
    expect(Listing.countDocuments).toHaveBeenCalledWith(filter);
  });

  test('image enrichment atomically matches the shop and Etsy ID and never replaces an existing image', async () => {
    Listing.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    await repository.fillEtsyListingImage({ shopId: 'shop', marketplaceCode: 'ETSY_US', etsyListingId: '123', productImageUrl: 'https://i.etsystatic.com/a.jpg' });
    expect(Listing.findOneAndUpdate).toHaveBeenCalledWith({ shopId: 'shop', salesChannelCode: 'ETSY', marketplaceCode: 'ETSY_US', etsyListingId: '123', productImageUrl: { $in: [null, ''] } }, { $set: { productImageUrl: 'https://i.etsystatic.com/a.jpg' } }, expect.objectContaining({ runValidators: true }));
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('table view preserves order and projection on large page batches and concurrent-update fallback', async () => {
    const query = chain();
    const updatedAt = new Date();
    const keys = [{ _id: 'a', updatedAt, bytes: 50 }, { _id: 'b', updatedAt, bytes: 100 }];
    query.lean
      .mockResolvedValueOnce(keys)
      .mockResolvedValueOnce([{ _id: 'b', updatedAt: new Date(updatedAt.getTime() + 1000) }])
      .mockResolvedValueOnce([{ _id: 'a', updatedAt }])
      .mockResolvedValueOnce([{ _id: 'a', updatedAt }, { _id: 'b', updatedAt }]);
    Listing.find.mockReturnValue(query);
    Listing.countDocuments.mockResolvedValue(120);
    const result = await repository.list({ shopId: 'shop', page: 2, limit: 100, view: 'table' });
    expect(Listing.find).toHaveBeenCalledTimes(4);
    const filter = { shopId: 'shop' };
    expect(Listing.find.mock.calls[0]).toEqual([filter, { _id: 1, updatedAt: 1, bytes: { $bsonSize: '$$ROOT' } }]);
    const [, projection] = Listing.find.mock.calls[3];
    expect(Listing.find.mock.calls.slice(1)).toEqual([
      [{ $and: [filter, { _id: { $in: ['b'] } }] }, projection],
      [{ $and: [filter, { _id: { $in: ['a'] } }] }, projection],
      [filter, projection],
    ]);
    expect(result.items.map(item => item._id)).toEqual(['a', 'b']);
    expect(projection.split(' ')).toEqual(expect.arrayContaining(['shopId', 'sku', 'title', 'productImageUrl', 'previewImageUrl', 'updatedAt']));
    expect(projection).not.toMatch(/imageSync|rejectionReason|createdAt/);
    expect(query.skip).toHaveBeenCalledWith(100);
    expect(result.total).toBe(120);
  });

  test('list builds supported filters', async () => {
    const query = chain();
    Listing.find.mockReturnValue(query);
    Listing.countDocuments.mockResolvedValue(0);

    await repository.list({
      shopId: '660000000000000000000201',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      asin: 'B0TESTASIN',
      etsyListingId: '1234567890',
      sku: 'SKU',
      status: 'ACTIVE',
      qcStatus: 'APPROVED',
      psdState: 'missing',
      search: 'B0TEST',
      page: 1,
      limit: 20,
    });

    expect(Listing.find).toHaveBeenCalledWith(expect.objectContaining({
      shopId: '660000000000000000000201',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      status: 'ACTIVE',
      qcStatus: 'APPROVED',
      defaultPsdTemplateAssetId: null,
    }), expect.stringContaining('seller qcStatus createdAt'));
    expect(Listing.find.mock.calls[0][0].asin).toEqual(expect.any(RegExp));
    expect(Listing.find.mock.calls[0][0].etsyListingId).toEqual(expect.any(RegExp));
    expect(Listing.find.mock.calls[0][0].sku).toEqual(expect.any(RegExp));
    expect(Listing.find.mock.calls[0][0].$or).toEqual(expect.arrayContaining([
      expect.objectContaining({ asin: expect.any(RegExp) }),
      expect.objectContaining({ sku: expect.any(RegExp) }),
      expect.objectContaining({ title: expect.any(RegExp) }),
    ]));
  });

  test('summarize returns cross-platform listing counts', async () => {
    Listing.aggregate.mockResolvedValue([{
      totals: [{
        totalListingCount: 10,
        amazonListingCount: 6,
        etsyListingCount: 4,
        draftCount: 5,
        approvedCount: 4,
        rejectedCount: 1,
        noPsdCount: 2,
      }],
      channelCounts: [
        { code: 'AMAZON', count: 6 },
        { code: 'ETSY', count: 4 },
      ],
    }]);

    const result = await repository.summarize({
      shopId: '660000000000000000000201',
      productTypeGroupId: '660000000000000000000301',
    });

    expect(result).toEqual({
      totalListingCount: 10,
      amazonListingCount: 6,
      etsyListingCount: 4,
      draftCount: 5,
      approvedCount: 4,
      rejectedCount: 1,
      noPsdCount: 2,
      channelCounts: [
        { code: 'AMAZON', count: 6 },
        { code: 'ETSY', count: 4 },
      ],
    });
    expect(Listing.countDocuments).not.toHaveBeenCalled();
    expect(Listing.aggregate).toHaveBeenCalledTimes(1);
    expect(Listing.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      { $match: expect.objectContaining({ shopId: new Types.ObjectId('660000000000000000000201') }) },
    ]));
    const totals = Listing.aggregate.mock.calls[0][0][1].$facet.totals[0].$group;
    expect(totals.noPsdCount).toEqual({
      $sum: { $cond: [{ $eq: [{ $ifNull: ['$defaultPsdTemplateAssetId', null] }, null] }, 1, 0] },
    });
  });

  test('matches assigned shops and listing ids as ObjectIds in the summary', async () => {
    Listing.aggregate.mockResolvedValue([]);
    const shopId = new Types.ObjectId();
    const listingId = new Types.ObjectId();
    await repository.summarize({ shopIds: [String(shopId)], listingIds: [String(listingId)] });
    expect(Listing.aggregate.mock.calls[0][0][0]).toEqual({
      $match: { shopId: { $in: [shopId] }, _id: { $in: [listingId] } },
    });
  });

  test('summarize returns zero values when no listings match', async () => {
    Listing.aggregate.mockResolvedValue([{ totals: [], channelCounts: [] }]);

    await expect(repository.summarize({ shopId: '660000000000000000000201' })).resolves.toEqual({
      totalListingCount: 0,
      amazonListingCount: 0,
      etsyListingCount: 0,
      draftCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
      noPsdCount: 0,
      channelCounts: [],
    });
  });
});
