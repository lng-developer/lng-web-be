jest.mock('../../../src/modules/mapping/models/fulfillmentPlan.model', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn(),
}));

const FulfillmentPlan = require('../../../src/modules/mapping/models/fulfillmentPlan.model');
const repository = require('../../../src/modules/mapping/repositories/fulfillmentPlan.repository');

describe('fulfillmentPlan.repository read models', () => {
  beforeEach(() => jest.clearAllMocks());

  test('quantity plan reads and snapshot writes use the caller transaction without upsert', async () => {
    const session = {};
    const query = { session: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]) };
    FulfillmentPlan.find.mockReturnValue(query);
    FulfillmentPlan.findOne.mockReturnValue(query);
    FulfillmentPlan.findOneAndUpdate.mockReturnValue(query);
    await repository.findByOrderItem('item', { session });
    await repository.listByOrder('order', { session });
    await repository.updateSnapshot('item', { orderItem: { quantity: 2 } }, { session });
    expect(query.session).toHaveBeenNthCalledWith(1, session);
    expect(query.session).toHaveBeenNthCalledWith(2, session);
    expect(FulfillmentPlan.findOneAndUpdate).toHaveBeenCalledWith(
      { orderItemId: 'item' },
      { $set: { snapshot: { orderItem: { quantity: 2 } } }, $unset: { _packedBson: 1 } },
      { session, returnDocument: 'after', runValidators: true },
    );
  });

  test('batch plan reads include listing variant identity for PSD readiness', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    const select = jest.fn().mockReturnValue({ lean });
    FulfillmentPlan.find.mockReturnValueOnce({ select });

    await repository.listByOrderItemIds(['660000000000000000001001']);

    expect(select).toHaveBeenCalledWith(expect.stringContaining('listingVariantId'));
  });

  test('lists plan status for a catalog merge candidate', async () => {
    const lean = jest.fn().mockResolvedValue([{ _id: 'plan-1', status: 'READY' }]);
    const select = jest.fn().mockReturnValue({ lean });
    FulfillmentPlan.find.mockReturnValueOnce({ select });

    await expect(repository.listByListingId('660000000000000000001101')).resolves.toEqual([
      { _id: 'plan-1', status: 'READY' },
    ]);
    expect(select).toHaveBeenCalledWith('_id status');
  });

  test('relinks catalog merge plans in the supplied transaction', async () => {
    const session = {};
    FulfillmentPlan.updateMany.mockResolvedValueOnce({ modifiedCount: 2 });

    await expect(repository.relinkPlansForCatalogMerge({
      fromListingId: '660000000000000000001101',
      toListingId: '660000000000000000001102',
      listing: { id: '660000000000000000001102', sku: 'SKU-1', title: 'Canonical' },
    }, { session })).resolves.toEqual({ modifiedCount: 2 });
    expect(FulfillmentPlan.updateMany).toHaveBeenCalledWith(
      { listingId: expect.anything() },
      expect.objectContaining({ $set: expect.objectContaining({ listingId: expect.anything(), 'snapshot.listing.sku': 'SKU-1' }) }),
      { session },
    );
  });
});
