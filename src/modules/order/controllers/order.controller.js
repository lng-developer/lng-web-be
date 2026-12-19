const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const orderQueryService = require('../services/orderQuery.service');
const orderExportService = require('../services/orderExport.service');
const orderAddressValidationService = require('../services/orderAddressValidation.service');
const orderReadinessService = require('../services/orderReadiness.service');
const orderAssignmentService = require('../services/orderAssignment.service');
const orderOperationsService = require('../services/orderOperations.service');
const orderItemQuantityService = require('../services/orderItemQuantity.service');
const orderCaseService = require('../services/orderCase.service');
const orderItemRecheckService = require('../services/orderItemRecheck.service');
const orderReplacementService = require('../services/orderReplacement.service');
const orderItemCancelService = require('../services/orderItemCancel.service');
const vendorRematchRecoveryService = require('../services/vendorRematchRecovery.service');
const customerExceptionService = require('../services/customerException.service');
const orderWorkbenchProjectionService = require('../services/orderWorkbenchProjection.service');
const orderRecheckJobService = require('../services/orderRecheckJob.service');
const {
  toOrderDto,
  toPaginatedOrderDto,
  toOrderSummaryDto,
  toOrderWorkbenchDto,
  toOrderExpandedDto,
} = require('../dtos/order.dto');
const {
  toOrderItemDto,
  toPaginatedOrderItemDto,
} = require('../dtos/orderItem.dto');
const {
  toPaginatedOrderTimelineDto,
} = require('../dtos/orderTimeline.dto');
const {
  toOrderCaseDto,
  toPaginatedOrderCaseDto,
} = require('../dtos/orderCase.dto');
const {
  listOrdersQuerySchema,
  listWorkbenchQuerySchema,
  workbenchDetailsQuerySchema,
  exportOrdersQuerySchema,
  orderIdParamSchema,
  listOrderItemsQuerySchema,
  orderItemIdParamSchema,
  recheckJobIdParamSchema,
  paginationQuerySchema,
  buyerSchema,
  csNoteSchema,
  updateOrderItemQuantitySchema,
  overrideAddressSchema,
  shippingAddressSchema,
  shippingServiceSchema,
  assignStaffSchema,
  orderCaseIdParamSchema,
  listOrderCasesQuerySchema,
  createOrderCaseSchema,
  updateOrderCaseSchema,
  resolveOrderCaseSchema,
  cancelOrderCaseSchema,
  createReplacementSchema,
  createOrderReplacementSchema,
  cancelOrderItemSchema,
  vendorRematchRecoverySchema,
  addOrderCaseCommentSchema,
  customerExceptionsQuerySchema,
  validate,
} = require('../validators/order.validator');

function assertValid(schema, payload) {
  const { value, details } = validate(schema, payload);

  if (details) {
    throw new AppError('Validation failed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
  }

  return value;
}

function auditAuth(req) {
  return {
    ...req.auth,
    actorType: req.auth?.accountId ? 'ACCOUNT' : 'SYSTEM',
    source: 'HTTP',
    auditContext: {
      requestId: req.id ? String(req.id).slice(0, 200) : null,
      ipAddress: req.ip ? String(req.ip).slice(0, 100) : null,
      userAgent: req.get?.('user-agent') ? String(req.get('user-agent')).slice(0, 500) : null,
    },
  };
}

function searchQuery(req, schema) {
  return { ...assertValid(schema, req.query), ...(req.batchSearch && { batchSearch: req.batchSearch }) };
}

async function listOrders(req, res) {
  const query = searchQuery(req, listOrdersQuerySchema);
  const result = await orderQueryService.listOrders(query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toPaginatedOrderDto(result, req.auth) });
}

async function respondWithOrderWorkbench(req, res, query) {
  const result = await orderQueryService.listOrderWorkbench(query, req.auth, {
    rid: req.id || null,
    authTimings: req.authTimings || {},
    includeActualCosts: true,
  });

  res.status(httpStatus.OK).json({ success: true, data: toOrderWorkbenchDto(result, query.view, req.auth) });
}

async function listOrderWorkbench(req, res) {
  return respondWithOrderWorkbench(req, res, searchQuery(req, listWorkbenchQuerySchema));
}

async function listOrderWorkbenchDetails(req, res) {
  const { recordIds } = assertValid(workbenchDetailsQuerySchema, req.query);
  return respondWithOrderWorkbench(req, res, { recordIds, page: 1, limit: recordIds.length });
}

async function rebuildOrderWorkbenchProjection(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const result = await orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection(
    orderId,
    auditAuth(req),
    { source: 'HTTP_ORDER_WORKBENCH_REBUILD' },
  );
  res.status(httpStatus.OK).json({ success: true, data: result });
}

async function getOrderSummary(req, res) {
  const query = searchQuery(req, listOrdersQuerySchema);
  const result = await orderQueryService.getOrderSummary(query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toOrderSummaryDto(result) });
}

async function getOrder(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const result = await orderQueryService.getOrder(orderId, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function getExpandedOrder(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const result = await orderQueryService.getExpandedOrder(orderId, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toOrderExpandedDto(result, req.auth) });
}

async function listOrderItems(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const query = assertValid(listOrderItemsQuerySchema, req.query);
  const result = await orderQueryService.listOrderItems(orderId, query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toPaginatedOrderItemDto(result) });
}

async function getOrderItem(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const result = await orderQueryService.getOrderItem(orderItemId, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toOrderItemDto(result) });
}

async function getOrderItemReadiness(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const result = await orderReadinessService.getOrderItemReadiness(orderItemId, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: result });
}

async function markFulfillmentReady(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const result = await orderReadinessService.markFulfillmentReady(orderItemId, auditAuth(req));

  res.status(httpStatus.OK).json({
    success: true,
    data: {
      item: toOrderItemDto(result.item),
      readiness: result.readiness,
    },
  });
}

async function listCustomerExceptions(req, res) {
  const query = searchQuery(req, customerExceptionsQuerySchema);
  const result = await customerExceptionService.listCustomerExceptions(query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: result });
}

async function recheckOrderItem(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const result = await orderItemRecheckService.recheckOrderItem(orderItemId, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: result });
}

async function getRecheckJob(req, res) {
  const { jobId } = assertValid(recheckJobIdParamSchema, req.params);
  const result = await orderRecheckJobService.getRecheckJob(jobId, req.auth);
  res.status(httpStatus.OK).json({ success: true, data: result });
}

async function createReplacementForItem(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const body = assertValid(createReplacementSchema, req.body || {});
  const result = await orderReplacementService.createReplacementForItem(orderItemId, body, auditAuth(req));

  res.status(httpStatus.CREATED).json({ success: true, data: toOrderItemDto(result) });
}

async function createReplacementForOrder(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const body = assertValid(createOrderReplacementSchema, req.body || {});
  const result = await orderReplacementService.createReplacementForOrder(orderId, body, auditAuth(req));

  res.status(httpStatus.CREATED).json({
    success: true,
    data: {
      order: toOrderDto(result.order, req.auth),
      items: result.items.map(toOrderItemDto),
    },
  });
}

async function cancelOrderItem(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const body = assertValid(cancelOrderItemSchema, req.body || {});
  const result = await orderItemCancelService.cancelOrderItem(orderItemId, body, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderItemDto(result) });
}
async function recoverVendorRematch(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const payload = assertValid(vendorRematchRecoverySchema, req.body || {});
  const result = await vendorRematchRecoveryService.recoverForVendorRematch(orderItemId, payload, auditAuth(req));
  res.status(httpStatus.OK).json({ success: true, data: toOrderItemDto(result) });
}

async function listOrderTimeline(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const query = assertValid(paginationQuerySchema, req.query);
  const result = await orderQueryService.listOrderTimeline(orderId, query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toPaginatedOrderTimelineDto(result, req.auth) });
}

async function updateShippingAddress(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const body = assertValid(shippingAddressSchema, req.body);
  const result = await orderAddressValidationService.updateShippingAddress(orderId, body, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function updateBuyer(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const body = assertValid(buyerSchema, req.body);
  const result = await orderOperationsService.updateBuyer(orderId, body, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function updateShippingService(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const body = assertValid(shippingServiceSchema, req.body);
  const result = await orderOperationsService.updateShippingService(orderId, body, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function updateOrderItemCsNote(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const { csNote } = assertValid(csNoteSchema, req.body);
  const result = await orderOperationsService.updateOrderItemCsNote(orderItemId, csNote, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderItemDto(result) });
}

async function updateOrderItemQuantity(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const body = assertValid(updateOrderItemQuantitySchema, req.body);
  const result = await orderItemQuantityService.updateQuantity(orderItemId, body, auditAuth(req));
  res.status(httpStatus.OK).json({ success: true, data: toOrderItemDto(result) });
}

async function listOrderCases(req, res) {
  const query = searchQuery(req, listOrderCasesQuerySchema);
  const result = await orderCaseService.listOrderCases(query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toPaginatedOrderCaseDto(result) });
}

async function getOrderCase(req, res) {
  const { caseId } = assertValid(orderCaseIdParamSchema, req.params);
  const result = await orderCaseService.getOrderCase(caseId, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toOrderCaseDto(result) });
}

async function createOrderCase(req, res) {
  const body = assertValid(createOrderCaseSchema, req.body);
  const result = await orderCaseService.createOrderCase(body, auditAuth(req));

  res.status(httpStatus.CREATED).json({ success: true, data: toOrderCaseDto(result) });
}

async function updateOrderCase(req, res) {
  const { caseId } = assertValid(orderCaseIdParamSchema, req.params);
  const body = assertValid(updateOrderCaseSchema, req.body);
  const result = await orderCaseService.updateOrderCase(caseId, body, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderCaseDto(result) });
}

async function resolveOrderCase(req, res) {
  const { caseId } = assertValid(orderCaseIdParamSchema, req.params);
  const body = assertValid(resolveOrderCaseSchema, req.body);
  const result = await orderCaseService.resolveOrderCase(caseId, body, auditAuth(req));

  res.status(httpStatus.OK).json({
    success: true,
    data: { ...toOrderCaseDto(result), productionRecheck: result.productionRecheck || null },
  });
}

async function cancelOrderCase(req, res) {
  const { caseId } = assertValid(orderCaseIdParamSchema, req.params);
  const body = assertValid(cancelOrderCaseSchema, req.body);
  const result = await orderCaseService.cancelOrderCase(caseId, body, auditAuth(req));

  res.status(httpStatus.OK).json({
    success: true,
    data: { ...toOrderCaseDto(result), productionRecheck: result.productionRecheck || null },
  });
}

async function addOrderCaseComment(req, res) {
  const { caseId } = assertValid(orderCaseIdParamSchema, req.params);
  const body = assertValid(addOrderCaseCommentSchema, req.body || {});
  const result = await orderCaseService.addOrderCaseComment(caseId, body, auditAuth(req));

  res.status(httpStatus.CREATED).json({ success: true, data: toOrderCaseDto(result) });
}

async function validateAddress(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const result = await orderAddressValidationService.validateAddressForOrder(orderId, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function exportOrdersCsv(req, res) {
  const query = searchQuery(req, exportOrdersQuerySchema);
  const result = await orderExportService.exportOrdersCsv(query, req.auth);

  res
    .status(httpStatus.OK)
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', `attachment; filename="${result.filename}"`)
    .send(result.csv);
}

async function overrideAddress(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const body = assertValid(overrideAddressSchema, req.body || {});
  const result = await orderAddressValidationService.overrideAddressValidation(orderId, body, auditAuth(req));

  res.status(httpStatus.OK).json({
    success: true,
    data: { ...toOrderDto(result, req.auth), productionRecheck: result.productionRecheck || null },
  });
}

async function assignStaff(req, res) {
  const { orderId } = assertValid(orderIdParamSchema, req.params);
  const { assignedStaffIds } = assertValid(assignStaffSchema, req.body);
  const result = await orderAssignmentService.assignStaff(orderId, assignedStaffIds, auditAuth(req));

  res.status(httpStatus.OK).json({ success: true, data: toOrderDto(result, req.auth) });
}

async function listOrderItemTimeline(req, res) {
  const { orderItemId } = assertValid(orderItemIdParamSchema, req.params);
  const query = assertValid(paginationQuerySchema, req.query);
  const result = await orderQueryService.listOrderItemTimeline(orderItemId, query, req.auth);

  res.status(httpStatus.OK).json({ success: true, data: toPaginatedOrderTimelineDto(result, req.auth) });
}

module.exports = {
  updateOrderItemQuantity,
  listOrders,
  exportOrdersCsv,
  listOrderWorkbench,
  listOrderWorkbenchDetails,
  rebuildOrderWorkbenchProjection,
  listCustomerExceptions,
  getOrderSummary,
  getOrder,
  getExpandedOrder,
  listOrderItems,
  getOrderItem,
  getOrderItemReadiness,
  markFulfillmentReady,
  recheckOrderItem,
  getRecheckJob,
  createReplacementForItem,
  createReplacementForOrder,
  cancelOrderItem,
  recoverVendorRematch,
  updateShippingAddress,
  updateBuyer,
  updateShippingService,
  updateOrderItemCsNote,
  listOrderCases,
  getOrderCase,
  createOrderCase,
  updateOrderCase,
  resolveOrderCase,
  cancelOrderCase,
  addOrderCaseComment,
  validateAddress,
  overrideAddress,
  assignStaff,
  listOrderTimeline,
  listOrderItemTimeline,
};
