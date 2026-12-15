jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  findById: jest.fn(),
}));
jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  findById: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderAccess.service', () => ({
  assertCanWriteOrder: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderItemStatusTransition.service', () => ({
  transitionItemStatus: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderOperationAudit.service', () => ({
  withOrderOperation: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  rebuildOrderWorkbenchProjection: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderCostCenterStatus.service', () => ({
  refreshFulfillmentStatusesForOrder: jest.fn(),
}));
jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  getByOrderItemId: jest.fn(),
  cancel: jest.fn(),
  cancelAfterExternalCancellation: jest.fn(),
}));
jest.mock('../../../src/modules/production/public', () => ({
  cancelTaskAfterExternalVendorCancellation: jest.fn(),
}));
jest.mock('../../../src/modules/mapping/public', () => ({
  resetFulfillmentPlanForVendorRematch: jest.fn(),
}));
jest.mock('../../../src/modules/shipment/public', () => ({
  getShipmentByOrderItem: jest.fn(),
  cancelUntrackedForVendorRematch: jest.fn(),
}));

const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const orderAccess = require('../../../src/modules/order/services/orderAccess.service');
const status = require('../../../src/modules/order/services/orderItemStatusTransition.service');
const workbench = require('../../../src/modules/order/services/orderWorkbenchProjection.service');
const { withOrderOperation } = require('../../../src/modules/order/services/orderOperationAudit.service');
const orderCostCenterStatus = require('../../../src/modules/order/services/orderCostCenterStatus.service');
const vendorSubmission = require('../../../src/modules/vendorSubmission/public');
const production = require('../../../src/modules/production/public');
const mapping = require('../../../src/modules/mapping/public');
const shipment = require('../../../src/modules/shipment/public');
const service = require('../../../src/modules/order/services/vendorRematchRecovery.service');

describe('vendorRematchRecovery.service', () => {
  const orderItemId = '660000000000000000000401';
  const orderId = '660000000000000000000301';
  const authContext = { permissions: ['ORDERS:WRITE'], accountId: '660000000000000000000901' };
  const payload = { externalCancellationConfirmed: true, reason: 'Vendor cancelled because item is unavailable' };

  const session = {};

  beforeEach(() => {
    jest.clearAllMocks();
    withOrderOperation.mockImplementation(work => work(session));
    shipment.cancelUntrackedForVendorRematch.mockResolvedValue(null);
    orderItemRepository.findById.mockResolvedValue({ _id: orderItemId, orderId });
    orderRepository.findById.mockResolvedValue({ _id: orderId, shopId: '660000000000000000000201' });
    status.transitionItemStatus.mockResolvedValue({ _id: orderItemId, orderId, status: 'MAPPING_PENDING' });
    shipment.getShipmentByOrderItem.mockResolvedValue({
      id: '660000000000000000000601', status: 'CANCELLED', trackingNumber: null, marketplaceConfirmationStatus: 'PENDING',
    });
  });

  test('resets an externally cancelled submission without cancelling it again', async () => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'CANCELLED' });

    const result = await service.recoverForVendorRematch(orderItemId, payload, authContext);

    expect(result.status).toBe('MAPPING_PENDING');
    expect(vendorSubmission.cancelAfterExternalCancellation).not.toHaveBeenCalled();
    expect(shipment.cancelUntrackedForVendorRematch).toHaveBeenCalledWith('660000000000000000000501', payload.reason, authContext, session);
    expect(production.cancelTaskAfterExternalVendorCancellation).toHaveBeenCalledWith(
      orderItemId,
      { reason: payload.reason, requireRework: false },
      authContext,
    );
    expect(mapping.resetFulfillmentPlanForVendorRematch).toHaveBeenCalledWith(orderItemId, authContext);
    expect(orderCostCenterStatus.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    expect(workbench.rebuildOrderWorkbenchProjection).toHaveBeenCalledWith(orderId, authContext, { source: 'VENDOR_REMATCH_RECOVERY' });
  });

  test('cancels the submitted vendor and its own shipment in the same transaction before rematching', async () => {
    const submissionId = '660000000000000000000501';
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: submissionId, status: 'SUBMITTED' });

    await service.recoverForVendorRematch(orderItemId, payload, authContext);

    expect(vendorSubmission.getByOrderItemId).toHaveBeenCalledWith(orderItemId, { preferActive: true });
    expect(vendorSubmission.cancelAfterExternalCancellation).toHaveBeenCalledWith(
      submissionId, { cancelReason: payload.reason }, authContext, session,
    );
    expect(shipment.cancelUntrackedForVendorRematch).toHaveBeenCalledWith(submissionId, payload.reason, authContext, session);
    expect(shipment.getShipmentByOrderItem).not.toHaveBeenCalled();
    expect(mapping.resetFulfillmentPlanForVendorRematch).toHaveBeenCalledWith(orderItemId, authContext);
  });

  test('stops the rematch when a competing tracking write makes the submitted shipment ineligible', async () => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'SUBMITTED' });
    shipment.cancelUntrackedForVendorRematch.mockRejectedValueOnce(new Error('Cannot reset an order with tracking'));

    await expect(service.recoverForVendorRematch(orderItemId, payload, authContext))
      .rejects.toThrow('Cannot reset an order with tracking');

    expect(production.cancelTaskAfterExternalVendorCancellation).not.toHaveBeenCalled();
    expect(mapping.resetFulfillmentPlanForVendorRematch).not.toHaveBeenCalled();
  });

  test('resets a READY submission without requiring externalCancellationConfirmed', async () => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'READY' });

    const result = await service.recoverForVendorRematch(orderItemId, { reason: 'Change vendor before submit' }, authContext);

    expect(result.status).toBe('MAPPING_PENDING');
    expect(vendorSubmission.cancel).toHaveBeenCalledWith('660000000000000000000501', { cancelReason: 'Change vendor before submit', expectedStatus: 'READY' }, { ...authContext, source: 'VENDOR_REMATCH_RECOVERY' });
    expect(vendorSubmission.cancelAfterExternalCancellation).not.toHaveBeenCalled();
    expect(production.cancelTaskAfterExternalVendorCancellation).toHaveBeenCalledWith(
      orderItemId,
      { reason: 'Change vendor before submit', requireRework: false },
      authContext,
    );
    expect(mapping.resetFulfillmentPlanForVendorRematch).toHaveBeenCalledWith(orderItemId, authContext);
    expect(orderCostCenterStatus.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    expect(workbench.rebuildOrderWorkbenchProjection).toHaveBeenCalledWith(orderId, authContext, { source: 'VENDOR_REMATCH_RECOVERY' });
  });

  test('resets a rejected FAILED handoff without discarding scaled files', async () => {
    const submissionId = '660000000000000000000501';
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: submissionId, status: 'FAILED' });
    const result = await service.recoverForVendorRematch(orderItemId, { reason: 'SKU out of stock' }, authContext);

    expect(result.status).toBe('MAPPING_PENDING');
    expect(vendorSubmission.cancel).toHaveBeenCalledWith(
      submissionId, { cancelReason: 'SKU out of stock', expectedStatus: 'FAILED' }, { ...authContext, source: 'VENDOR_REMATCH_RECOVERY' },
    );
    expect(production.cancelTaskAfterExternalVendorCancellation).toHaveBeenCalledWith(
      orderItemId, { reason: 'SKU out of stock', requireRework: false }, authContext,
    );
  });

  test.each([
    { vendorExternalOrderId: 'EXTERNAL-501' },
    { submittedAt: '2026-12-07T07:00:00.000Z' },
    { statusHistory: [{ status: 'SUBMITTED' }] },
    { statusHistory: [{ status: 'NEEDS_REVIEW' }] },
  ])('blocks a FAILED rematch when there is evidence the vendor may have received the order', async (evidence) => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'FAILED', ...evidence });
    await expect(service.recoverForVendorRematch(orderItemId, {}, authContext))
      .rejects.toThrow('Failed vendor submission must be reconciled before rematch');
    expect(vendorSubmission.cancel).not.toHaveBeenCalled();
  });

  test('passes requireRework flag to production task cancellation', async () => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'READY' });

    await service.recoverForVendorRematch(
      orderItemId,
      { reason: 'Designer needs to redo file', requireRework: true },
      authContext,
    );

    expect(production.cancelTaskAfterExternalVendorCancellation).toHaveBeenCalledWith(
      orderItemId,
      { reason: 'Designer needs to redo file', requireRework: true },
      authContext,
    );
  });

  test('requires externalCancellationConfirmed when submission is SUBMITTED', async () => {
    vendorSubmission.getByOrderItemId.mockResolvedValue({ id: '660000000000000000000501', status: 'SUBMITTED' });

    await expect(service.recoverForVendorRematch(orderItemId, { reason: 'No confirm' }, authContext))
      .rejects.toThrow('External vendor cancellation must be confirmed');
  });
});
