const { toFinanceOrderProfitabilityDto } = require('../../../src/modules/report/dtos/report.dto');

test.each([['ACTUAL'], ['ESTIMATED'], ['ALLOCATED'], ['ACTUAL', 'ESTIMATED']])('preserves fee evidence %s', (...sources) => {
  expect(toFinanceOrderProfitabilityDto({ feeConfidences: sources }).feeConfidences).toEqual(sources);
});
test('does not infer actual fees when evidence is absent', () => {
  expect(toFinanceOrderProfitabilityDto({ marketplaceFeeAmount: 0 }).feeConfidences).toEqual(['UNKNOWN']);
});
