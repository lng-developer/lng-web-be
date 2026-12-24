jest.mock('../../src/modules/vendorSubmission/repositories/vendorSubmission.repository', () => ({
  findById: jest.fn(), listCostBundle: jest.fn(),
}));
jest.mock('../../src/modules/vendorSubmission/services/vendorOrderCost.service', () => ({
  persistSubmittedVendorCost: jest.fn(),
}));

const repository = require('../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const { persistSubmittedVendorCost } = require('../../src/modules/vendorSubmission/services/vendorOrderCost.service');
const { reviewVendorRefund } = require('../../src/modules/vendorSubmission/services/vendorRefund.service');

const original = {
  _id: 'submission', orderItemId: 'item', provider: 'TWINKLPRINT', status: 'SUBMITTED', vendorExternalOrderId: 'order',
  payloadSnapshot: { vendorProduct: { vendor: { id: 'vendor' } } },
  vendorCost: { totalAmount: 1110, currency: 'USD', source: 'TWINKLPRINT_ORDER_DETAIL',
    capturedAt: new Date('2026-12-14'), allocation: { vendorOrderId: 'order', orderItemIds: ['item'] } },
};
const auth = { accountId: 'operator' };
const tracking = { provider: 'TWINKLPRINT', vendorExternalOrderId: 'order', vendorOrderStatus: 'Cancel', rawStatus: 'InfoReceived' };
const input = { revision: original.vendorCost.capturedAt.toISOString(), refundAmount: 1110, confirmed: false, reason: 'Vendor cancelled' };

beforeEach(() => {
  jest.clearAllMocks();
  repository.findById.mockResolvedValue(original);
  repository.listCostBundle.mockResolvedValue([original]);
  persistSubmittedVendorCost.mockResolvedValue({ id: 'finance' });
});

test('status refresh is read-only; a cancelled vendor order supports a provisional full refund', async () => {
  expect(await reviewVendorRefund('submission', tracking, null, auth)).toMatchObject({ canAdjust: true, originalAmount: 1110 });
  expect(persistSubmittedVendorCost).not.toHaveBeenCalled();
  await reviewVendorRefund('submission', tracking, input, auth);
  const saved = persistSubmittedVendorCost.mock.calls[0][0];
  expect(saved.vendorCost.totalAmount).toBe(0);
  expect(saved.vendorCost.allocation.cancellationRefundHistory.at(-1)).toMatchObject({ originalAmount: 1110, refundAmount: 1110, confirmed: false });
  expect(saved.previousCost).toBe(original.vendorCost);
});

test('a subsequent confirmed partial refund is based on the original charge', async () => {
  await reviewVendorRefund('submission', tracking, input, auth);
  const first = persistSubmittedVendorCost.mock.calls[0][0].vendorCost;
  repository.findById.mockResolvedValue({ ...original, vendorCost: first });
  await reviewVendorRefund('submission', tracking, { ...input, refundAmount: 800, confirmed: true, revision: first.capturedAt.toISOString() }, auth);
  expect(persistSubmittedVendorCost.mock.calls[1][0].vendorCost).toMatchObject({
    totalAmount: 310, allocation: { cancellationRefundHistory: [
      expect.objectContaining({ refundAmount: 1110 }), expect.objectContaining({ refundAmount: 800, confirmed: true }),
    ] },
  });
});

test.each(['Confirmed', 'Shipping'])('rejects adjustment when remote status is %s', async Status => {
  await expect(reviewVendorRefund('submission', { ...tracking, vendorOrderStatus: Status }, input, auth)).rejects.toThrow('Refresh before saving');
  expect(persistSubmittedVendorCost).not.toHaveBeenCalled();
});

test('rejects stale and bundled adjustments', async () => {
  await expect(reviewVendorRefund('submission', tracking, { ...input, revision: 'stale' }, auth)).rejects.toThrow();
  repository.listCostBundle.mockResolvedValue([original, original]);
  await expect(reviewVendorRefund('submission', tracking, input, auth)).rejects.toThrow();
  expect(persistSubmittedVendorCost).not.toHaveBeenCalled();
});

test.each(['TWINKLPRINT', 'MERCHIZE', 'PRINTWAY', 'MANGOTEE', 'LENFUL', 'MERCHFOX', 'LNG_GROUP', 'BURGERPRINTS', 'BEEFUL'])(
  '%s uses the same refund allocation and finance write',
  async provider => {
    const row = { ...original, provider };
    repository.findById.mockResolvedValue(row);
    repository.listCostBundle.mockResolvedValue([row]);
    const observation = { ...tracking, provider, vendorOrderStatus: 'REFUNDED' };
    await expect(reviewVendorRefund('submission', observation, input, auth)).resolves.toMatchObject({
      provider, canAdjust: true, refundAmount: 1110,
    });
    expect(persistSubmittedVendorCost).toHaveBeenCalledWith(expect.objectContaining({
      provider, vendorCost: expect.objectContaining({ totalAmount: 0, source: 'MANUAL_VENDOR_REFUND' }),
    }));
  },
);

test('a shipping label cancellation alone cannot release vendor cost', async () => {
  const observation = { ...tracking, vendorOrderStatus: '', rawStatus: 'CANCELLED' };
  expect(await reviewVendorRefund('submission', observation, null, auth)).toMatchObject({ canAdjust: false });
  await expect(reviewVendorRefund('submission', observation, input, auth)).rejects.toThrow();
  expect(persistSubmittedVendorCost).not.toHaveBeenCalled();
});
