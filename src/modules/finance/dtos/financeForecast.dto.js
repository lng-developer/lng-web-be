function toForecastItemDto(row) {
  return {
    id: row.id,
    ...(row.refundConflictId && { refundConflictId: row.refundConflictId, canResolveRefund: row.canResolveRefund }),
    shopId: String(row.shopId),
    marketplaceCode: row.marketplaceCode,
    currency: row.currency,
    externalOrderId: row.externalOrderId || null,
    transactionType: row.transactionType || null,
    amount: row.amount,
    postedAt: row.postedAt || null,
    expectedReleaseAt: row.expectedReleaseAt || null,
    releaseDate: row.releaseDate,
    deferralReason: row.deferralReason || null,
    bucket: row.bucket,
    reason: row.reason || null,
    sourceRef: row.sourceRef || null,
    batchId: row.batchId ? String(row.batchId) : null,
    lastSeenAt: row.lastSeenAt || null,
    releasedCount: row.candidates.length,
    releasedCandidates: row.candidates.map(candidate => ({
      postedAt: candidate.postedAt || null,
      amount: candidate.amount,
      sourceRef: candidate.sourceRef || null,
      batchId: candidate.importBatchId ? String(candidate.importBatchId) : null,
    })),
    settlementIds: row.settlementIds || [],
    ...(row.children && { children: row.children.map(toForecastItemDto) }),
  };
}

function toForecastShopDto(source, summary) {
  return {
    ...summary,
    shopId: String(source.shopId),
    marketplaceCode: source.marketplaceCode,
    status: source.status,
    sourceReason: source.reason || null,
    batchId: source.batchId ? String(source.batchId) : null,
    sourceRef: source.sourceRef || null,
    syncedAt: source.syncedAt || null,
    dateTo: source.dateTo || null,
    deferredDateFrom: source.deferredDateFrom || null,
  };
}

module.exports = { toForecastItemDto, toForecastShopDto };
