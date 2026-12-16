const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { normalizePagination } = require('../../../shared/utils/pagination');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const auth = require('../../auth/public');
const orderAccess = require('./orderAccess.service');
const { addressValidationStatuses, caseStatuses, orderCaseStatuses } = require('../constants/orderStatuses');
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
const CASE_MANAGE_PERMISSION = 'ORDERS:CASE_MANAGE';

function activeAccess(context) {
  if (!context.scopes?.length) return context;
  return { ...context, scopes: context.scopes.filter(auth.isScopeActive) };
}

function assertCaseManagement(shopId, authContext) {
  if (authContext.system) return;
  const scope = { scopeType: 'shop', scopeId: shopId };
  if (!auth.canAccessScope(authContext, CASE_MANAGE_PERMISSION, scope)
    || !auth.canAccessScope(authContext, ORDER_WRITE_PERMISSION, scope)) {
    throw appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
  }
}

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
  return { ...toPaginatedOrderCaseDto({ items: [], total: 0, page, limit }),caseFiltersSupported:true };
}

async function loadOrder(orderId) {
  assertValidObjectId(orderId, 'orderId');
  const order = await orderRepository.findById(orderId);
  if (!order) throw notFound('Order not found');
  return order;
}

async function assertOrderItemBelongsToOrder(orderItemId, orderId) {
  if (!orderItemId) return null;
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderItemRepository.findById(orderItemId);
  if (!item) throw notFound('Order item not found');
  if (String(item.orderId) !== String(orderId)) {
    throw validationError('Order item does not belong to order', { orderId, orderItemId });
  }
  return item;
}

async function loadCase(caseId, permission, authContext) {
  const active = activeAccess(authContext);
  assertValidObjectId(caseId, 'caseId');
  const orderCase = await repository.findById(caseId);
  if (!orderCase) throw notFound('Order case not found');
  const order = await loadOrder(orderCase.orderId);
  if (String(order.shopId) !== String(orderCase.shopId)) throw notFound('Order case not found');
  if (permission === ORDER_READ_PERMISSION) await orderAccess.assertCanReadOrder(order, active, orderCase.orderItemId);
  else {
    if (permission === CASE_MANAGE_PERMISSION) assertCaseManagement(order.shopId, active);
    await orderAccess.assertCanWriteOrder(order, active, orderCase.orderItemId);
  }
  return orderCase;
}

async function syncOrderCaseStatus(orderId, session) {
  const open = await repository.listOpenByOrder(orderId, {session});
  const summary = require('./autoCasePolicy').summarizeCases(open);
  const lead = open.findLast(row => row.blocking !== false) || open.at(-1);
  await orderRepository.updateCaseStatus(orderId, summary.caseStatus, { session, summary });
  const nested = Object.fromEntries(Object.entries(summary).map(([key,value])=>['order.'+key,value]));
  await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(orderId, {
    ...nested, caseStatus: summary.caseStatus, case: toWorkbenchCase(lead),
  }, { source: 'ORDER_CASE', session });
  return summary;
}

function toWorkbenchCase(orderCase = null) {
  if (!orderCase || orderCase.status !== orderCaseStatuses.OPEN) return null;
  return {
    id: String(orderCase._id || orderCase.id),
    status: orderCase.status,
    caseType: orderCase.caseType || null,
    severity: orderCase.severity || null,
    title: orderCase.title || null,
    reasonCode: orderCase.reasonCode || null, blocking: orderCase.blocking !== false,
    firstDetectedAt: orderCase.firstDetectedAt || orderCase.createdAt || null,
  };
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

const caseRead = require('./caseRead.service');

async function listOrderCases(query = {}, authContext = {}) {
  const active = activeAccess(authContext);
  const filters = await caseRead.scopedFilters(query, active);
  if (!filters) return emptyCases(query);
  const page = await repository.list(await caseRead.withDeadlineFilter(filters));
  const data = toPaginatedOrderCaseDto({...page,items:await caseRead.decorate(page.items,active)});
  return {...data,caseFiltersSupported:true};
}

async function getOrderCase(caseId, authContext = {}) {
  const row=await loadCase(caseId, ORDER_READ_PERMISSION, authContext);
  const [detail]=await caseRead.decorate([row],authContext);
  return toOrderCaseDto(detail);
}

async function createOrderCase(payload = {}, authContext = {}) {
  const order = await loadOrder(payload.orderId);
  assertCaseManagement(order.shopId, authContext);
  return persistCase(order, payload, authContext);
}

async function createCopiedCase(payload, authContext) {
  const order = await loadOrder(payload.orderId);
  if (!order.replacementOfOrderId) throw conflict('Copied cases require a replacement order');
  return persistCase(order, payload, authContext);
}

async function persistCase(order, payload, authContext) {
  await orderAccess.assertCanWriteOrder(order, activeAccess(authContext), payload.orderItemId);
  await assertOrderItemBelongsToOrder(payload.orderItemId, payload.orderId);

  const result = await withOrderOperation(async (session) => {
    const created = await repository.create({
      orderId: payload.orderId,
      orderItemId: payload.orderItemId || null,
      shopId: order.shopId,
      status: orderCaseStatuses.OPEN,
      severity: payload.severity || 'MEDIUM',
      caseType: payload.caseType || 'OTHER',
      title: payload.title,
      description: payload.description || null,
      source: authContext.system ? 'SYSTEM' : 'MANUAL',
      scopeType: payload.orderItemId ? 'ITEM' : 'ORDER',
      scopeId: payload.orderItemId || payload.orderId,
      blocking: payload.blocking !== false, firstDetectedAt: new Date(), lastDetectedAt: new Date(),
      createdBy: authContext.accountId || null,
    }, { session });
    await syncOrderCaseStatus(payload.orderId, session);
    await appendCaseTimeline(created, orderTimelineEventTypes.ORDER_CASE_OPENED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_CREATED', entityType: 'ORDER_CASE', entityId: created._id || created.id,
      shopId: created.shopId, authContext, session,
      metadata: { caseType: created.caseType || null, severity: created.severity || null },
    });
    return toOrderCaseDto(created);
  });
  if (payload.blocking !== false) try {
    await orderProductionRecheckService.recheckProductionForOrder(
      payload.orderId, authContext, 'ORDER_CASE_OPENED', { existingOnly: true, ...(payload.orderItemId && {onlyItemId:payload.orderItemId}) },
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
  const existing = await repository.findOpenByOrderAndType(payload.orderId, payload.caseType || 'OTHER', payload.orderItemId || null);
  if (existing) return toOrderCaseDto(existing);
  return createOrderCase({
    orderId: payload.orderId,
    orderItemId: payload.orderItemId || null,
    caseType: payload.caseType || 'OTHER',
    severity: payload.severity || 'MEDIUM',
    title: payload.title,
    description: payload.description || null,
  }, withSystemWrite(authContext));
}

async function resolveOpenOrderCaseByType(payload = {}, authContext = {}) {
  const existing = await repository.findOpenByOrderAndType(payload.orderId, payload.caseType || 'OTHER', payload.orderItemId || null);
  if (!existing || existing.source !== 'SYSTEM' || existing.reasonCode) return null;
  return resolveOrderCase(existing._id || existing.id, {
    resolutionNote: payload.resolutionNote || null,
  }, withSystemWrite(authContext));
}

async function updateOrderCase(caseId, patch = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, CASE_MANAGE_PERMISSION, authContext);
  if (orderCase.status !== 'OPEN') throw conflict('Order case is not open');
  if (orderCase.source === 'SYSTEM') throw conflict('System case fields are managed automatically');
  const normalizedPatch = normalizeCasePatch(patch);
  if (typeof patch.blocking === 'boolean') {
    if (orderCase.source !== 'MANUAL') throw conflict('Legacy blocking must be reviewed');
    normalizedPatch.blocking = patch.blocking;
  }
  const fields = Object.keys(normalizedPatch).filter((field) => normalizedPatch[field] !== orderCase[field]);
  if (!fields.length) return toOrderCaseDto(orderCase);
  const result = await withOrderOperation(async (session) => {
    const updated = await repository.update(caseId, normalizedPatch, { session, expectedStatus:'OPEN' });
    if (!updated) throw conflict('Order case was already changed');
    await syncOrderCaseStatus(orderCase.orderId, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_UPDATED', entityType: 'ORDER_CASE', entityId: caseId,
      shopId: orderCase.shopId, authContext, session, changes: { fields },
    });
    return toOrderCaseDto(updated || orderCase);
  });
  if (fields.includes('blocking')) await orderProductionRecheckService.recheckProductionForOrder(orderCase.orderId, authContext, 'ORDER_CASE_UPDATED', {existingOnly:result.blocking, onlyItemId:orderCase.orderItemId});
  return result;
}

async function resolveOrderCase(caseId, payload = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, CASE_MANAGE_PERMISSION, authContext);
  if (orderCase.status !== orderCaseStatuses.OPEN) throw conflict('Order case is not open');
  if (orderCase.caseType === 'ADDRESS') {
    const order = await loadOrder(orderCase.orderId);
    if (![addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN].includes(order.addressValidationStatus)) {
      throw conflict('Address case requires a validated or overridden address', {
        addressValidationStatus: order.addressValidationStatus || null,
      });
    }
  }
  const result = await withOrderOperation(async (session) => {
    const updated = await repository.update(caseId, {
      status: orderCaseStatuses.RESOLVED,
      resolutionNote: payload.resolutionNote || null,
      resolvedSource: authContext.system ? 'SYSTEM' : 'MANUAL',
      resolvedBy: authContext.accountId || null,
      resolvedAt: new Date(),
    }, { session, expectedStatus: orderCaseStatuses.OPEN });
    if (!updated) throw conflict('Order case was already changed');
    await syncOrderCaseStatus(orderCase.orderId, session);
    await appendCaseTimeline({ ...orderCase, ...updated }, orderTimelineEventTypes.ORDER_CASE_RESOLVED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_RESOLVED', entityType: 'ORDER_CASE', entityId: caseId,
      shopId: orderCase.shopId, authContext, session,
      metadata: { resolutionNoteProvided: Boolean(payload.resolutionNote) },
    });
    return toOrderCaseDto(updated);
  });
  await orderNotificationService.notifyAssignedStaff({
    order: await loadOrder(orderCase.orderId),
    actorAccountId: authContext.accountId || null,
    type: 'ORDER_CASE_RESOLVED',
    title: 'Order case resolved',
    message: 'A case was resolved for an assigned order.',
    deduplicationScope: caseId,
  });
  const productionRecheck = orderCase.blocking === false ? null : await orderProductionRecheckService.recheckProductionForOrder(
    orderCase.orderId,
    authContext,
    'ORDER_CASE_RESOLVED',
    ...(orderCase.orderItemId ? [{onlyItemId:orderCase.orderItemId}] : []),
  );
  return { ...result, productionRecheck };
}

async function cancelOrderCase(caseId, payload = {}, authContext = {}) {
  const orderCase = await loadCase(caseId, CASE_MANAGE_PERMISSION, authContext);
  if (orderCase.status !== orderCaseStatuses.OPEN) throw conflict('Order case is not open');
  const result = await withOrderOperation(async (session) => {
    const updated = await repository.update(caseId, {
      status: orderCaseStatuses.CANCELLED,
      cancelReason: payload.cancelReason || null,
      resolvedSource: 'MANUAL',
      cancelledBy: authContext.accountId || null,
      cancelledAt: new Date(),
    }, { session, expectedStatus: orderCaseStatuses.OPEN });
    if (!updated) throw conflict('Order case was already changed');
    await syncOrderCaseStatus(orderCase.orderId, session);
    await appendCaseTimeline({ ...orderCase, ...updated }, orderTimelineEventTypes.ORDER_CASE_CANCELLED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_CASE_CANCELLED', entityType: 'ORDER_CASE', entityId: caseId,
      shopId: orderCase.shopId, authContext, session,
      metadata: { cancelReasonProvided: Boolean(payload.cancelReason) },
    });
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
  const productionRecheck = orderCase.blocking === false ? null : await orderProductionRecheckService.recheckProductionForOrder(
    orderCase.orderId,
    authContext,
    'ORDER_CASE_CANCELLED',
    ...(orderCase.orderItemId ? [{onlyItemId:orderCase.orderItemId}] : []),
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
  syncOrderCaseStatus, appendCaseTimeline,
  listOrderCases,
  getOrderCase,
  createOrderCase,
  createCopiedCase,
  ensureOpenOrderCase,
  resolveOpenOrderCaseByType,
  updateOrderCase,
  resolveOrderCase,
  cancelOrderCase,
  addOrderCaseComment,
};
