jest.mock('../../../src/modules/production/public', () => ({
  createOrRecheckTaskForOrderItem: jest.fn(),
  getTasksByOrderId: jest.fn(),
}));
jest.mock('../../../src/shared/utils/logger', () => ({
  warn: jest.fn(),
}));
jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  listAllByOrder: jest.fn(),
}));

const productionPublic = require('../../../src/modules/production/public');
const logger = require('../../../src/shared/utils/logger');
const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const service = require('../../../src/modules/order/services/orderProductionRecheck.service');

describe('orderProductionRecheck.service', () => {
  const orderId = '660000000000000000000301';
  const firstItemId = '660000000000000000000401';
  const secondItemId = '660000000000000000000402';

  beforeEach(() => {
    jest.clearAllMocks();
    orderItemRepository.listAllByOrder.mockResolvedValue([
      { _id: firstItemId },
      { _id: secondItemId },
    ]);
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({ id: 'task-1' });
  });

  test('rechecks production for every order item with unblock source', async () => {
    const result = await service.recheckProductionForOrder(orderId, { accountId: 'actor-1' }, 'ORDER_CASE_RESOLVED');

    expect(result).toEqual({ checked: 2, rechecked: 2, failed: 0, failures: [] });
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(firstItemId, expect.objectContaining({
      accountId: 'actor-1',
      system: true,
      source: 'ORDER_CASE_RESOLVED',
    }));
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(secondItemId, expect.objectContaining({
      source: 'ORDER_CASE_RESOLVED',
    }));
  });

  test('only rechecks existing non-cancelled tasks when an order case opens', async () => {
    productionPublic.getTasksByOrderId.mockResolvedValue([
      { orderItemId: firstItemId, status: 'NEED_SCALE' },
      { orderItemId: secondItemId, status: 'CANCELLED' },
    ]);
    const result = await service.recheckProductionForOrder(orderId, {}, 'ORDER_CASE_OPENED', { existingOnly: true });

    expect(result).toEqual({ checked: 1, rechecked: 1, failed: 0, failures: [] });
    expect(orderItemRepository.listAllByOrder).not.toHaveBeenCalled();
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledTimes(1);
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(firstItemId, {
      system: true, source: 'ORDER_CASE_OPENED',
    }, { existingOnly: true, includeDisplayDetails: false });
  });

  test('keeps unblock action successful when one production recheck fails', async () => {
    productionPublic.createOrRecheckTaskForOrderItem
      .mockResolvedValueOnce({ id: 'task-1' })
      .mockRejectedValueOnce(new Error('Plan is not ready'));

    const result = await service.recheckProductionForOrder(orderId, {}, 'ADDRESS_OVERRIDDEN');

    expect(result).toEqual({
      checked: 2,
      rechecked: 1,
      failed: 1,
      failures: [{
        orderItemId: secondItemId,
        code: 'PRODUCTION_RECHECK_FAILED',
        message: 'Plan is not ready',
      }],
    });
    expect(logger.warn).toHaveBeenCalledWith('Production recheck after order unblock skipped', expect.objectContaining({
      orderId,
      orderItemId: secondItemId,
      source: 'ADDRESS_OVERRIDDEN',
    }));
  });
});
