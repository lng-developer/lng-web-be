const { getOrderCaseSignals } = require('../../../src/modules/order/services/otherCaseSignals');
const now = new Date('2026-12-15T00:00:00Z');
const order = { _id: 'o', shopId: 's', salesChannelCode: 'ETSY', shippingAddress: { countryCode: 'US' },
  externalData: { addressValidation: { checkedAt: now } } };

test('a warning replaces the API failure in the same batch, neither a skipped nor unchecked address clears it', () => {
  const rows = getOrderCaseSignals({ ...order, addressValidationStatus: 'WARNING' }, [], { now });
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ reasonCode: 'ADDRESS_WARNING', state: 'ACTIVE', evidenceAt: now }),
    expect.objectContaining({ reasonCode: 'ADDRESS_API_FAILED', state: 'CLEARED' }),
    expect.objectContaining({ reasonCode: 'ADDRESS_INVALID', state: 'CLEARED' }),
  ]));
  expect(getOrderCaseSignals({ ...order, addressValidationStatus: 'NOT_CHECKED' }, [], { now })).toEqual([]);
  expect(getOrderCaseSignals({ ...order, addressValidationStatus: 'VALID', shippingAddress: { countryCode: 'CA' } }, [], { now })).toEqual([]);
});

test('keeps manual refund review on a cancelled order without reactivating address blockers', () => {
  expect(getOrderCaseSignals({ ...order, status: 'CANCELLED', externalStatus: 'PARTIALLY_REFUNDED',
    addressValidationStatus: 'INVALID' }, [], { now })).toEqual([
    expect.objectContaining({ reasonCode: 'REFUND', state: 'ACTIVE', scopeType: 'ORDER' }),
  ]);
});
