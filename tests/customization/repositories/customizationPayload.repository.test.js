const CustomizationPayload = require('../../../src/modules/customization/models/customizationPayload.model');
const repository = require('../../../src/modules/customization/repositories/customizationPayload.repository');

jest.mock('../../../src/modules/customization/models/customizationPayload.model', () => ({
  create: jest.fn(),
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
}));

function mockFindChain(items = []) {
  const chain = {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(items),
  };

  CustomizationPayload.find.mockReturnValue(chain);

  return chain;
}

function mockFindOneChain(item = null) {
  const chain = {
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(item),
  };

  CustomizationPayload.findOne.mockReturnValue(chain);

  return chain;
}

describe('customizationPayload.repository', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => jest.restoreAllMocks());

  test('stores ZIP details compactly and returns the exact manifest for inspection and retry', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, CUSTOMIZATION_PACKED_WRITE: 'true' });
    const assets = [{
      assetType: 'SOURCE_ZIP',
      metadata: { zipInspectionStatus: 'INSPECTED', zipManifest: { entries: [{ filename: 'image.png', note: 'entry '.repeat(100) }] } },
    }];
    CustomizationPayload.findByIdAndUpdate.mockImplementation((_id, update) => ({
      lean: async () => ({ assets: update.$set.assets }),
    }));
    const updated = await repository.updateAssets('payload', assets);
    const stored = CustomizationPayload.findByIdAndUpdate.mock.calls[0][1].$set.assets;
    expect(stored[0].metadata).not.toHaveProperty('zipManifest');
    expect(stored[0].metadata.zipInspectionStatus).toBe('INSPECTED');
    expect(updated.assets).toEqual(assets);
    mockFindOneChain({ assets: stored });
    await expect(repository.findByOrderItem('item')).resolves.toEqual({ assets });
  });

  test('list filters by accessible shop ids', async () => {
    mockFindChain([]);
    CustomizationPayload.countDocuments.mockResolvedValue(0);

    await repository.list({
      shopIds: ['660000000000000000000201', '660000000000000000000202'],
    });

    expect(CustomizationPayload.find).toHaveBeenCalledWith({
      shopId: {
        $in: ['660000000000000000000201', '660000000000000000000202'],
      },
    });
    expect(CustomizationPayload.countDocuments).toHaveBeenCalledWith({
      shopId: {
        $in: ['660000000000000000000201', '660000000000000000000202'],
      },
    });
  });

  test('findByOrderItem returns the latest payload by createdAt and _id', async () => {
    const chain = mockFindOneChain({ _id: '660000000000000000000602' });

    const result = await repository.findByOrderItem('660000000000000000000401');

    expect(CustomizationPayload.findOne).toHaveBeenCalledWith({
      orderItemId: '660000000000000000000401',
    });
    expect(chain.sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    expect(result).toEqual({ _id: '660000000000000000000602' });
  });

  test('findLatestByOrderItems projects only the workbench customization fields', async () => {
    const chain = mockFindChain([]);

    await repository.findLatestByOrderItems(['660000000000000000000401']);

    expect(chain.select).toHaveBeenCalledWith([
      'orderItemId',
      'shopId',
      'status',
      'errorCode',
      'errorMessage',
      'parsedData.amazonCustomization.customerInputs',
      'assets',
      'createdAt',
    ].join(' '));
  });
});
