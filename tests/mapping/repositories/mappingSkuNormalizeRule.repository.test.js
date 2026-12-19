jest.mock('../../../src/modules/mapping/models/mappingSkuNormalizeRule.model', () => ({
  aggregate: jest.fn(),
  find: jest.fn(),
}));

const MappingSkuNormalizeRule = require('../../../src/modules/mapping/models/mappingSkuNormalizeRule.model');
const repository = require('../../../src/modules/mapping/repositories/mappingSkuNormalizeRule.repository');

describe('mappingSkuNormalizeRule.repository', () => {
  test('uses ObjectIds when aggregating rules for scoped shops', async () => {
    const { Types } = require('mongoose');
    const shopId = new Types.ObjectId();
    MappingSkuNormalizeRule.aggregate.mockResolvedValue([]);
    await repository.list({ shopIds: [String(shopId)] });
    expect(MappingSkuNormalizeRule.aggregate.mock.calls[0][0][0]).toEqual({
      $match: { $or: [{ shopId: null }, { shopId: { $in: [shopId] } }] },
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    MappingSkuNormalizeRule.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
  });

  test('loads config-scoped normalize rules before canonical config is known', async () => {
    await repository.listActiveForContext({
      shopId: '660000000000000000000201',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      configCode: 'Z',
    });

    const filter = MappingSkuNormalizeRule.find.mock.calls[0][0];
    expect(filter.$and).not.toContainEqual({ $or: [{ configCode: null }, { configCode: 'Z' }] });
  });
});
