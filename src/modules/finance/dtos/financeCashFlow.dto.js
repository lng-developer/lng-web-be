function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toCashFlowItemDto(row = {}) {
  return {
    id: toId(row._id || row.id),
    occurredAt: row.occurredAt || null,
    ...(row.occurredDate && { occurredDate: row.occurredDate }),
    sourceKind: row.sourceKind,
    transactionType: row.transactionType || null,
    transactionStatus: row.transactionStatus || null,
    expectedReleaseAt: row.expectedReleaseAt || null,
    deferralReason: row.deferralReason || null,
    amount: row.amount || 0,
    ...(row.lineCount !== undefined && { lineCount: row.lineCount }),
    ...(row.feeAmount !== undefined && { feeAmount: row.feeAmount }),
    ...(row.refundAmount !== undefined && { refundAmount: row.refundAmount }),
    currency: row.currency || 'USD',
    reconciliationStatus: row.reconciliationStatus,
    orderId: toId(row.orderId),
    orderItemId: toId(row.orderItemId),
    externalOrderId: row.externalOrderId || null,
    settlementId: row.settlementId || null,
    settlementRecordId: toId(row.settlementRecordId),
    sourceRef: row.sourceRef || null,
    importBatchId: toId(row.importBatchId),
    reason: row.reason || null,
    ...(Array.isArray(row.children) && row.children.length > 1
      ? { children: row.children.map(toCashFlowItemDto) }
      : {}),
  };
}

function toDailyTransactionDto(row = {}) {
  return {
    currency: row.currency || 'USD',
    date: row.date,
    deferredOrderAmount: row.deferredOrderAmount || 0,
    deferredRefundAmount: row.deferredRefundAmount || 0,
    deferredNetAmount: row.deferredNetAmount || 0,
    deferredCount: row.deferredCount || 0,
    releasedOrderAmount: row.releasedOrderAmount || 0,
    releasedRefundAmount: row.releasedRefundAmount || 0,
    releasedAdsAmount: row.releasedAdsAmount || 0,
    releasedNetAmount: row.releasedNetAmount || 0,
    releasedCount: row.releasedCount || 0,
  };
}

function toDailySettlementActivityDto(row = {}) {
  return {
    currency: row.currency || 'USD',
    date: row.date,
    orderNetAmount: row.orderNetAmount || 0,
    refundAmount: row.refundAmount || 0,
    chargebackAmount: row.chargebackAmount || 0,
    adsAmount: row.adsAmount || 0,
    otherAmount: row.otherAmount || 0,
    netAmount: row.netAmount || 0,
    lineCount: row.lineCount || 0,
  };
}

function toPayoutByDepositDateDto(row = {}) {
  return {
    currency: row.currency || 'USD',
    date: row.date,
    settlementCount: row.settlementCount || 0,
    payoutAmount: row.payoutAmount || 0,
    reconciledAmount: row.reconciledAmount || 0,
    openAmount: row.openAmount || 0,
    varianceCount: row.varianceCount || 0,
  };
}

function toReleaseScheduleDayDto(row = {}) {
  return {
    currency: row.currency || 'USD',
    date: row.date,
    deferredOrderAmount: row.deferredOrderAmount || 0,
    deferredRefundAmount: row.deferredRefundAmount || 0,
    deferredNetAmount: row.deferredNetAmount || 0,
    txCount: row.txCount || 0,
  };
}

function toCashFlowDto(result = {}) {
  return {
    summaryByCurrency: (result.summaryByCurrency || []).map((summary) => ({
      currency: summary.currency || 'USD',
      transactionNetAmount: summary.transactionNetAmount || 0,
      deferredOrderAmount: summary.deferredOrderAmount || 0,
      deferredRefundAmount: summary.deferredRefundAmount || 0,
      deferredNetAmount: summary.deferredNetAmount || 0,
      deferredCount: summary.deferredCount || 0,
      releasedOrderAmount: summary.releasedOrderAmount || 0,
      releasedRefundAmount: summary.releasedRefundAmount || 0,
      releasedAdsAmount: summary.releasedAdsAmount || 0,
      releasedNetAmount: summary.releasedNetAmount || 0,
      releasedCount: summary.releasedCount || 0,
      feeAmount: summary.feeAmount || 0,
      settlementPayoutAmount: summary.settlementPayoutAmount || 0,
      settlementCount: summary.settlementCount || 0,
      settlementPrincipalAmount: summary.settlementPrincipalAmount || 0,
      settlementShippingAmount: summary.settlementShippingAmount || 0,
      settlementItemFeesAmount: summary.settlementItemFeesAmount || 0,
      settlementOrderNetAmount: summary.settlementOrderNetAmount || 0,
      settlementRefundAmount: summary.settlementRefundAmount || 0,
      settlementChargebackAmount: summary.settlementChargebackAmount || 0,
      settlementAdsAmount: summary.settlementAdsAmount || 0,
      settlementOtherAmount: summary.settlementOtherAmount || 0,
      unlinkedCount: summary.unlinkedCount || 0,
      needsReviewCount: summary.needsReviewCount || 0,
      payoutVarianceCount: summary.payoutVarianceCount || 0,
    })),
    dailyTransactions: (result.dailyTransactions || []).map(toDailyTransactionDto),
    dailySettlementActivity: (result.dailySettlementActivity || []).map(toDailySettlementActivityDto),
    payoutByDepositDate: (result.payoutByDepositDate || []).map(toPayoutByDepositDateDto),
    releaseScheduleByDate: (result.releaseScheduleByDate || []).map(toReleaseScheduleDayDto),
    importErrorCount: result.importErrorCount || 0,
    items: (result.items || []).map(toCashFlowItemDto),
    pagination: result.pagination || { total: 0, page: 1, limit: 20 },
  };
}

module.exports = { toCashFlowDto, toCashFlowItemDto };
