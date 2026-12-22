const { calendarDate, statementDate, isPostedDateOnly } = require('../importDates');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toImportBatchDto(batch) {
  if (!batch) return null;
  return {
    id: toId(batch._id || batch.id),
    sourceType: batch.sourceType,
    originalFilename: batch.originalFilename,
    contentHash: batch.contentHash || null,
    sourceRef: batch.sourceRef,
    dryRun: batch.dryRun,
    shopId: toId(batch.shopId),
    salesChannelCode: batch.salesChannelCode,
    marketplaceCode: batch.marketplaceCode,
    importedBy: toId(batch.importedBy),
    status: batch.status,
    processedRows: batch.processedRows,
    validRows: batch.validRows,
    skippedRows: batch.skippedRows,
    unlinkedRows: batch.unlinkedRows,
    refundReviewRows: batch.refundReviewRows || [],
    upserted: batch.upserted || {},
    errorCount: batch.errorCount,
    errors: batch.errors || [],
    recalculationStatus: batch.recalculationStatus || 'NOT_REQUIRED',
    recalculationTotal: batch.recalculationTotal || 0,
    recalculationCompleted: batch.recalculationCompleted || 0,
    recalculationFailed: batch.recalculationFailed || 0,
    recalculationErrors: batch.recalculationErrors || [],
    finishedAt: batch.finishedAt || null,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

function toImportedDataDto(row) {
  if (!row) return null;
  const { _id, __v, rawReference, ...data } = row;
  const raw = rawReference?.raw;
  if (data.postedAt && isPostedDateOnly(rawReference)) data.postedDate = data.postedAt.toISOString().slice(0, 10);
  if (data.depositAt && calendarDate.test(raw?.['deposit-date'])) data.depositDate = data.depositAt.toISOString().slice(0, 10);
  if (data.periodStartAt && statementDate.test(raw?.['settlement-start-date'])) data.periodStartDate = data.periodStartAt.toISOString().slice(0, 10);
  if (data.periodEndAt && statementDate.test(raw?.['settlement-end-date'])) data.periodEndDate = data.periodEndAt.toISOString().slice(0, 10);
  return { id: toId(_id || row.id), ...data };
}

function toPaginatedImportResponse(result = {}, itemMapper) {
  return {
    items: (result.items || []).map(itemMapper),
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
}

module.exports = {
  toImportBatchDto,
  toImportedDataDto,
  toPaginatedImportResponse,
};
