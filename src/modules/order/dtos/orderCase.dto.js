const { toPaginatedResponse } = require('../../../shared/utils/pagination');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toCommentDto(comment = {}) {
  return {
    body: comment.body || null,
    createdBy: toId(comment.createdBy),
    createdAt: comment.createdAt || null,
  };
}

function toOrderCaseDto(orderCase, { includeComments = true } = {}) {
  if (!orderCase) return null;
  const dto = {
    id: toId(orderCase),
    orderId: toId(orderCase.orderId),
    orderItemId: toId(orderCase.orderItemId),
    shopId: toId(orderCase.shopId),
    caseType: orderCase.caseType || null,
    source: orderCase.source || 'LEGACY', reasonCode:orderCase.reasonCode || null,
    blocking:orderCase.blocking !== false, scopeType:orderCase.scopeType || (orderCase.orderItemId?'ITEM':'ORDER'),
    scopeId:toId(orderCase.scopeId || orderCase.orderItemId || orderCase.orderId),
    firstDetectedAt:orderCase.firstDetectedAt || orderCase.createdAt || null,
    lastDetectedAt:orderCase.lastDetectedAt || orderCase.createdAt || null,
    evidenceAt: orderCase.evidenceAt || null,
    shipmentId:toId(orderCase.shipmentId),vendorSubmissionId:toId(orderCase.vendorSubmissionId),
    vendorId:toId(orderCase.vendorId),vendorName:orderCase.vendorName || null,
    errorCode:orderCase.errorCode || null, resolvedSource:orderCase.resolvedSource || null,
    orderExternalId:orderCase.orderExternalId || null,sku:orderCase.sku || null,productCode:orderCase.productCode || null,
    shipByDate:orderCase.shipByDate || null, allowedActions:orderCase.allowedActions || [],
    status: orderCase.status || null,
    severity: orderCase.severity || null,
    title: orderCase.title || null,
    description: orderCase.description || null,
    resolutionNote: orderCase.resolutionNote || null,
    cancelReason: orderCase.cancelReason || null,
    createdBy: toId(orderCase.createdBy),
    resolvedBy: toId(orderCase.resolvedBy),
    resolvedAt: orderCase.resolvedAt || null,
    cancelledBy: toId(orderCase.cancelledBy),
    cancelledAt: orderCase.cancelledAt || null,
    createdAt: orderCase.createdAt || null,
    updatedAt: orderCase.updatedAt || null,
  };

  if (includeComments) {
    dto.comments = (orderCase.comments || []).map(toCommentDto);
  }

  return dto;
}

function toPaginatedOrderCaseDto(result) {
  return toPaginatedResponse(result, (orderCase) => toOrderCaseDto(orderCase, { includeComments: false }));
}

module.exports = {
  toOrderCaseDto,
  toPaginatedOrderCaseDto,
};
