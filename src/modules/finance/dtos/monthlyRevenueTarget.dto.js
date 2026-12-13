function toMonthlyRevenueTargetDto(month, { target, canEdit }) {
  return { month, targetAmount: target?.targetAmount ?? null, canEdit };
}

module.exports = { toMonthlyRevenueTargetDto };
