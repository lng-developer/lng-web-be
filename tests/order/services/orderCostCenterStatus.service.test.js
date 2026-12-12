jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  updateCostCenterStatus: jest.fn(),
  updatePsdStatus: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  listOrderIdsByListingId: jest.fn(),
  listByOrder: jest.fn(),
  listAllByOrder: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/public', () => ({
  listFulfillmentPlansForOrderItems: jest.fn(),
}));

jest.mock('../../../src/modules/catalog/public', () => ({
  getListingSummariesByIds: jest.fn(),
  getListingVariantById: jest.fn(),
}));

jest.mock('../../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  updateOrderWorkbenchOrder: jest.fn(),
}));

const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const mappingPublic = require('../../../src/modules/mapping/public');
const catalogPublic = require('../../../src/modules/catalog/public');
const orderWorkbenchProjectionService = require('../../../src/modules/order/services/orderWorkbenchProjection.service');
const service = require('../../../src/modules/order/services/orderCostCenterStatus.service');

describe('orderCostCenterStatus.service', () => {
  const orderId = '660000000000000000000301';
  const itemA = '660000000000000000000401';
  const itemB = '660000000000000000000402';

  beforeEach(() => {
    jest.clearAllMocks();
    orderRepository.updateCostCenterStatus.mockResolvedValue({ _id: orderId });
    orderRepository.updatePsdStatus.mockResolvedValue({ _id: orderId });
  });

  test('same ten-item fixture uses one shared context and projection refresh after coalescing', async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ _id: `item-${i}`, listingId: 'listing' }));
    orderItemRepository.listAllByOrder.mockResolvedValue(items);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValue(items.map((item) => ({
      orderItemId: item._id, vendorCostCenter: { id: 'cc' }, listingId: 'listing',
    })));
    catalogPublic.getListingSummariesByIds.mockResolvedValue([{ id: 'listing', defaultPsdTemplateAssetId: 'psd' }]);
    for (const _item of items) {
      await service.updateCostCenterStatusForOrder(orderId);
      await service.updatePsdStatusForOrder(orderId);
    }
    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledTimes(20);
    expect(mappingPublic.listFulfillmentPlansForOrderItems).toHaveBeenCalledTimes(20);
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledTimes(20);
    jest.clearAllMocks();
    await service.refreshFulfillmentStatusesForOrder(orderId);
    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledTimes(1);
    expect(mappingPublic.listFulfillmentPlansForOrderItems).toHaveBeenCalledTimes(1);
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledTimes(1);
    expect(orderRepository.updateCostCenterStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
  });

  test('marks order PRESENT when every item has a vendor cost center plan', async () => {
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA }, { _id: itemB }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([
      { orderItemId: itemA, vendorCostCenter: { id: 'cc1' } },
      { orderItemId: itemB, vendorCostCenter: { id: 'cc2' } },
    ]);

    await service.updateCostCenterStatusForOrder(orderId);

    expect(orderRepository.updateCostCenterStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
  });

  test('marks order MISSING when any item has no vendor cost center plan', async () => {
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA }, { _id: itemB }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([
      { orderItemId: itemA, vendorCostCenter: { id: 'cc1' } },
    ]);

    await service.updateCostCenterStatusForOrder(orderId);

    expect(orderRepository.updateCostCenterStatus).toHaveBeenCalledWith(orderId, 'MISSING');
  });

  test('does not use legacy Listing PSD status', async () => {
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA, listingId: '660000000000000000000801' }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([]);
    catalogPublic.getListingSummariesByIds.mockResolvedValueOnce([{
      id: '660000000000000000000801',
      psdStatus: 'PRESENT',
    }]);

    await service.updatePsdStatusForOrder(orderId);

    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'MISSING');
  });

  test('uses the fulfillment plan listing variant as the PSD source of truth', async () => {
    const listingVariantId = '660000000000000000000901';
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([{
      orderItemId: itemA,
      listingVariantId,
    }]);
    catalogPublic.getListingVariantById.mockResolvedValueOnce({
      id: listingVariantId,
      psdReadiness: { status: 'PRESENT' },
    });

    await service.updatePsdStatusForOrder(orderId);

    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(orderId, {
      psdStatus: 'PRESENT', 'order.psdStatus': 'PRESENT', hasCurrentPsd: true,
    });
  });

  test('uses listing default PSD when no listing variant exists yet', async () => {
    const listingId = '660000000000000000000801';
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA, listingId }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([]);
    catalogPublic.getListingSummariesByIds.mockResolvedValueOnce([{
      id: listingId,
      defaultPsdTemplateAssetId: '660000000000000000000901',
    }]);

    await service.updatePsdStatusForOrder(orderId);

    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
  });

  test('marks order PSD MISSING when any item has no PSD listing', async () => {
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA, listingId: '660000000000000000000801' }, { _id: itemB }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([]);
    catalogPublic.getListingSummariesByIds.mockResolvedValueOnce([{
      id: '660000000000000000000801',
      psdStatus: 'PRESENT',
    }]);

    await service.updatePsdStatusForOrder(orderId);

    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'MISSING');
  });

  test('refreshes both statuses from one item and plan read', async () => {
    const listingVariantId = '660000000000000000000901';
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([{ _id: itemA }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce([{
      orderItemId: itemA,
      vendorCostCenter: { id: 'cc1' },
      listingVariantId,
    }]);
    catalogPublic.getListingVariantById.mockResolvedValueOnce({
      id: listingVariantId,
      psdReadiness: { status: 'PRESENT' },
    });

    await service.refreshFulfillmentStatusesForOrder(orderId);

    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledTimes(1);
    expect(mappingPublic.listFulfillmentPlansForOrderItems).toHaveBeenCalledTimes(1);
    expect(orderRepository.updateCostCenterStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(orderId, expect.objectContaining({
      costCenterStatus: 'PRESENT', psdStatus: 'PRESENT', hasCurrentPsd: true,
    }));
  });

  test('refreshes PSD status for every order that uses an updated listing', async () => {
    const listingVariantId = '660000000000000000000901';
    orderItemRepository.listOrderIdsByListingId.mockResolvedValueOnce([orderId, 'order-2']);
    orderItemRepository.listAllByOrder
      .mockResolvedValueOnce([{ _id: itemA, listingId: '660000000000000000000801' }])
      .mockResolvedValueOnce([{ _id: itemB, listingId: '660000000000000000000801' }]);
    mappingPublic.listFulfillmentPlansForOrderItems.mockImplementation(async (itemIds) => itemIds.map((orderItemId) => ({
      orderItemId,
      listingVariantId,
    })));
    catalogPublic.getListingVariantById.mockResolvedValue({
      id: listingVariantId,
      psdReadiness: { status: 'PRESENT' },
    });

    await service.updatePsdStatusesForListing('660000000000000000000801');

    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith(orderId, 'PRESENT');
    expect(orderRepository.updatePsdStatus).toHaveBeenCalledWith('order-2', 'PRESENT');
  });

  test('marks order MISSING when item 101 has no vendor cost center plan', async () => {
    const items = Array.from({ length: 101 }, (_, index) => ({ _id: `item-${index + 1}` }));
    orderItemRepository.listAllByOrder.mockResolvedValueOnce(items);
    mappingPublic.listFulfillmentPlansForOrderItems.mockResolvedValueOnce(items.slice(0, 100).map((item) => ({
      orderItemId: item._id,
      vendorCostCenter: { code: 'CC-1' },
    })));

    await service.updateCostCenterStatusForOrder(orderId);

    expect(mappingPublic.listFulfillmentPlansForOrderItems).toHaveBeenCalledWith(items.map((item) => item._id), { system: true });
    expect(orderRepository.updateCostCenterStatus).toHaveBeenCalledWith(orderId, 'MISSING');
  });
});
