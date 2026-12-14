function profitStages(row, adSpendAmount = null, complete = true) {
  const before = row.profitBeforeAdsAmount ?? row.grossProfitAmount ?? null;
  const after = before === null || adSpendAmount === null || !complete ? null : before - adSpendAmount;
  return {
    profitBeforeAdsAmount: before,
    profitAfterAdsAmount: after,
    profitAfterOperatingCostsAmount: after === null || row.operatingCostCoverage === 'MISSING' ? null : after - (row.operatingCostAmount || 0),
    adsCoverage: adSpendAmount === null ? 'MISSING' : complete ? 'RECORDED' : 'PARTIAL',
  };
}

function salesReportProfit(row, assumeZero = false) {
  const missingSnapshots = row.missingSnapshotCount || 0;
  const hasFinance = !row.itemCount || row.itemCount > missingSnapshots;
  const refundAndCancelAmount = hasFinance
    ? (row.refundAmount ?? 0) + (row.cancelledRevenueAdjustmentAmount ?? 0)
    : null;
  const totalCostAmount = hasFinance
    ? row.totalCostAmount ?? (row.costedItemCount > 0 ? row.partialCostAmount ?? null : null)
    : null;
  const refundAndCancelMissing = missingSnapshots > 0 ? 'snapshot'
    : row.cancelledRevenueAdjustmentAmount == null ? 'data' : null;
  const profit1MissingInputs = [
    refundAndCancelMissing,
    row.totalCostAmount == null || row.missingCostCount > 0 ? 'cost' : null,
  ].filter(Boolean);
  const profit1Amount = (hasFinance && totalCostAmount != null) || assumeZero
    ? (row.revenueAmount ?? 0) - (refundAndCancelAmount ?? 0) - (row.discountAmount ?? 0)
      - (hasFinance ? row.marketplaceFeeAmount ?? 0 : 0) - (totalCostAmount ?? 0)
    : null;
  const adSpend = ['RECORDED', 'PARTIAL'].includes(row.adsCoverage) ? row.adSpendAmount ?? null : null;
  const operatingCost = row.operatingCostCoverage === 'RECORDED'
    ? row.operatingCostAmount ?? null
    : row.operatingCostByDate?.[row.date] ?? null;
  const profit2MissingInputs = [
    ...profit1MissingInputs,
    adSpend == null || row.adsCoverage === 'PARTIAL' ? 'ads' : null,
    operatingCost == null ? 'opcost' : null,
  ].filter(Boolean);
  const profit2Amount = profit1Amount != null && (adSpend != null || operatingCost != null || assumeZero)
    ? profit1Amount - (adSpend ?? 0) - (operatingCost ?? 0)
    : null;
  return {
    refundAndCancelAmount, refundAndCancelMissing, totalCostAmount,
    profit1Amount, profit1MissingInputs, profit2Amount, profit2MissingInputs,
  };
}

module.exports = { profitStages, salesReportProfit };
