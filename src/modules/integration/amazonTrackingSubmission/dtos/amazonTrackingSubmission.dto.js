function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toReportReceiptDto(submission) {
  return { status: 'REPORT_RECEIVED', amazonBatchId: submission.amazonBatchId };
}

function toSubmissionDto(sub) {
  if (!sub) return null;
  return {
    id: toId(sub._id || sub.id),
    shopId: toId(sub.shopId),
    agentId: toId(sub.agentId),
    commandId: toId(sub.commandId),
    shipmentIds: (sub.shipmentIds || []).map(toId),
    filename: sub.filename,
    rowCount: sub.rowCount,
    checksum: sub.checksum,
    status: sub.status,
    manualStatus: sub.manualStatus || null,
    amazonBatchId: sub.amazonBatchId || null,
    result: sub.result || { importedCount: 0, failedCount: 0, diagnostics: [] },
    submittedAt: sub.submittedAt || null,
    completedAt: sub.completedAt || null,
    errorMessage: sub.errorMessage || null,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
  };
}

function toSubmissionDetailDto(sub) {
  if (!sub) return null;
  return {
    ...toSubmissionDto(sub),
    tsv: sub.tsv,
    rows: (sub.rows || []).map((row) => ({
      shipmentId: toId(row.shipmentId),
      orderId: toId(row.orderId),
      externalOrderId: row.externalOrderId,
      externalItemId: row.externalItemId || null,
      quantity: row.quantity !== undefined && row.quantity !== null ? String(row.quantity) : null,
      shipDate: row.shipDate,
      carrier: row.carrier || null,
      carrierCode: row.carrierCode,
      carrierName: row.carrierName || null,
      trackingNumber: row.trackingNumber,
      shipMethod: row.shipMethod,
      trackingFallbackApplied: row.trackingFallbackApplied === true,
    })),
  };
}

function toPreviewDto(data) {
  if (!data) return null;
  return {
    items: (data.items || []).map((r) => ({
      key: r.key || `${r.externalOrderId}__${r.trackingNumber || ''}__${toId(r.shipmentId)}`,
      shipmentId: toId(r.shipmentId),
      orderId: toId(r.orderId),
      orderItemId: toId(r.orderItemId),
      shipmentIds: (r.shipmentIds || []).map(toId),
      externalOrderId: r.externalOrderId || '',
      externalItemId: r.externalItemId || '',
      quantity: r.quantity !== undefined && r.quantity !== null && r.quantity !== '' ? String(r.quantity) : '',
      shipDate: r.shipDate || '',
      shipDateEstimated: r.shipDateEstimated === true,
      shipByDate: r.shipByDate || null,
      carrier: r.carrier || '',
      carrierCode: r.carrierCode || '',
      carrierName: r.carrierName || '',
      trackingNumber: r.trackingNumber || '',
      shipMethod: r.shipMethod || '',
      trackingFallbackApplied: r.trackingFallbackApplied === true,
      itemCount: r.itemCount || 1,
      marketplaceConfirmationStatus: r.marketplaceConfirmationStatus || 'PENDING',
      marketplaceConfirmedAt: r.marketplaceConfirmedAt || null,
      isReady: r.isReady !== false,
      issues: r.issues || [],
    })),
    tsv: data.tsv || '',
    rowCount: data.rowCount || 0,
    ...(data.total !== undefined ? { total: data.total, counts: data.counts } : {}),
    summary: data.summary || {
      totalOrders: 0,
      totalShipments: 0,
      readyOrders: 0,
      readyShipments: 0,
      confirmedOrders: 0,
      pendingOrders: 0,
    },
  };
}

function toTrackingOrdersDto({ items, total, counts, batchMatched }, previewById) {
  return {
    ...(batchMatched && { batchMatched }),
    items: items.map(order => ({
      key: order._id.external ? `order:${order._id.external}` : `shipment:${toId(order._id.local)}`,
      externalOrderId: order.externalOrderId || '',
      shipByDate: order.shipByDate || null,
      shipments: order.shipments.map(row => {
        const id = toId(row._id);
        const preview = previewById?.get(id);
        return {
          id,
          trackingNumber: row.trackingNumber,
          ...(row.trackingChanged && { trackingChanged: true }),
          carrier: row.carrier || '',
          shippedAt: row.reportedShippedAt || row.vendorShipDate || row.shippedAt || null,
          status: ['CONFIRMED', 'SUBMITTED', 'FAILED'].includes(row.marketplaceConfirmationStatus)
            ? row.marketplaceConfirmationStatus : 'PENDING',
          ...(preview && { amazonPreview: {
            externalOrderId: preview.externalOrderId,
            trackingNumber: preview.trackingNumber,
            carrierCode: preview.carrierCode,
            shipDate: preview.shipDate,
            ...(preview.shipDateEstimated && { shipDateEstimated: true }),
            ...(preview.canConfirmShipDate && { canConfirmShipDate: true }),
            shipMethod: preview.shipMethod,
            isReady: preview.isReady,
            issues: preview.issues,
          } }),
        };
      }),
    })),
    total,
    counts: { all: counts.all, pending: counts.pending, confirmed: counts.confirmed },
  };
}

function toLeasedPayloadDto(sub) {
  if (!sub) return null;
  return {
    submissionId: toId(sub._id || sub.id),
    filename: sub.filename,
    tsv: sub.tsv,
    rowCount: sub.rowCount,
    checksum: sub.checksum,
  };
}

function toCommandTrackingResultDto(sub, { importedCount, failedCount, issues, rows, outcomes }) {
  return {
    batchId: sub.amazonBatchId || null,
    status: sub.status,
    rowCount: sub.rowCount,
    importedCount,
    failedCount,
    issues,
    rows: rows.map((row, index) => ({
      orderId: row.externalOrderId,
      itemId: row.externalItemId || null,
      trackingNumber: row.trackingNumber,
      carrier: row.carrierName || row.carrierCode || null,
      ...outcomes[index],
    })),
  };
}

module.exports = {
  toReportReceiptDto,
  toSubmissionDto,
  toSubmissionDetailDto,
  toLeasedPayloadDto,
  toPreviewDto,
  toTrackingOrdersDto,
  toCommandTrackingResultDto,
};
