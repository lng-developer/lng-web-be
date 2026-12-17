const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const vendorSubmissionPublic = require('../../vendorSubmission/public');
const shipmentPublic = require('../../shipment/public');
const { orderItemStatuses } = require('../constants/orderStatuses');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const orderItemStatusTransitionService = require('./orderItemStatusTransition.service');
const orderTimelineService = require('./orderTimeline.service');
const orderAccess = require('./orderAccess.service');
const orderCaseService = require('./orderCase.service');
const orderNotificationService = require('./orderNotification.service');
const { recordOrderOperation, withOrderOperation } = require('./orderOperationAudit.service');

function getProductionPublic() {
  return require('../../production/public');
}

function getDesignPublic() {
  return require('../../design/public');
}

function notFound(message) {
  return new AppError(message, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
}

async function cancelOrderItem(orderItemId, payload = {}, authContext = {}) {
  const item = await orderItemRepository.findById(orderItemId);
  if (!item) throw notFound('Order item not found');
  const order = await orderRepository.findById(item.orderId);
  if (!order) throw notFound('Order not found');
  await orderAccess.assertCanWriteOrder(order, authContext);
  const submission = await vendorSubmissionPublic.getByOrderItemId(orderItemId);
  const cancellationContext = { ...authContext, system: true, source: 'ORDER_CANCEL', localOrderCancellation: true };

  const updated = await withOrderOperation(async (session) => {
    const current = await orderItemRepository.findById(orderItemId, { session });
    if (!current) throw notFound('Order item not found');
    if (current.status === orderItemStatuses.CANCELLED) {
      await orderCaseService.cancelCasesForCancelledItem(current, authContext, session);
      return current;
    }

    const updated = await orderItemStatusTransitionService.transitionItemStatus(
      orderItemId,
      orderItemStatuses.CANCELLED,
      { ...authContext, localOrderCancellation: true, source: authContext.system === true && authContext.source === 'IMPORT' ? orderTimelineSources.IMPORT : orderTimelineSources.USER, session },
    );

    await orderCaseService.cancelCasesForCancelledItem(updated, authContext, session);
    await orderTimelineService.appendTimeline({
      orderId: current.orderId,
      orderItemId,
      shopId: current.shopId,
      salesChannelCode: current.salesChannelCode,
      marketplaceCode: current.marketplaceCode,
      eventType: orderTimelineEventTypes.ORDER_ITEM_CANCELLED,
      source: authContext.system === true && authContext.source === 'IMPORT' ? orderTimelineSources.IMPORT : orderTimelineSources.USER,
      actorId: authContext.accountId || null,
      metadata: {
        reason: payload.reason,
        previousStatus: current.status || null,
      },
    }, { session });
    await recordOrderOperation({
      action: 'ORDER_ITEM_CANCELLED', entityType: 'ORDER_ITEM', entityId: orderItemId,
      shopId: current.shopId, authContext, session,
      changes: { status: { from: current.status || null, to: orderItemStatuses.CANCELLED } },
      metadata: { reasonProvided: Boolean(payload.reason) },
    });

    return updated;
  });
  if (submission && submission.status !== 'CANCELLED') {
    await vendorSubmissionPublic.cancel(submission.id, {
      cancelReason: payload.reason || 'Order item cancelled locally; vendor cancellation is separate',
    }, cancellationContext);
  }
  const productionPublic = getProductionPublic();
  if (typeof productionPublic?.cancelTaskByOrderItem === 'function') {
    await productionPublic.cancelTaskByOrderItem(orderItemId, { reason: payload.reason }, cancellationContext);
  }
  if (item.listingId && typeof orderItemRepository.hasActiveByListingId === 'function') {
    const hasActiveSiblingItems = await orderItemRepository.hasActiveByListingId(
      item.listingId,
      { excludeOrderItemId: orderItemId },
    );
    if (!hasActiveSiblingItems) {
      const designPublic = getDesignPublic();
      if (typeof designPublic?.cancelAutoRequestedPsdTasksForListing === 'function') {
        await designPublic.cancelAutoRequestedPsdTasksForListing(
          item.listingId,
          { cancelReason: payload.reason || 'Order item cancelled' },
          cancellationContext,
        );
      }
    }
  }

  const shipment = await shipmentPublic.getShipmentByOrderItem(orderItemId, cancellationContext);
  if (shipment && shipment.status !== 'CANCELLED') {
    await shipmentPublic.updateStatus(shipment.id, {
      status: 'CANCELLED', note: payload.reason || 'Order item cancelled locally; vendor cancellation is separate',
    }, cancellationContext);
  }

  const financePublic = require('../../finance/public');
  const financeRequest = await financePublic.requestSnapshotRecalculation({
    orderItemId: String(orderItemId),
    reason: 'ORDER_ITEM_CANCELLED',
  });
  if (!financeRequest?.queued && !financeRequest?.persisted) {
    await financePublic.recalculateOrderItem(String(orderItemId), cancellationContext);
  }

  if (item.status === orderItemStatuses.CANCELLED) return updated;
  await orderNotificationService.notifyAssignedStaff({
    order,
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_ITEM_CANCELLED',
    title: 'Order item cancelled',
    message: 'An item was cancelled on an assigned order.',
    deduplicationScope: orderItemId,
  });
  return updated;
}

module.exports = {
  cancelOrderItem,
};
