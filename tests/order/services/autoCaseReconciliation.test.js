jest.mock('../../../src/modules/order/repositories/autoCaseScan.repository', () => ({ listOrderIds: jest.fn(), listUnrecovered: jest.fn().mockResolvedValue([]) }));
jest.mock('../../../src/modules/order/repositories/orderCase.repository', () => ({ listOpenByOrder: jest.fn() }));
jest.mock('../../../src/modules/order/services/autoCase.service', () => ({
  getTrackingCaseContext: jest.fn(), reconcileOrderCases: jest.fn(),
}));
jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  listCaseSubmissions: jest.fn(), getVendorCaseSignals: jest.fn(),
}));
jest.mock('../../../src/modules/shipment/public', () => ({ getTrackingCaseSignals: jest.fn() }));
jest.mock('../../../src/modules/order/services/orderOperationAudit.service', () => ({
  withOrderOperation: jest.fn(fn => fn('session')),
}));
jest.mock('../../../src/shared/utils/distributedLock', () => ({
  acquireLock: jest.fn(), releaseLock: jest.fn(),
}));
const repository = require('../../../src/modules/order/repositories/autoCaseScan.repository');
const cases = require('../../../src/modules/order/repositories/orderCase.repository');
const core = require('../../../src/modules/order/services/autoCase.service');
const vendor = require('../../../src/modules/vendorSubmission/public');
const shipment = require('../../../src/modules/shipment/public');
const { acquireLock } = require('../../../src/shared/utils/distributedLock');
const { withOrderOperation } = require('../../../src/modules/order/services/orderOperationAudit.service');
const scan = require('../../../src/modules/order/services/autoCaseReconciliation.service');
const env = process.env;
const now = new Date('2026-12-15T12:00:00Z');

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...env, AUTO_CASE_MODE: 'live', AUTO_CASE_SHOP_IDS: 'h' };
  acquireLock.mockResolvedValue('fallback-local-lock');
  repository.listOrderIds.mockResolvedValue([{ _id: 'a' }, { _id: 'b' }, { _id: 'c' }]);
  core.getTrackingCaseContext.mockImplementation(async id => ({
    order: { _id: id, shopId: 'h', addressValidationStatus: 'INVALID', shippingAddress: { countryCode: 'US' } }, items: [],
  }));
  core.reconcileOrderCases.mockImplementation(async signals => signals.map(s => ({ effect: s.state === 'ACTIVE' ? 'OPENED' : 'UNCHANGED' })));
  vendor.listCaseSubmissions.mockResolvedValue([]);
  vendor.getVendorCaseSignals.mockReturnValue([]);
  shipment.getTrackingCaseSignals.mockResolvedValue([]);
  cases.listOpenByOrder.mockResolvedValue([]);
  repository.listUnrecovered.mockResolvedValue([]);
});
afterEach(async () => {
  process.env = env;
  await scan.stopAutoCaseScheduler();
  jest.useRealTimers();
});

test('shadow evaluation returns a resumable page without a transaction or notifications', async () => {
  const page = await scan.runAutoCaseScan({ mode: 'shadow', shopId: 'h', limit: 2, now });
  expect(page.nextCursor).toBe('b');
  expect(page.counts.wouldOpen).toBe(2);
  expect(withOrderOperation).not.toHaveBeenCalled();
  expect(core.reconcileOrderCases).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ mode: 'shadow' }));
  repository.listOrderIds.mockResolvedValue([{ _id: 'c' }]);
  await scan.runAutoCaseScan({ mode: 'shadow', shopId: 'h', cursor: page.nextCursor, now });
  expect(repository.listOrderIds).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'b' }));
});
test('disabled shops and disabled groups are never elevated by a live request', async () => {
  await scan.runAutoCaseScan({ mode: 'live', shopId: 'other', now });
  expect(repository.listOrderIds).not.toHaveBeenCalled();
  process.env.AUTO_CASE_MODE = 'shadow';
  const page = await scan.runAutoCaseScan({ mode: 'live', shopId: 'h', limit: 2, now });
  expect(page.counts.wouldOpen).toBe(2);
  expect(withOrderOperation).not.toHaveBeenCalled();
});
test('a failing order cannot starve later orders and is retried on the next sweep', async () => {
  cases.listOpenByOrder.mockResolvedValue([{ source: 'SYSTEM', scopeType: 'SUBMISSION', scopeId: 's', reasonCode: 'VENDOR_ON_HOLD' }]);
  shipment.getTrackingCaseSignals.mockRejectedValueOnce(new Error('bad order'));
  const page = await scan.runAutoCaseScan({ mode: 'live', shopId: 'h', limit: 2, now });
  expect(page.nextCursor).toBe('b');
  expect(page.counts).toMatchObject({ review: 1, errors: 1, opened: 1 });
  const next = await scan.runAutoCaseScan({ mode: 'live', shopId: 'h', now });
  expect(next.counts.opened).toBe(3);
  expect(next.nextCursor).toBeNull();
});
test('losing the lock during an order leaves its cursor uncommitted', async () => {
  const isOwned = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const page = await scan.runAutoCaseScan({ mode: 'live', shopId: 'h', cursor: '0', isOwned, now });
  expect(page).toMatchObject({ stopped: true, nextCursor: '0' });
  expect(core.getTrackingCaseContext).toHaveBeenCalledTimes(1);
});
test('empty clears do not produce millions of recovery records', async () => {
  shipment.getTrackingCaseSignals.mockResolvedValue([{ reasonCode: 'TRACKING_DELAYED', shopId: 'h', scopeType: 'SHIPMENT', scopeId: 's', state: 'CLEARED' }]);
  await scan.runAutoCaseScan({ mode: 'live', shopId: 'h', limit: 1, now });
  expect(core.reconcileOrderCases.mock.calls[0][0].map(s => s.state)).toEqual(['ACTIVE']);
});

test('deadline scanner retains valid recovery only for an open or manually closed scope', async () => {
  const known = { reasonCode: 'TRACKING_DELAYED', scopeType: 'SHIPMENT', scopeId: 's', state: 'CLEARED' };
  const pending = { ...known, scopeId: 'p', state: 'ACTIVE' };
  cases.listOpenByOrder.mockResolvedValue([{ ...known, source: 'SYSTEM' }]);
  const retained = await scan.filterCaseRecoveries('o', [known, pending, { ...known, scopeId: 'other' }]);
  expect(retained).toEqual([known, pending]);
});

test('a held lock skips the hourly tick and stop drains the scheduler', async () => {
  jest.useFakeTimers();
  acquireLock.mockResolvedValue(null);
  scan.startAutoCaseScheduler();
  scan.startAutoCaseScheduler();
  await jest.advanceTimersByTimeAsync(3600000);
  expect(acquireLock).toHaveBeenCalledTimes(1);
  expect(repository.listOrderIds).not.toHaveBeenCalled();
  await scan.stopAutoCaseScheduler();
  await jest.advanceTimersByTimeAsync(3600000);
  expect(acquireLock).toHaveBeenCalledTimes(1);
});
