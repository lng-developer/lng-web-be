const { vendorSubmissionStatuses } = require('../constants/vendorSubmission.constants');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function firstValue(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '') || null;
}

const UNSAFE_KEYS = new Set([
  'localPath',
  'path',
  'absolutePath',
  'providerSecret',
  'apiSecret',
  'apiKey',
  'secret',
  'token',
  'signedUrl',
  'sourceUrl',
  'storagePath',
]);

function stripUnsafe(value) {
  if (Array.isArray(value)) return value.map(stripUnsafe);
  if (!value || typeof value !== 'object') return value;

  return Object.entries(value).reduce((result, [key, entry]) => {
    if (UNSAFE_KEYS.has(key)) return result;
    result[key] = stripUnsafe(entry);
    return result;
  }, {});
}

function toVendorCostDto(cost) {
  if (!cost?.allocation?.cancellationRefundHistory) return cost || null;
  const { cancellationRefundHistory, ...allocation } = cost.allocation;
  const latest = cancellationRefundHistory.at(-1);
  if (latest) {
    const { confirmed, originalAmount, refundAmount } = latest;
    allocation.cancellationRefundHistory = [{ confirmed, originalAmount, refundAmount }];
  }
  return { ...cost, allocation };
}

function toVendorSubmissionDto(submission, { detail = false } = {}) {
  if (!submission) return null;
  const snapshot = submission.payloadSnapshot || {};
  const orderItem = snapshot.orderItem || snapshot.orderItemSnapshot || {};
  const listing = snapshot.listing || snapshot.listingSnapshot || {};
  const vendorProduct = snapshot.vendorProduct || {};
  const vendorCostCenter = snapshot.vendorCostCenter || {};
  const vendor = vendorProduct.vendor || {};
  const dto = {
    id: toId(submission._id || submission.id),
    productionTaskId: toId(submission.productionTaskId),
    orderId: toId(submission.orderId),
    orderItemId: toId(submission.orderItemId),
    shopId: toId(submission.shopId),
    fulfillmentPlanId: toId(submission.fulfillmentPlanId),
    vendorProductId: toId(submission.vendorProductId),
    vendorId: toId(vendor.id || vendor._id),
    vendorCostCenterId: toId(submission.vendorCostCenterId),
    status: submission.status,
    provider: submission.provider || (vendor.code === 'BEEFUL' || vendor.providerKey === 'BEEFUL' ? 'BEEFUL' : null),
    submitClaimedAt: submission.submitClaimedAt || null,
    submitAttemptCount: submission.submitAttemptCount || 0,
    vendorExternalOrderId: submission.vendorExternalOrderId || null,
    vendorOrderCode: submission.vendorOrderCode || null,
    vendorOrderReference: submission.provider === 'MERCHIZE'
      ? firstValue(snapshot.merchizeExternalOrderId, snapshot.vendorClientOrderId, snapshot.orderSnapshot?.externalOrderId, orderItem.externalOrderId)
      : null,
    vendorCost: toVendorCostDto(submission.vendorCost),
    externalOrderId: firstValue(orderItem.externalOrderId, snapshot.externalOrderId),
    listingTitle: firstValue(listing.title, orderItem.title),
    sku: firstValue(orderItem.sku, listing.sku),
    vendorName: firstValue(vendor.name, vendorProduct.vendorName),
    vendorProductName: firstValue(vendorProduct.name, vendorProduct.code),
    costCenterCode: firstValue(vendorCostCenter.code, vendorCostCenter.sku),
    submittedBy: toId(submission.submittedBy),
    submittedAt: submission.submittedAt || null,
    failedBy: toId(submission.failedBy),
    failedAt: submission.failedAt || null,
    failureReason: submission.failureReason || null,
    cancelledBy: toId(submission.cancelledBy),
    cancelledAt: submission.cancelledAt || null,
    cancelReason: submission.cancelReason || null,
  };

  const amount = submission.submittedResponse?.awaitingPaymentAmount;
  if (dto.provider === 'TWINKLPRINT' && dto.status === vendorSubmissionStatuses.SUBMITTED
    && dto.vendorExternalOrderId && submission.vendorCost?.totalAmount == null
    && Number.isSafeInteger(amount) && amount > 0) dto.awaitingPaymentAmount = amount;

  if (detail) {
    dto.payloadSnapshot = stripUnsafe(submission.payloadSnapshot || {});
    dto.submittedResponse = stripUnsafe(submission.submittedResponse || null);
    dto.statusHistory = (submission.statusHistory || []).map((entry) => ({
      status: entry.status,
      actorId: toId(entry.actorId),
      reason: entry.reason || null,
      at: entry.at || null,
    }));
    dto.createdAt = submission.createdAt;
    dto.updatedAt = submission.updatedAt;
  }

  return dto;
}

function publicFailureDetail(value, { field, sku } = {}) {
  if (typeof value !== 'string') return null;
  const message = value.replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]').trim().slice(0, 300);
  if (!message) return null;
  const safeSku = typeof sku === 'string' && /^[\w.-]{1,100}$/.test(sku.trim()) ? sku.trim() : null;
  const safeField = typeof field === 'string' && /^[a-z_][\w.[\]-]{0,99}$/i.test(field) ? field : null;
  return { sku: safeSku, message, ...(safeField ? { field: safeField } : {}) };
}

function toFulfillmentSubmissionDto(submission) {
  const dto = toVendorSubmissionDto(submission);
  const response = submission?.submittedResponse;
  if (!response || ![vendorSubmissionStatuses.FAILED, vendorSubmissionStatuses.NEEDS_REVIEW].includes(dto.status)) return dto;

  let failureDetails = [];
  if (submission.provider === 'BURGERPRINTS' && Array.isArray(response.errors)) {
    failureDetails = response.errors.slice(0, 10)
      .map((entry) => publicFailureDetail(entry?.error, { sku: entry?.catalog_sku })).filter(Boolean);
  } else if (submission.provider === 'MANGOTEE' && Array.isArray(response.data?.errors)) {
    failureDetails = response.data.errors.slice(0, 10)
      .map((entry) => publicFailureDetail(entry?.message, { field: entry?.field })).filter(Boolean);
  }

  if (!failureDetails.length && ['MANGOTEE', 'PRINTWAY', 'TWINKLPRINT'].includes(submission.provider)) {
    const detail = publicFailureDetail(response.message);
    if (detail) failureDetails.push(detail);
  }
  return failureDetails.length ? { ...dto, failureDetails } : dto;
}

function toManualTrackingDetailsDto(submission) {
  const { id, vendorName, vendorId, sku, shopId, orderItemId, status, provider, orderId, vendorExternalOrderId } = toVendorSubmissionDto(submission);
  const details = { id, vendorName, vendorId, sku, shopId, orderItemId, status, provider };
  if (provider === 'MANUAL') return details;
  const snapshot = submission.payloadSnapshot;
  return {
    ...details, orderId, vendorExternalOrderId,
    payloadSnapshot: {
      externalOrderId: snapshot?.orderItem?.externalOrderId || snapshot?.orderItemSnapshot?.externalOrderId || snapshot?.externalOrderId,
      vendorClientOrderId: snapshot?.vendorClientOrderId,
      fulfillQty: snapshot?.fulfillQty ?? snapshot?.orderItem?.quantity,
    },
  };
}

function toFulfillmentSubmissionTableDto(submission, manualVendorIds) {
  const {
    id, status, provider, vendorName, vendorExternalOrderId, vendorOrderCode, submittedAt, failureReason, failureDetails, awaitingPaymentAmount,
    sku, vendorId, orderItemId,
  } = toFulfillmentSubmissionDto(submission);
  const manual = (status === vendorSubmissionStatuses.SUBMITTED && provider === 'MANUAL')
    || (status === vendorSubmissionStatuses.READY && (!provider || provider === 'MANUAL') && manualVendorIds?.has(vendorId));
  return {
    id, orderItemId, sku, status, provider, vendorId, vendorName, vendorExternalOrderId, vendorOrderCode, submittedAt, failureReason,
    ...(manual && { manual }),
    ...(failureDetails && { failureDetails }),
    ...(awaitingPaymentAmount && { awaitingPaymentAmount }),
  };
}

function toPayloadPreviewDto(snapshot = {}, auth, shopId) {
  if (auth?.actionRbac && !require('../../auth/public').canAction(auth, 'ORDERS:READ_PII',
    { scopeType: 'shop', scopeId: toId(shopId) })) {
    const { vendorClientOrderId, fulfillQty, externalOrderId, provider } = snapshot;
    return { vendorClientOrderId, fulfillQty, externalOrderId, provider };
  }
  return stripUnsafe(snapshot);
}

function toPaginatedResponse(result) {
  return {
    ...(result.batchMatched && { batchMatched: result.batchMatched }),
    items: (result.items || []).map((item) => toVendorSubmissionDto(item)),
    pagination: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
  };
}

function toActionResponse(data, auth) {
  if (!auth?.actionRbac || !data) return data;
  const { payloadSnapshot, submittedResponse, ...safe } = data;
  if (payloadSnapshot && require('../../auth/public').canAction(auth, 'VENDOR_SUBMISSIONS:PREVIEW_PAYLOAD',
    { scopeType: 'shop', scopeId: data.shopId })) {
    safe.payloadSnapshot = toPayloadPreviewDto(payloadSnapshot, auth, data.shopId);
  }
  return safe;
}

module.exports = {
  toActionResponse,
  publicFailureDetail,
  stripUnsafe,
  toFulfillmentSubmissionDto,
  toFulfillmentSubmissionTableDto,
  toManualTrackingDetailsDto,
  toId,
  toPaginatedResponse,
  toPayloadPreviewDto,
  toVendorSubmissionDto,
};
