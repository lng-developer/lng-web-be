const mockSession = {
  withTransaction: jest.fn(async (work) => work()),
  endSession: jest.fn(),
};
jest.mock('mongoose', () => ({
  ...jest.requireActual('mongoose'),
  startSession: jest.fn(async () => mockSession),
}));

jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  findById: jest.fn(),
  updateBuyer: jest.fn(),
  updateShippingService: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  findById: jest.fn(),
  updateCsNote: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
  personalSellerAccountId: jest.fn(),
}));
jest.mock('../../../src/modules/hr/public', () => ({ getEmployeeProfileByAccountId: jest.fn() }));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

jest.mock('../../../src/modules/production/public', () => ({
  syncCsNoteFromOrderItem: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  updateOrderWorkbenchOrder: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

const authPublic = require('../../../src/modules/auth/public');
const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const productionPublic = require('../../../src/modules/production/public');
const projectionService = require('../../../src/modules/order/services/orderWorkbenchProjection.service');
const service = require('../../../src/modules/order/services/orderOperations.service');
const auditPublic = require('../../../src/modules/audit/public');

describe('orderOperations.service', () => {
  const orderId = '660000000000000000000301';
  const shopId = '660000000000000000000201';
  const orderItemId = '660000000000000000000401';
  const updatedAt = new Date('2026-07-29T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    authPublic.personalSellerAccountId.mockReturnValue(null);
    authPublic.canAccessScope.mockReturnValue(true);
    orderRepository.findById.mockResolvedValue({
      _id: orderId,
      shopId,
      status: 'IMPORTED',
      caseStatus: 'NONE',
      buyer: { name: 'Old Buyer', emailMasked: 'old@example.test' },
      shippingService: { level: 'Standard', name: 'Std US' },
      updatedAt,
    });
    orderRepository.updateBuyer.mockResolvedValue({ _id: orderId, shopId, buyer: { name: 'New Buyer' } });
    orderRepository.updateShippingService.mockResolvedValue({ _id: orderId, shopId, shippingService: { level: 'Express' } });
    orderItemRepository.findById.mockResolvedValue({ _id: orderItemId, orderId, shopId });
    orderItemRepository.updateCsNote.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      csNote: 'Ask customer to confirm the photo',
    });
    productionPublic.syncCsNoteFromOrderItem.mockResolvedValue(null);
  });

  test('updates buyer when caller has scoped write access', async () => {
    const result = await service.updateBuyer(orderId, { name: 'New Buyer' }, { permissions: [], scopes: [] });

    expect(authPublic.canAccessScope).toHaveBeenCalledWith(expect.any(Object), 'ORDERS:WRITE', {
      scopeType: 'shop',
      scopeId: shopId,
    });
    expect(orderRepository.updateBuyer).toHaveBeenCalledWith(orderId, {
      name: 'New Buyer',
      emailMasked: 'old@example.test',
    }, { session: mockSession, expectedUpdatedAt: updatedAt });
    expect(result.buyer.name).toBe('New Buyer');
    expect(projectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(orderId, {
      'order.buyer': { name: 'New Buyer' },
    }, { source: 'ORDER_CUSTOMER', session: mockSession });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ORDER_CUSTOMER_UPDATED', changes: { fields: ['name'] },
    }), { session: mockSession });
  });

  test('updates shipping service', async () => {
    await service.updateShippingService(orderId, { level: 'Express' }, { permissions: ['ORDERS:WRITE'] });

    expect(orderRepository.updateShippingService).toHaveBeenCalledWith(
      orderId, { level: 'Express', name: 'Std US' }, { session: mockSession, expectedUpdatedAt: updatedAt },
    );
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ORDER_SHIPPING_SERVICE_UPDATED', changes: { fields: ['level'] },
    }), { session: mockSession });
    expect(projectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(orderId, {
      'order.shippingService': { level: 'Express' },
    }, { source: 'ORDER_SHIPPING_SERVICE', session: mockSession });
  });

  test('does not expose a direct case status writer', () => {
    expect(service.updateCaseStatus).toBeUndefined();
  });

  test('rejects out-of-scope update', async () => {
    authPublic.canAccessScope.mockReturnValue(false);

    await expect(service.updateBuyer(orderId, { name: 'New Buyer' }, { permissions: [], scopes: [] }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(orderRepository.updateBuyer).not.toHaveBeenCalled();
  });

  test.each([
    ['buyer', () => service.updateBuyer(orderId, { name: 'New Buyer' }, { permissions: ['ORDERS:WRITE'] })],
    ['shipping service', () => service.updateShippingService(orderId, { level: 'Express' }, { permissions: ['ORDERS:WRITE'] })],
  ])('does not audit a %s update that loses a concurrent order update', async (_field, execute) => {
    orderRepository.updateBuyer.mockResolvedValueOnce(null);
    orderRepository.updateShippingService.mockResolvedValueOnce(null);

    await expect(execute()).rejects.toMatchObject({ statusCode: 409 });
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(projectionService.updateOrderWorkbenchOrder).not.toHaveBeenCalled();
  });

  test.each([
    ['A1-RED', 'A1', true, true],
    ['A10-RED', 'A1', true, false],
    ['B2-RED', 'A1', true, false],
    ['A1-RED', null, true, false],
    ['A1-RED', 'A1', false, false],
  ])('seller note checks only the target SKU %s for employee %s with shop write %s', async (sku, employeeCode, allowed, permitted) => {
    authPublic.personalSellerAccountId.mockReturnValue('seller');
    authPublic.canAccessScope.mockReturnValue(allowed);
    require('../../../src/modules/hr/public').getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode });
    orderItemRepository.findById.mockResolvedValueOnce({ _id: orderItemId, orderId, shopId, sku });
    const save = service.updateOrderItemCsNote(orderItemId, 'Seller instructions', { actionRbac: true });
    if (permitted) {
      await expect(save).resolves.toBeDefined();
      expect(orderItemRepository.updateCsNote).toHaveBeenCalledTimes(1);
    } else {
      await expect(save).rejects.toMatchObject({ statusCode: 403 });
      expect(orderItemRepository.updateCsNote).not.toHaveBeenCalled();
      expect(productionPublic.syncCsNoteFromOrderItem).not.toHaveBeenCalled();
    }
  });

  test('updates Seller note on an order item within the caller shop scope', async () => {
    const result = await service.updateOrderItemCsNote(
      orderItemId,
      'Ask customer to confirm the photo',
      { permissions: [], scopes: [] },
    );

    expect(authPublic.canAccessScope).toHaveBeenCalledWith(expect.any(Object), 'ORDERS:WRITE', {
      scopeType: 'shop',
      scopeId: shopId,
    });
    expect(orderItemRepository.updateCsNote).toHaveBeenCalledWith(
      orderItemId,
      'Ask customer to confirm the photo',
      { session: mockSession },
    );
    expect(result.csNote).toBe('Ask customer to confirm the photo');
    expect(productionPublic.syncCsNoteFromOrderItem).toHaveBeenCalledWith(
      orderItemId,
      'Ask customer to confirm the photo',
      expect.any(Object),
      { session: mockSession },
    );
    expect(projectionService.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      orderId,
      orderItemId,
      { 'item.csNote': 'Ask customer to confirm the photo' },
      { source: 'ORDER_ITEM_CS_NOTE', session: mockSession },
    );
  });

  test('clears a Seller note in the projection when the canonical note is cleared', async () => {
    orderItemRepository.findById.mockResolvedValueOnce({
      _id: orderItemId, orderId, shopId, csNote: 'Old note',
    });
    orderItemRepository.updateCsNote.mockResolvedValueOnce({
      _id: orderItemId, orderId, shopId, csNote: null,
    });

    await service.updateOrderItemCsNote(orderItemId, null, { permissions: ['ORDERS:WRITE'] });

    expect(projectionService.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      orderId, orderItemId, { 'item.csNote': null }, { source: 'ORDER_ITEM_CS_NOTE', session: mockSession },
    );
  });
});
