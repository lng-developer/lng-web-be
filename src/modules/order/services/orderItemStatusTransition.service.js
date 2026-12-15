const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { orderItemStatuses, orderStatuses, paymentStatuses } = require('../constants/orderStatuses');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const orderTimelineService = require('./orderTimeline.service');
const orderWorkbenchProjectionService = require('./orderWorkbenchProjection.service');

const transitions = Object.freeze({
  [orderItemStatuses.NEW]: [
    orderItemStatuses.MAPPING_PENDING,
    orderItemStatuses.CUSTOMIZATION_PENDING,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.CUSTOMIZATION_PENDING]: [
    orderItemStatuses.CUSTOMIZATION_PARSED,
    orderItemStatuses.MAPPING_PENDING,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.CUSTOMIZATION_PARSED]: [
    orderItemStatuses.MAPPING_PENDING,
    orderItemStatuses.FULFILLMENT_PLANNING,
    orderItemStatuses.FULFILLMENT_READY,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.MAPPING_PENDING]: [
    orderItemStatuses.FULFILLMENT_PLANNING,
    orderItemStatuses.FULFILLMENT_READY,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.FULFILLMENT_PLANNING]: [
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.FULFILLMENT_READY]: [
    orderItemStatuses.MAPPING_PENDING,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.NEED_PRODUCTION]: [
    orderItemStatuses.IN_PRODUCTION,
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.QC_REJECTED,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.IN_PRODUCTION]: [
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.QC_REJECTED,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.QC_REJECTED]: [
    orderItemStatuses.IN_PRODUCTION,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.READY_TO_SEND_VENDOR]: [
    orderItemStatuses.SENT_TO_VENDOR,
    orderItemStatuses.CANCELLED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.SENT_TO_VENDOR]: [
    orderItemStatuses.TRACKING_PENDING,
    orderItemStatuses.SHIPPED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.TRACKING_PENDING]: [
    orderItemStatuses.SHIPPED,
    orderItemStatuses.FAILED,
  ],
  [orderItemStatuses.SHIPPED]: [],
  [orderItemStatuses.CANCELLED]: [],
  [orderItemStatuses.REFUNDED]: [],
  [orderItemStatuses.FAILED]: [],
});

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function assertKnownStatus(status) {
  if (!Object.values(orderItemStatuses).includes(status)) {
    throw appError('Invalid order item status', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, {
      status,
    });
  }
}

function canTransition(fromStatus, toStatus, context = {}) {
  if (fromStatus === toStatus) return true;
  if (context.source === 'PRODUCTION' && context.openCase === true
    && fromStatus === orderItemStatuses.READY_TO_SEND_VENDOR
    && toStatus === orderItemStatuses.NEED_PRODUCTION) return true;
  if (toStatus === orderItemStatuses.CANCELLED && context.localOrderCancellation === true) return true;
  if (toStatus === orderItemStatuses.MAPPING_PENDING && context.allowVendorRematchRecovery === true) return true;
  if (toStatus === orderItemStatuses.REFUNDED && context.allowFinancialRefundConfirmation === true) return true;
  return (transitions[fromStatus] || []).includes(toStatus);
}

function deriveOrderStatusFromItems(items = []) {
  const statuses = items.map((item) => item.status || orderItemStatuses.NEW);
  if (statuses.length === 0) return orderStatuses.IMPORTED;
  if (statuses.every((status) => status === orderItemStatuses.CANCELLED)) return orderStatuses.CANCELLED;
  if (statuses.every((status) => status === orderItemStatuses.REFUNDED)) return orderStatuses.REFUNDED;
  if (statuses.every((status) => status === orderItemStatuses.FAILED)) return orderStatuses.FAILED;
  if (statuses.every((status) => status === orderItemStatuses.SHIPPED)) return orderStatuses.SHIPPED;
  if (statuses.some((status) => status === orderItemStatuses.SHIPPED)) return orderStatuses.PARTIALLY_SHIPPED;
  if (statuses.some((status) => [
    orderItemStatuses.CUSTOMIZATION_PENDING,
    orderItemStatuses.CUSTOMIZATION_PARSED,
    orderItemStatuses.MAPPING_PENDING,
    orderItemStatuses.FULFILLMENT_PLANNING,
    orderItemStatuses.FULFILLMENT_READY,
    orderItemStatuses.NEED_PRODUCTION,
    orderItemStatuses.IN_PRODUCTION,
    orderItemStatuses.QC_REJECTED,
    orderItemStatuses.READY_TO_SEND_VENDOR,
    orderItemStatuses.SENT_TO_VENDOR,
    orderItemStatuses.TRACKING_PENDING,
  ].includes(status))) return orderStatuses.PROCESSING;
  return orderStatuses.IMPORTED;
}

function getTimelineSource(context = {}) {
  return Object.values(orderTimelineSources).includes(context.source)
    ? context.source
    : orderTimelineSources.SYSTEM;
}

async function appendItemStatusTimeline(item, targetStatus, context = {}) {
  const payload = {
    orderId: item.orderId,
    orderItemId: item._id || item.id,
    shopId: item.shopId,
    salesChannelCode: item.salesChannelCode,
    marketplaceCode: item.marketplaceCode,
    eventType: orderTimelineEventTypes.ORDER_ITEM_STATUS_CHANGED,
    fromStatus: item.status || orderItemStatuses.NEW,
    toStatus: targetStatus,
    source: getTimelineSource(context),
    actorId: context.actorId || context.accountId || null,
  };
  return context.session
    ? orderTimelineService.appendTimeline(payload, { session: context.session })
    : orderTimelineService.appendTimeline(payload);
}

async function appendOrderStatusTimeline(order, nextStatus, context = {}) {
  if (!order || order.status === nextStatus) return null;
  const payload = {
    orderId: order._id || order.id,
    shopId: order.shopId,
    salesChannelCode: order.salesChannelCode,
    marketplaceCode: order.marketplaceCode,
    eventType: orderTimelineEventTypes.ORDER_STATUS_CHANGED,
    fromStatus: order.status,
    toStatus: nextStatus,
    source: getTimelineSource(context),
    actorId: context.actorId || context.accountId || null,
  };
  return context.session
    ? orderTimelineService.appendTimeline(payload, { session: context.session })
    : orderTimelineService.appendTimeline(payload);
}

async function syncParentOrderStatus(orderId, context = {}) {
  if (!orderId) return null;
  const [order, items] = await Promise.all(context.session ? [
    orderRepository.findById(orderId, { session: context.session }),
    orderItemRepository.listAllByOrder(orderId, { session: context.session }),
  ] : [orderRepository.findById(orderId), orderItemRepository.listAllByOrder(orderId)]);
  const nextStatus = deriveOrderStatusFromItems(items);
  const patch = nextStatus === orderStatuses.REFUNDED ? { paymentStatus: paymentStatuses.REFUNDED } : {};
  const updated = context.session
    ? await orderRepository.updateStatus(orderId, nextStatus, patch, { session: context.session })
    : Object.keys(patch).length
      ? await orderRepository.updateStatus(orderId, nextStatus, patch)
      : await orderRepository.updateStatus(orderId, nextStatus);
  if (nextStatus === 'CANCELLED' && order?.caseStatus === 'OPEN') {
    await require('./autoCase.service').cancelOperationalCases(orderId, { session: context.session });
  }
  await appendOrderStatusTimeline(order, nextStatus, context);
  if (updated) {
    const projectionPatch = { status: updated.status, 'order.status': updated.status };
    if (updated.paymentStatus !== undefined) {
      projectionPatch.paymentStatus = updated.paymentStatus;
      projectionPatch['order.paymentStatus'] = updated.paymentStatus;
    }
    await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(
      orderId,
      projectionPatch,
      { source: 'ORDER_STATUS', ...(context.session ? { session: context.session } : {}) },
    );
  }
  return updated;
}

async function markOrderDelivered(orderId, deliveredAt = new Date(), context = {}) {
  const updated = await orderRepository.updateDeliveredAt(orderId, deliveredAt);
  if (updated) {
    await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(orderId, {
      deliveredAt: updated.deliveredAt,
      'order.deliveredAt': updated.deliveredAt,
    }, { source: 'ORDER_DELIVERED' });
    const append = context.idempotencyKey ? orderTimelineService.appendTimelineOnce : orderTimelineService.appendTimeline;
    await append({
      ...(context.idempotencyKey && { idempotencyKey: context.idempotencyKey }),
      orderId,
      shopId: updated.shopId,
      salesChannelCode: updated.salesChannelCode,
      marketplaceCode: updated.marketplaceCode,
      eventType: orderTimelineEventTypes.ORDER_DELIVERED,
      source: getTimelineSource(context),
      actorId: context.actorId || context.accountId || null,
      metadata: { deliveredAt },
    });
  }
  return updated;
}

async function updateItemAsin(orderItemId, asin) {
  const updated = await orderItemRepository.updateAsin(orderItemId, asin);
  if (updated) {
    await orderWorkbenchProjectionService.updateOrderWorkbenchItem(
      updated.orderId,
      orderItemId,
      { 'item.asin': updated.asin },
      { source: 'ORDER_ITEM_ASIN' },
    );
  }
  return updated;
}

async function updateItemListingId(orderItemId, listingId) {
  const updated = await orderItemRepository.updateListingId(orderItemId, listingId);
  if (updated) {
    await orderWorkbenchProjectionService.updateOrderWorkbenchItem(
      updated.orderId,
      orderItemId,
      { 'item.listingId': updated.listingId },
      { source: 'ORDER_ITEM_LISTING' },
    );
  }
  return updated;
}

async function transitionItemStatus(orderItemId, targetStatus, context = {}) {
  assertKnownStatus(targetStatus);
  const item = context.session
    ? await orderItemRepository.findById(orderItemId, { session: context.session })
    : await orderItemRepository.findById(orderItemId);
  if (!item) {
    throw appError('Order item not found', httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
  }

  const currentStatus = item.status || orderItemStatuses.NEW;
  if (!canTransition(currentStatus, targetStatus, context)) {
    throw appError('Invalid order item status transition', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, {
      orderItemId,
      fromStatus: currentStatus,
      targetStatus,
      source: context.source || null,
    });
  }

  if (currentStatus === targetStatus) return item;
  const updated = context.session
    ? await orderItemRepository.updateStatus(orderItemId, targetStatus, { session: context.session })
    : await orderItemRepository.updateStatus(orderItemId, targetStatus);
  await appendItemStatusTimeline(item, targetStatus, context);
  const projectionOptions = { source: 'ORDER_ITEM_STATUS', ...(context.session ? { session: context.session } : {}) };
  await orderWorkbenchProjectionService.updateOrderWorkbenchItem(
    updated.orderId || item.orderId,
    orderItemId,
    { 'item.status': updated.status },
    projectionOptions,
  );
  const parentOrder = await syncParentOrderStatus(updated.orderId || item.orderId, context);
  if (parentOrder) {
    const patch = { status: parentOrder.status, 'order.status': parentOrder.status };
    if (parentOrder.paymentStatus !== undefined) {
      patch.paymentStatus = parentOrder.paymentStatus;
      patch['order.paymentStatus'] = parentOrder.paymentStatus;
    }
    await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(
      updated.orderId || item.orderId,
      patch,
      { source: 'ORDER_STATUS', ...(context.session ? { session: context.session } : {}) },
    );
  }
  const handledByCancellation = targetStatus === orderItemStatuses.CANCELLED && context.localOrderCancellation === true;
  if (!handledByCancellation && [orderItemStatuses.CANCELLED, orderItemStatuses.REFUNDED].includes(targetStatus)) {
    const financePublic = require('../../finance/public');
    await financePublic.requestSnapshotRecalculation({
      orderItemId: String(orderItemId),
      reason: `ORDER_ITEM_${targetStatus}`,
    }, ...(context.session ? [{ session: context.session }] : []));
  }
  return updated;
}

module.exports = {
  canTransition,
  deriveOrderStatusFromItems,
  markOrderDelivered,
  syncParentOrderStatus,
  transitionItemStatus,
  updateItemAsin,
  updateItemListingId,
};
