jest.mock('../../../src/modules/order/public', () => ({
  getAutoCaseMode: () => 'live', reconcileOrderCase: jest.fn(), ensureOpenOrderCase: jest.fn(),
}));
const order = require('../../../src/modules/order/public');
const { ensureRefundCase } = require('../../../src/modules/finance/services/refundCase');
test('keeps confirmation tied to the refunded item and preserves its returned case id', async () => {
  order.reconcileOrderCase.mockResolvedValue({ caseId: 'case' });
  const refundedAt = new Date('2026-12-15T01:00:00Z');
  const result = await ensureRefundCase({ orderId: 'o', orderItemId: 'i' }, {}, { shopId: 's', refundedAt });
  expect(result.id).toBe('case');
  expect(order.reconcileOrderCase).toHaveBeenCalledWith(expect.objectContaining({
    scopeId: 'i', scopeType: 'ITEM', reasonCode: 'REFUND', state: 'ACTIVE', evidenceAt: refundedAt, shopId: 's',
  }));
  expect(order.ensureOpenOrderCase).not.toHaveBeenCalled();
});
