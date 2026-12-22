function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toShipmentDto(shipment) {
  if (!shipment) return null;
  return {
    id: toId(shipment._id || shipment.id),
    vendorSubmissionId: toId(shipment.vendorSubmissionId),
    orderId: toId(shipment.orderId),
    orderItemId: toId(shipment.orderItemId),
    shopId: toId(shipment.shopId),
    provider: shipment.provider || null,
    externalOrderId: shipment.externalOrderId || null,
    vendorExternalOrderId: shipment.vendorExternalOrderId || null,
    vendorOrderCode: shipment.vendorOrderCode || null,
    vendorOrderReference: shipment.vendorOrderReference || null,
    ...((shipment.provider === 'MANUAL' || shipment.awaitingVendorTracking) && { vendorShipMethod: shipment.vendorShipMethod || null }),
    ...(shipment.awaitingVendorTracking && { awaitingVendorTracking: true }),
    ...(shipment.trackingChanged && { trackingChanged: true }),
    carrier: shipment.carrier || null,
    trackingNumber: shipment.trackingNumber || null,
    trackingUrl: shipment.trackingUrl || null,
    status: shipment.status,
    shippedAt: shipment.shippedAt || null,
    reportedShippedAt: shipment.reportedShippedAt || null,
    vendorShipDate: shipment.vendorShipDate || null,
    deliveredAt: shipment.deliveredAt || null,
    lastCheckedAt: shipment.lastCheckedAt || null,
    note: shipment.note || null,
    createdAt: shipment.createdAt,
    marketplaceConfirmationStatus: shipment.marketplaceConfirmationStatus || 'PENDING',
    marketplaceConfirmedAt: shipment.marketplaceConfirmedAt || null,
    marketplaceSubmissionId: toId(shipment.marketplaceSubmissionId),
    updatedAt: shipment.updatedAt,
  };
}

function toShipmentSummaryDto(shipment) {
  if (!shipment) return null;
  return {
    shipmentId: toId(shipment._id || shipment.id || shipment.shipmentId),
    orderItemId: toId(shipment.orderItemId),
    provider: shipment.provider || null,
    externalOrderId: shipment.externalOrderId || null,
    vendorExternalOrderId: shipment.vendorExternalOrderId || null,
    vendorOrderCode: shipment.vendorOrderCode || null,
    vendorOrderReference: shipment.vendorOrderReference || null,
    carrier: shipment.carrier || null,
    trackingNumber: shipment.trackingNumber || null,
    trackingUrl: shipment.trackingUrl || null,
    status: shipment.status,
    shippedAt: shipment.shippedAt || null,
    vendorShipDate: shipment.vendorShipDate || null,
    deliveredAt: shipment.deliveredAt || null,
    marketplaceConfirmationStatus: shipment.marketplaceConfirmationStatus || 'PENDING',
    marketplaceConfirmedAt: shipment.marketplaceConfirmedAt || null,
    marketplaceSubmissionId: toId(shipment.marketplaceSubmissionId),
    note: shipment.note || null,
  };
}

function toFulfillmentShipmentTableDto(shipment, parsed) {
  const { id, shopId, orderItemId, vendorSubmissionId, provider, vendorExternalOrderId,
    carrier, trackingNumber, status, lastCheckedAt, marketplaceConfirmationStatus } = toShipmentDto(shipment);
  const includeTrackingDetails = provider === 'MANUAL' || shipment.awaitingVendorTracking || shipment.trackingChanged;
  const pendingLabel = status === 'TRACKING_PENDING' && !trackingNumber && vendorSubmissionId && vendorExternalOrderId
    && ['PENDING', 'FAILED'].includes(marketplaceConfirmationStatus);
  return { id, shopId, orderItemId, vendorSubmissionId, provider, vendorExternalOrderId,
    carrier, trackingNumber, status, lastCheckedAt,
    ...(parsed && { amazonPreview: {
      trackingNumber: parsed.trackingNumber || null,
      carrierCode: parsed.carrierCode || null,
      shipMethod: parsed.shipMethod || null,
      shipDate: parsed.shipDate || parsed.previewDate || null,
      ...(parsed.shipDateEstimated && { shipDateEstimated: true }),
    } }),
    ...(shipment.awaitingVendorTracking && { awaitingVendorTracking: true }),
    ...(shipment.trackingChanged && { trackingChanged: true }),
    ...((includeTrackingDetails || (status === 'TRACKING_PENDING' && shipment.marketplaceConfirmationStatus))
      && { marketplaceConfirmationStatus }),
    ...((includeTrackingDetails || pendingLabel) && { updatedAt: shipment.updatedAt }),
    ...(includeTrackingDetails && {
      vendorShipMethod: shipment.vendorShipMethod || null,
      vendorShipDate: shipment.vendorShipDate || null,
    }) };
}

function toManualCandidateDto(shipment, submission) {
  const { id, shopId, orderItemId, externalOrderId, vendorExternalOrderId, status, trackingNumber, updatedAt } = toShipmentDto(shipment);
  return {
    id, shopId, orderItemId, externalOrderId, vendorExternalOrderId, status, trackingNumber, updatedAt,
    provider: shipment.provider,
    vendorId: submission?.vendorId || null, vendorName: submission?.vendorName || null, sku: submission?.sku || null,
  };
}

function toPaginatedResponse(result = {}) {
  return {
    ...(result.batchMatched && { batchMatched: result.batchMatched }),
    items: (result.items || []).map(toShipmentDto),
    pagination: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
  };
}

function toWebhookLogDto(log) {
  if (!log) return null;
  return {
    id: toId(log._id || log.id),
    provider: log.provider || null,
    outcome: log.outcome || null,
    httpStatus: log.httpStatus ?? null,
    message: log.message || '',
    vendorSubmissionId: toId(log.vendorSubmissionId),
    orderItemId: toId(log.orderItemId),
    trackingNumber: log.trackingNumber || null,
    carrier: log.carrier || null,
    vendorStatus: log.vendorStatus || null,
    payloadHash: log.payloadHash || null,
    request: log.request || {},
    result: log.result || null,
    createdAt: log.createdAt,
  };
}

function toWebhookLogPageDto(result = {}) {
  return {
    items: (result.items || []).map(toWebhookLogDto),
    pagination: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
  };
}

module.exports = {
  toManualCandidateDto,
  toId,
  toPaginatedResponse,
  toShipmentDto,
  toShipmentSummaryDto,
  toFulfillmentShipmentTableDto,
  toWebhookLogDto,
  toWebhookLogPageDto,
};
