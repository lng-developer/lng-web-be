const { toFinanceSellerDailyDto } = require('../../../src/modules/report/dtos/report.dto');

test('preserves canceled revenue adjustment without treating unknown data as zero', () => {
  expect(toFinanceSellerDailyDto({ cancelledRevenueAdjustmentAmount: 3580 }).cancelledRevenueAdjustmentAmount).toBe(3580);
  expect(toFinanceSellerDailyDto({}).cancelledRevenueAdjustmentAmount).toBeNull();
});
