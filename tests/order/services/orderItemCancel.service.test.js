jest.mock('../../../src/modules/order/services/autoCase.service', () => ({
  getAutoCaseMode: jest.fn(() => 'off'),
  reconcileOrderCase: jest.fn(),
  reconcileOrderCases: jest.fn(),
  cancelOperationalCases: jest.fn(),
}));
const autoCase = require('../../../src/modules/order/services/autoCase.service');
jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  findById: jest.fn(),
  hasActiveByListingId: jest.fn(),
}));
jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../src/modules/order/services/orderItemStatusTransition.service', () => ({
  transitionItemStatus: jest.fn(),
}));

jest.mock('../../../src/modules/order/services/orderTimeline.service', () => ({
  appendTimeline: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  getByOrderItemId: jest.fn(),
  cancel: jest.fn(),
}));
jest.mock('../../../src/modules/shipment/public', () => ({
  getShipmentByOrderItem: jest.fn(), updateStatus: jest.fn(),
}));

jest.mock('../../../src/modules/finance/public', () => ({
  requestSnapshotRecalculation: jest.fn(),
  recalculateOrderItem: jest.fn(),
}));
jest.mock('../../../src/modules/production/public', () => ({
  cancelTaskByOrderItem: jest.fn(),
}));
jest.mock('../../../src/modules/design/public', () => ({
  cancelAutoRequestedPsdTasksForListing: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderNotification.service', () => ({
  notifyAssignedStaff: jest.fn(),
}));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const transitionService = require('../../../src/modules/order/services/orderItemStatusTransition.service');
const orderTimelineService = require('../../../src/modules/order/services/orderTimeline.service');
const vendorSubmissionPublic = require('../../../src/modules/vendorSubmission/public');
const orderNotificationService = require('../../../src/modules/order/services/orderNotification.service');
const auditPublic = require('../../../src/modules/audit/public');
const financePublic = require('../../../src/modules/finance/public');
const shipmentPublic = require('../../../src/modules/shipment/public');
const productionPublic = require('../../../src/modules/production/public');
const designPublic = require('../../../src/modules/design/public');
const service = require('../../../src/modules/order/services/orderItemCancel.service');

describe('orderItemCancel.service', () => {
  const orderItemId = '660000000000000000000401';
  const orderId = '660000000000000000000301';
  const shopId = '660000000000000000000201';

  beforeEach(() => {
    jest.clearAllMocks();
    mockSession.withTransaction.mockImplementation(async (work) => work());
    orderItemRepository.findById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      status: 'NEW',
    });
    transitionService.transitionItemStatus.mockResolvedValue({
      _id: orderItemId,
      status: 'CANCELLED',
    });
    orderRepository.findById.mockResolvedValue({
      _id: orderId,
      shopId,
      assignedStaffIds: ['660000000000000000000902'],
    });
    orderTimelineService.appendTimeline.mockResolvedValue({});
    vendorSubmissionPublic.getByOrderItemId.mockResolvedValue(null);
    orderItemRepository.hasActiveByListingId.mockResolvedValue(false);
    designPublic.cancelAutoRequestedPsdTasksForListing.mockResolvedValue([]);
    financePublic.requestSnapshotRecalculation.mockResolvedValue({ queued: true });
  });

  test('system import records IMPORT rather than user cancellation', async () => {
    await service.cancelOrderItem(orderItemId, { reason: 'Etsy confirmed full cancellation' }, {
      system: true, source: 'IMPORT', permissions: ['ORDERS:WRITE'],
    });
    expect(transitionService.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'CANCELLED', expect.objectContaining({ source: 'IMPORT' }));
    expect(autoCase.cancelOperationalCases).toHaveBeenCalledWith(orderId, { orderItemId, session: mockSession });
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({ source: 'IMPORT' }), expect.any(Object));
  });

  test('cancels through order-owned transition service and appends CS audit timeline', async () => {
    const result = await service.cancelOrderItem(
      orderItemId,
      { reason: 'Buyer requested cancellation' },
      { permissions: ['ORDERS:WRITE'], accountId: '660000000000000000000901' },
    );

    expect(result.status).toBe('CANCELLED');
    expect(transitionService.transitionItemStatus).toHaveBeenCalledWith(
      orderItemId,
      'CANCELLED',
      expect.objectContaining({
        source: 'USER',
        accountId: '660000000000000000000901',
        session: mockSession,
      }),
    );
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      orderItemId,
      shopId,
      eventType: 'ORDER_ITEM_CANCELLED',
      metadata: expect.objectContaining({
        reason: 'Buyer requested cancellation',
        previousStatus: 'NEW',
      }),
    }), { session: mockSession });
    const [event] = auditPublic.record.mock.calls.at(-1);
    expect(event).toMatchObject({ action: 'ORDER_ITEM_CANCELLED', entityId: orderItemId });
    expect(JSON.stringify(event)).not.toContain('Buyer requested cancellation');
    expect(auditPublic.record).toHaveBeenCalledWith(expect.any(Object), { session: mockSession });
    expect(productionPublic.cancelTaskByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      { reason: 'Buyer requested cancellation' },
      expect.objectContaining({ system: true, source: 'ORDER_CANCEL' }),
    );
    expect(orderNotificationService.notifyAssignedStaff).toHaveBeenCalledWith(expect.objectContaining({
      order: expect.objectContaining({ _id: orderId }),
      actorAccountId: '660000000000000000000901',
      type: 'ORDER_ITEM_CANCELLED',
      deduplicationScope: orderItemId,
    }));
  });

  test('requests Finance after the production task and shipment finish cancelling', async () => {
    shipmentPublic.getShipmentByOrderItem.mockResolvedValueOnce({ id: 'shipment', status: 'TRACKING_PENDING' });
    productionPublic.cancelTaskByOrderItem.mockImplementationOnce(async () => {
      expect(financePublic.requestSnapshotRecalculation).not.toHaveBeenCalled();
    });
    shipmentPublic.updateStatus.mockImplementationOnce(async () => {
      expect(financePublic.requestSnapshotRecalculation).not.toHaveBeenCalled();
    });

    await service.cancelOrderItem(orderItemId, {}, { permissions: ['ORDERS:WRITE'] });

    expect(financePublic.requestSnapshotRecalculation).toHaveBeenCalledWith({
      orderItemId, reason: 'ORDER_ITEM_CANCELLED',
    });
    expect(financePublic.recalculateOrderItem).not.toHaveBeenCalled();
  });

  test('recalculates Finance after cancellation if the request cannot be queued or persisted', async () => {
    financePublic.requestSnapshotRecalculation.mockResolvedValueOnce({ queued: false });
    await service.cancelOrderItem(orderItemId, {}, { permissions: ['ORDERS:WRITE'] });
    expect(financePublic.recalculateOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ system: true }));
  });

  test('same-status cancellation retries cleanup without duplicate item audit', async () => {
    orderItemRepository.findById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      status: 'CANCELLED',
    });

    const result = await service.cancelOrderItem(orderItemId, {}, { permissions: ['ORDERS:WRITE'] });

    expect(result.status).toBe('CANCELLED');
    expect(vendorSubmissionPublic.getByOrderItemId).toHaveBeenCalled();
    expect(transitionService.transitionItemStatus).not.toHaveBeenCalled();
    expect(financePublic.requestSnapshotRecalculation).toHaveBeenCalledWith({
      orderItemId, reason: 'ORDER_ITEM_CANCELLED',
    });
    expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('cancels shipment locally without asserting vendor cancellation', async () => {
    const shipmentPublic = require('../../../src/modules/shipment/public');
    shipmentPublic.getShipmentByOrderItem.mockResolvedValueOnce({ id: 'shipment', status: 'TRACKING_PENDING' });
    await service.cancelOrderItem(orderItemId, { reason: 'Manual cancellation' }, { permissions: ['ORDERS:WRITE'] });
    expect(shipmentPublic.updateStatus).toHaveBeenCalledWith('shipment', { status: 'CANCELLED', note: 'Manual cancellation' },
      expect.objectContaining({ system: true, localOrderCancellation: true }));
  });

  test.each(['SUBMITTED', 'SUBMITTING', 'NEEDS_REVIEW'])('cancels locally for %s vendor submission', async (status) => {
    const vendorSubmissionId = '660000000000000000000501';
    vendorSubmissionPublic.getByOrderItemId.mockResolvedValue({
      id: vendorSubmissionId,
      orderItemId,
      status,
    });

    await expect(service.cancelOrderItem(
      orderItemId,
      { reason: 'Buyer requested cancellation' },
      { permissions: ['ORDERS:WRITE'] },
    )).resolves.toMatchObject({ status: 'CANCELLED' });

    expect(vendorSubmissionPublic.cancel).toHaveBeenCalledWith(vendorSubmissionId, expect.any(Object),
      expect.objectContaining({ system: true, localOrderCancellation: true }));
  });

  test('cancels auto-requested PSD tasks when no active sibling order items remain on listing', async () => {
    const listingId = '660000000000000000000801';
    orderItemRepository.findById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      listingId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      status: 'NEW',
    });
    orderItemRepository.hasActiveByListingId.mockResolvedValue(false);

    await service.cancelOrderItem(orderItemId, { reason: 'Customer cancelled' }, { permissions: ['ORDERS:WRITE'] });

    expect(orderItemRepository.hasActiveByListingId).toHaveBeenCalledWith(listingId, { excludeOrderItemId: orderItemId });
    expect(designPublic.cancelAutoRequestedPsdTasksForListing).toHaveBeenCalledWith(
      listingId,
      { cancelReason: 'Customer cancelled' },
      expect.objectContaining({ system: true, source: 'ORDER_CANCEL' }),
    );
  });

  test('keeps PSD tasks when another active order item still uses the listing', async () => {
    const listingId = '660000000000000000000801';
    orderItemRepository.findById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      listingId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      status: 'NEW',
    });
    orderItemRepository.hasActiveByListingId.mockResolvedValue(true);

    await service.cancelOrderItem(orderItemId, { reason: 'Customer cancelled' }, { permissions: ['ORDERS:WRITE'] });

    expect(orderItemRepository.hasActiveByListingId).toHaveBeenCalledWith(listingId, { excludeOrderItemId: orderItemId });
    expect(designPublic.cancelAutoRequestedPsdTasksForListing).not.toHaveBeenCalled();
  });
});
const mockSession = {
  withTransaction: jest.fn(async (work) => work()),
  endSession: jest.fn(),
};
jest.mock('mongoose', () => ({
  ...jest.requireActual('mongoose'),
  startSession: jest.fn(async () => mockSession),
}));
