const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { normalizePagination } = require('../../../shared/utils/pagination');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const orderAccess = require('./orderAccess.service');
const { prepareOrderSearch } = require('./orderSearch.service');
const { addressValidationStatuses, caseStatuses, orderCaseStatuses, orderStatuses, orderItemStatuses } = require('../constants/orderStatuses');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const repository = require('../repositories/orderCase.repository');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const { toOrderCaseDto, toPaginatedOrderCaseDto } = require('../dtos/orderCase.dto');
const orderTimelineService = require('./orderTimeline.service');
const orderNotificationService = require('./orderNotification.service');
const orderProductionRecheckService = require('./orderProductionRecheck.service');
const orderWorkbenchProjectionService = require('./orderWorkbenchProjection.service');
const { recordOrderOperation, withOrderOperation } = require('./orderOperationAudit.service');

const ORDER_READ_PERMISSION = 'ORDERS:READ';
const ORDER_WRITE_PERMISSION = 'ORDERS:WRITE';

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

function validationError(message, details) {
  return appError(message, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
}

function conflict(message, details) {
  return appError(message, httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, details);
}

function withSystemWrite(authContext = {}) {
  return {
    ...authContext,
    system: authContext.system ?? true,
    permissions: [...new Set([...(authContext.permissions || []), ORDER_WRITE_PERMISSION])],
  };
}

function normalizeCasePatch(patch = {}) {
  const result = {};
  ['title', 'description', 'resolutionNote', 'cancelReason'].forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(patch, field)) result[field] = patch[field] || null;
  });
  if (patch.caseType) result.caseType = String(patch.caseType).trim().toUpperCase();
  if (patch.severity) result.severity = String(patch.severity).trim().toUpperCase();
  return result;
}

async function emptyCases(query = {}) {
  const { page, limit } = normalizePagination(query);
  return { items: [], total: 0, page, limit, ...(query.batchSearch && { batchMatched: [] }) };
}

async function loadOrder(orderId, session) {
  assertValidObjectId(orderId, 'orderId');
  const order = await orderRepository.findById(orderId, { session });
  if (!order) throw notFound('Order not found');
  return order;
}

async function assertOrderItemBelongsToOrder(orderItemId, orderId, session) {
  if (!orderItemId) return null;
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderItemRepository.findById(orderItemId, { session });
  if (!item) throw notFound('Order item not found');
  if (String(item.orderId) !== String(orderId)) {
    throw validationError('Order item does not belong to order', { orderId, orderItemId });
  }
  return item;
}

async function loadCase(caseId, permission, authContext) {
  assertValidObjectId(caseId, 'caseId');
  const orderCase = await repository.findById(caseId);
  if (!orderCase) throw notFound('Order case not found');
  const order = await loadOrder(orderCase.orderId);
  if (permission === ORDER_READ_PERMISSION) await orderAccess.assertCanReadOrder(order, authContext);
  else await orderAccess.assertCanWriteOrder(order, authContext);
  return orderCase;
}

async function syncOrderCaseStatus(orderId, session) {
  const openCount = await repository.countOpenByOrder(orderId, { session });
  const status = openCount > 0 ? caseStatuses.OPEN : caseStatuses.NONE;
  await orderRepository.updateCaseStatus(orderId, status, { session });
  const [latestCase] = status === caseStatuses.OPEN
    ? await repository.listLatestOpenByOrderIds([orderId], { session })
    : [];
  return { status, latestCase: latestCase || null };
}

function toWorkbenchCase(orderCase = null) {
  if (!orderCase || orderCase.status !== orderCaseStatuses.OPEN) return null;
  return {
    id: String(orderCase._id || orderCase.id),
    status: orderCase.status,
    caseType: orderCase.caseType || null,
    severity: orderCase.severity || null,
    title: orderCase.title || null,
  };
}

async function syncWorkbenchCase(orderId, orderCase, caseStatus, session) {
  await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(orderId, {
    'order.caseStatus': caseStatus,
    caseStatus,
    case: toWorkbenchCase(orderCase),
  }, { source: 'ORDER_CASE', ...(session ? { session } : {}) });
}

function appendCaseTimeline(orderCase, eventType, authContext = {}, session) {
  return orderTimelineService.appendTimeline({
    orderId: orderCase.orderId,
    orderItemId: orderCase.orderItemId || null,
    shopId: orderCase.shopId,
    eventType,
    source: authContext.system ? orderTimelineSources.SYSTEM : orderTimelineSources.USER,
    actorId: authContext.accountId || null,
    metadata: {
      caseId: String(orderCase._id || orderCase.id),
      caseType: orderCase.caseType || null,
      severity: orderCase.severity || null,
    },
  }, { session });
}

async function listOrderCases(query = {}, authContext = {}) {
  const constraint = await orderAccess.getOrderReadConstraint(authContext);
  if (constraint.shopIds === null) {
    // Global read access
  } else if (constraint.shopIds.length) {
    if (query.shopId && !constraint.shopIds.includes(String(query.shopId))) return emptyCases(query);
    query = { ...query, shopIds: query.shopId ? [query.shopId] : constraint.shopIds };
  } else if (query.orderId) {
    assertValidObjectId(query.orderId, 'orderId');
    const order = await orderRepository.findById(query.orderId);
    if (!order || !(await orderAccess.canReadOrder(order, authContext))) return emptyCases(query);
    if (query.shopId && String(order.shopId) !== String(query.shopId)) return emptyCases(query);
  } else if (constraint.sellerEmployeeCode) {
    const readableOrderIds = await orderItemRepository.findOrderIdsBySellerCode(
      constraint.sellerEmployeeCode,
      query.shopId ? [query.shopId] : undefined,
    );
    if (!readableOrderIds.length) return emptyCases(query);
    query = { ...query, orderIds: readableOrderIds };
  } else if (constraint.assignedStaffIds?.length) {
    const readableOrderIds = await orderRepository.findIdsByAssignedStaff(constraint.assignedStaffIds);
    if (!readableOrderIds.length) return emptyCases(query);
    query = { ...query, orderIds: readableOrderIds };
  } else {
    return emptyCases(query);
  }
  const prepared = await prepareOrderSearch({ ...query, search: query.q }, authContext);
  return toPaginatedOrderCaseDto(await repository.list(prepared));
}

async function getOrderCase(caseId, authContext = {}) {
  return toOrderCaseDto(await loadCase(caseId, ORDER_READ_PERMISSION, authContext));
}

async function createOrderCase(payload = {}, authContext = {}, { skipCancelled = false } = {}) {
  const operation = await withOrderOperation(async (session) => {
    const order = await loadOrder(payload.orderId, session);
    await orderAccess.assertCanWriteOrder(order, authContext);
    const item = await assertOrderItemBelongsToOrder(payload.orderItemId, payload.orderId, session);
    if (order.status === orderStatuses.CANCELLED || item?.status === orderItemStatuses.CANCELLED) {
      if (skipCancelled) return null;
      throw conflict('Cannot open a case for a cancelled order or item');
    }
    const created = await repository.create({
      orderId: payload.orderId,
      orderItemId: payload.orderItemId || null,
      shopId: order.shopId,
      status: orderCaseStatuses.OPEN,
      severity: payload.severity || 'MEDIUM',
      caseType: payload.caseType || 'OTHER',
      title: payload.title,
      description: payload.description || null,
      createdBy: authContext.accountId || null,
    }, { session });
    await orderRepository.updateCaseStatus(payload.orderId, caseStatuses.OPEN, { session });
    await syncWorkbenchCase(payload.orderId, created, caseStatuses.OPEN, session);
    await appendCaseTimeline(created, orderTimelineEventTypes.ORDER_CASE_OPENED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_CREATED', entityType: 'ORDER_CASE', entityId: created._id || created.id,
      shopId: created.shopId, authContext, session,
      metadata: { caseType: created.caseType || null, severity: created.severity || null },
    });
    return { order, result: toOrderCaseDto(created) };
  });
  if (!operation) return null;
  const { order, result } = operation;
  try {
    await orderProductionRecheckService.recheckProductionForOrder(
      payload.orderId, authContext, 'ORDER_CASE_OPENED', { existingOnly: true },
    );
  } catch (error) {
    logger.warn('Production recheck after opening order case failed', { orderId: payload.orderId, error });
  }
  await orderNotificationService.notifyAssignedStaff({
    order,
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_CASE_CREATED',
    title: 'Order case opened',
    message: 'A case was opened for an assigned order.',
    deduplicationScope: result.id,
  });
  return result;
}

async function ensureOpenOrderCase(payload = {}, authContext = {}) {
  const existing = await repository.findOpenByOrderAndType(payload.orderId, payload.caseType || 'OTHER');
  if (existing) return toOrderCaseDto(existing);
  return createOrderCase({
    orderId: payload.orderId,
    orderItemId: payload.orderItemId || null,
    caseType: payload.caseType || 'OTHER',
    severity: payload.severity || 'MEDIUM',
    title: payload.title,
    description: payload.description || null,
  }, withSystemWrite(authContext), { skipCancelled: true });
}

async function resolveOpenOrderCaseByType(payload = {}, authContext = {}) {
  const existing = await repository.findOpenByOrderAndType(payload.orderId, payload.caseType || 'OTHER');
  if (!existing) return null;
  return resolveOrderCase(existing._id || existing.id, {
    resolutionNote: payload.resolutionNote || null,
  }, withSystemWrite(authContext));
}

async function updateOrderCase(caseId, patch = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, ORDER_WRITE_PERMISSION, authContext);
  const normalizedPatch = normalizeCasePatch(patch);
  const fields = Object.keys(normalizedPatch).filter((field) => normalizedPatch[field] !== orderCase[field]);
  if (!fields.length) return toOrderCaseDto(orderCase);
  return withOrderOperation(async (session) => {
    const updated = await repository.update(caseId, normalizedPatch, { session });
    await syncWorkbenchCase(orderCase.orderId, updated || orderCase, caseStatuses.OPEN, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_UPDATED', entityType: 'ORDER_CASE', entityId: caseId,
      shopId: orderCase.shopId, authContext, session, changes: { fields },
    });
    return toOrderCaseDto(updated || orderCase);
  });
}

async function resolveInSession(orderCase, payload, authContext, session) {
  const caseId = String(orderCase._id || orderCase.id);
  const updated = await repository.update(caseId, {
    status: orderCaseStatuses.RESOLVED,
    resolutionNote: payload.resolutionNote || null,
    resolvedBy: authContext.accountId || null,
    resolvedAt: new Date(),
  }, { session, expectedStatus: orderCaseStatuses.OPEN });
  if (!updated) throw conflict('Order case was already changed');
  const caseState = await syncOrderCaseStatus(orderCase.orderId, session);
  await syncWorkbenchCase(orderCase.orderId, caseState.latestCase, caseState.status, session);
  await appendCaseTimeline({ ...orderCase, ...updated }, orderTimelineEventTypes.ORDER_CASE_RESOLVED, authContext, session);
  await recordOrderOperation({
    action: 'ORDER_CASE_RESOLVED', entityType: 'ORDER_CASE', entityId: caseId,
    shopId: orderCase.shopId, authContext, session,
    metadata: { resolutionNoteProvided: Boolean(payload.resolutionNote) },
  });
  return toOrderCaseDto(updated);
}

async function resolveImportedRefundCase(orderId, amount, resolutionNote, authContext, session) {
  const cases = await repository.listOpenByOrder(orderId, { session });
  const matches = cases.filter(row => row.caseType === 'REFUND' && !row.orderItemId && !row.comments?.length
    && (row.title === 'Matching refund rows need review'
      || (row.title === 'Refund recorded (' + amount + ')'
        && row.description === 'A refund of ' + amount + ' was imported from transaction reports. Please review and reconcile with order items.')));
  if (matches.length !== 1) return null;
  return resolveInSession(matches[0], { resolutionNote }, authContext, session);
}

async function resolveOrderCase(caseId, payload = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, ORDER_WRITE_PERMISSION, authContext);
  if (orderCase.status !== orderCaseStatuses.OPEN) throw conflict('Order case is not open');
  if (orderCase.caseType === 'ADDRESS') {
    const order = await loadOrder(orderCase.orderId);
    if (![addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN].includes(order.addressValidationStatus)) {
      throw conflict('Address case requires a validated or overridden address', {
        addressValidationStatus: order.addressValidationStatus || null,
      });
    }
  }
  const result = await withOrderOperation(session => resolveInSession(orderCase, payload, authContext, session));
  await orderNotificationService.notifyAssignedStaff({
    order: await loadOrder(orderCase.orderId),
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_CASE_RESOLVED',
    title: 'Order case resolved',
    message: 'A case was resolved for an assigned order.',
    deduplicationScope: caseId,
  });
  const productionRecheck = await orderProductionRecheckService.recheckProductionForOrder(
    orderCase.orderId,
    authContext,
    'ORDER_CASE_RESOLVED',
  );
  return { ...result, productionRecheck };
}

async function cancelOpenCases(orderId, cases, cancelReason, authContext, session) {
  const cancelled = [];
  for (const row of cases) {
    const updated = await repository.update(String(row._id || row.id), {
      status: orderCaseStatuses.CANCELLED,
      cancelReason: cancelReason || null,
      cancelledBy: authContext.accountId || null,
      cancelledAt: new Date(),
    }, { session, expectedStatus: orderCaseStatuses.OPEN });
    if (!updated) throw conflict('Order case was already changed');
    cancelled.push({ ...row, ...updated });
  }
  const state = await syncOrderCaseStatus(orderId, session);
  await syncWorkbenchCase(orderId, state.latestCase, state.status, session);
  for (const row of cancelled) {
    await appendCaseTimeline(row, orderTimelineEventTypes.ORDER_CASE_CANCELLED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_CANCELLED', entityType: 'ORDER_CASE', entityId: String(row._id || row.id),
      shopId: row.shopId, authContext, session,
      metadata: { cancelReasonProvided: Boolean(cancelReason) },
    });
  }
  return cancelled;
}

async function cancelCasesForCancelledItem(item, authContext, session) {
  if (item.status !== orderItemStatuses.CANCELLED) return;
  const order = await loadOrder(item.orderId, session);
  const fullCancellation = order.status === orderStatuses.CANCELLED;
  const openCases = await repository.listOpenByOrder(item.orderId, { session });
  const affected = fullCancellation ? openCases
    : openCases.filter(row => String(row.orderItemId) === String(item._id));
  if (!affected.length && !(fullCancellation && order.caseStatus === caseStatuses.OPEN)) return;

  // Share the cancellation transaction without rechecking production on cancelled items.
  await cancelOpenCases(item.orderId, affected, fullCancellation ? 'Order cancelled' : 'Order item cancelled', authContext, session);
}

async function cancelOrderCase(caseId, payload = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, ORDER_WRITE_PERMISSION, authContext);
  if (orderCase.status !== orderCaseStatuses.OPEN) throw conflict('Order case is not open');
  const result = await withOrderOperation(async (session) => {
    const [updated] = await cancelOpenCases(orderCase.orderId, [orderCase], payload.cancelReason, authContext, session);
    return toOrderCaseDto(updated);
  });
  await orderNotificationService.notifyAssignedStaff({
    order: await loadOrder(orderCase.orderId),
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_CASE_CANCELLED',
    title: 'Order case cancelled',
    message: 'A case was cancelled for an assigned order.',
    deduplicationScope: caseId,
  });
  const productionRecheck = await orderProductionRecheckService.recheckProductionForOrder(
    orderCase.orderId,
    authContext,
    'ORDER_CASE_CANCELLED',
  );
  return { ...result, productionRecheck };
}

async function addOrderCaseComment(caseId, payload = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, ORDER_WRITE_PERMISSION, authContext);
  const result = await withOrderOperation(async (session) => {
    const updated = await repository.addComment(caseId, {
      body: payload.body,
      createdBy: authContext.accountId || null,
      createdAt: new Date(),
    }, { session });
    await appendCaseTimeline(orderCase, orderTimelineEventTypes.ORDER_CASE_COMMENT_ADDED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_COMMENT_ADDED', entityType: 'ORDER_CASE', entityId: caseId,
      shopId: orderCase.shopId, authContext, session, metadata: { commentAdded: true },
    });
    return toOrderCaseDto(updated);
  });
  await orderNotificationService.notifyAssignedStaff({
    order: await loadOrder(orderCase.orderId),
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_CASE_COMMENT_ADDED',
    title: 'Order case comment added',
    message: 'A comment was added to a case on an assigned order.',
    deduplicationScope: caseId,
  });
  return result;
}

module.exports = {
  listOrderCases,
  getOrderCase,
  createOrderCase,
  ensureOpenOrderCase,
  resolveOpenOrderCaseByType,
  resolveImportedRefundCase,
  updateOrderCase,
  resolveOrderCase,
  cancelOrderCase,
  cancelCasesForCancelledItem,
  addOrderCaseComment,
};
