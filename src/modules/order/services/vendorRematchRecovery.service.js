const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const status = require('./orderItemStatusTransition.service');
const orderAccess = require('./orderAccess.service');
const workbench = require('./orderWorkbenchProjection.service');
const orderCostCenterStatus = require('./orderCostCenterStatus.service');
const { withOrderOperation, recordOrderOperation } = require('./orderOperationAudit.service');
const { orderItemStatuses } = require('../constants/orderStatuses');

const vendorSubmission = require('../../vendorSubmission/public');
const production = require('../../production/public');
const mapping = require('../../mapping/public');
const shipment = require('../../shipment/public');

function conflict(message, details) { return new AppError(message, httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR, details); }

async function recoverShipped(orderItemId, submission, payload, authContext) {
  const { shipped, reason, requireRework = false } = payload;
  if (!shipped?.notProducedConfirmed || !payload.externalCancellationConfirmed || !reason?.trim()
    || submission?.status !== 'SUBMITTED' || submission.orderItemId !== String(orderItemId)
    || submission.payloadSnapshot?.bundledSubmissionIds?.length > 1) {
    throw conflict('Confirm cancellation before production for a single submitted item');
  }
  const finance = require('../../finance/public');
  const updated = await withOrderOperation(async session => {
    const item = await orderItemRepository.findById(orderItemId, { session });
    const order = item && await orderRepository.findById(item.orderId, { session });
    if (item?.status !== orderItemStatuses.SHIPPED || !['SHIPPED', 'PARTIALLY_SHIPPED'].includes(order?.status)
      || order.deliveredAt || order.paymentStatus === 'REFUNDED'
      || [item.externalStatus, order.externalStatus].some(value => ['CANCELLED', 'CANCELED', 'CANCELLATION_PENDING', 'PARTIALLY_CANCELLED'].includes(value))) {
      throw conflict('Shipped order is no longer eligible for vendor rematch');
    }
    await orderAccess.assertCanWriteOrder(order, authContext);
    await shipment.cancelShippedForVendorRematch(submission.id, orderItemId, shipped, reason, authContext, session);
    await vendorSubmission.cancelAfterExternalCancellation(submission.id, { cancelReason: reason }, authContext, session);
    const retainedVendorCostAmount = await finance.releaseVendorCostForRematch(orderItemId, submission, shipped, authContext, session);
    await production.cancelTaskAfterExternalVendorCancellation(orderItemId, {
      reason, requireRework, session, expectedSubmissionId: submission.id,
    }, authContext);
    await mapping.resetFulfillmentPlanForVendorRematch(orderItemId, authContext, session);
    const result = await status.transitionItemStatus(orderItemId, orderItemStatuses.MAPPING_PENDING,
      { ...authContext, source: 'MAPPING', allowVendorRematchRecovery: true, session });
    await recordOrderOperation({
      action: 'SHIPPED_VENDOR_REMATCH', entityType: 'ORDER_ITEM', entityId: orderItemId,
      shopId: order.shopId, authContext, session,
      metadata: { reason, requireRework, vendorSubmissionId: submission.id, shipmentId: shipped.shipmentId,
        currency: shipped.currency, originalAmount: shipped.expectedAmount, vendorRefundAmount: shipped.refundAmount,
        retainedVendorCostAmount, externalCancellationConfirmed: true, notProducedConfirmed: true },
    });
    return result;
  });
  await orderCostCenterStatus.refreshFulfillmentStatusesForOrder(updated.orderId);
  return updated;
}

async function recoverForVendorRematch(orderItemId, payload = {}, authContext = {}) {
  const item = await orderItemRepository.findById(orderItemId);
  const order = item && await orderRepository.findById(item.orderId);
  if (!item || !order) throw new AppError('Order item not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  await orderAccess.assertCanWriteOrder(order, authContext);
  const submission = await vendorSubmission.getByOrderItemId(orderItemId, { preferActive: true });
  if (item.status === orderItemStatuses.SHIPPED || payload.shipped) {
    if (item.status !== orderItemStatuses.SHIPPED) throw conflict('Refresh the shipped item before rematching');
    return recoverShipped(orderItemId, submission, payload, authContext);
  }
  const isSubmitted = submission?.status === 'SUBMITTED';
  const isFailed = submission?.status === 'FAILED';

  if (isSubmitted && !payload.externalCancellationConfirmed) {
    throw new AppError('External vendor cancellation must be confirmed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  }
  if (isFailed && (submission.vendorExternalOrderId || submission.submittedAt
      || submission.statusHistory?.some(({ status: prior }) => ['SUBMITTED', 'NEEDS_REVIEW'].includes(prior)))) {
    throw conflict('Failed vendor submission must be reconciled before rematch', { status: submission.status });
  }
  if (submission && !['READY', 'PENDING', 'FAILED', 'SUBMITTED', 'CANCELLED'].includes(submission.status)) {
    throw conflict('Vendor submission status does not allow rematch', { status: submission.status });
  }
  const reason = payload.reason || 'Reset for vendor rematch';
  const requireRework = Boolean(payload.requireRework);
  if (isSubmitted || submission?.status === 'CANCELLED') {
    await withOrderOperation(async session => {
      if (isSubmitted) {
        await vendorSubmission.cancelAfterExternalCancellation(submission.id, { cancelReason: reason }, authContext, session);
      }
      await shipment.cancelUntrackedForVendorRematch(submission.id, reason, authContext, session);
    });
  } else {
    const currentShipment = await shipment.getShipmentByOrderItem(orderItemId);
    if (currentShipment && (currentShipment.trackingNumber || currentShipment.marketplaceConfirmationStatus !== 'PENDING')) {
      throw conflict('Cannot reset an order with tracking or marketplace confirmation');
    }
    if (submission) {
      await vendorSubmission.cancel(submission.id, {
        cancelReason: reason,
        ...(isFailed && { expectedStatus: 'FAILED' }),
      }, authContext);
    }
  }
  await production.cancelTaskAfterExternalVendorCancellation(orderItemId, { reason, requireRework }, authContext);
  await mapping.resetFulfillmentPlanForVendorRematch(orderItemId, authContext);
  const updated = await status.transitionItemStatus(orderItemId, orderItemStatuses.MAPPING_PENDING, { ...authContext, source: 'MAPPING', allowVendorRematchRecovery: true });
  await orderCostCenterStatus.refreshFulfillmentStatusesForOrder(updated.orderId);
  await workbench.rebuildOrderWorkbenchProjection(updated.orderId, authContext, { source: 'VENDOR_REMATCH_RECOVERY' });
  return updated;
}

module.exports = { recoverForVendorRematch };
