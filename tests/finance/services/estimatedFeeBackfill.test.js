const { feeUpdate } = require('../../../tools/scripts/maintenance/backfillEstimatedFeeFivePercent');
const item = { status: 'SHIPPED', price: { itemPriceAmount: 2000, shippingPriceAmount: 0 } };
const snapshot = { feeSource: 'ESTIMATED_15_PERCENT', feeConfidence: 'ESTIMATED', feeAmount: 300,
  customerPaidAmount: 2000, financialStatus: 'ACTIVE', calculationVersion: 2, grossProfitAmount: 650, profitBeforeAdsAmount: 700 };

test('changes only estimated fee and associated known profits', () => {
  expect(feeUpdate(snapshot, item, false)).toEqual({ update: {
    feeAmount: 100, feeSource: 'ESTIMATED_5_PERCENT', grossProfitAmount: 900,
    grossMarginBps: 4500, profitBeforeAdsAmount: 900,
  } });
});

test('keeps missing profits unknown and cancelled estimated fees zero', () => {
  const canceled = { ...snapshot, financialStatus: 'CANCELLED', grossProfitAmount: null, profitBeforeAdsAmount: null };
  expect(feeUpdate(canceled, { ...item, status: 'CANCELLED' }, false)).toEqual({ update: { feeAmount: 0, feeSource: 'ESTIMATED_5_PERCENT' } });
});

test('never changes actual or allocated fees or stale order amounts', () => {
  expect(feeUpdate({ ...snapshot, feeConfidence: 'ACTUAL' }, item, false).reason).toBe('not_estimated_15');
  expect(feeUpdate(snapshot, item, true).reason).toBe('actual_fee_evidence');
  expect(feeUpdate(snapshot, { ...item, price: { itemPriceAmount: 2500 } }, false).reason).toBe('gross_or_fee_mismatch');
});
