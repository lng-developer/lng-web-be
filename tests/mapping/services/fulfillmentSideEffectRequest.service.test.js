jest.mock('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository', () => ({
  request: jest.fn(), claim: jest.fn(), renew: jest.fn(), complete: jest.fn(), fail: jest.fn(), listDue: jest.fn(),
  markSynchronized: jest.fn(),
}));
jest.mock('../../../src/modules/mapping/services/fulfillmentPlan.service', () => ({ applyFulfillmentSideEffects: jest.fn() }));
jest.mock('../../../src/modules/order/public', () => ({ refreshFulfillmentStatusesForOrder: jest.fn() }));
jest.mock('../../../src/modules/finance/public', () => ({ recalculateOrderItem: jest.fn() }));
jest.mock('../../../src/modules/production/public', () => ({
  restartForVendorChange: jest.fn(),
  dispatchReadyTaskAfterVendorChange: jest.fn(),
}));
jest.mock('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service', () => ({ signalOrders: jest.fn() }));
const repo = require('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository');
const plan = require('../../../src/modules/mapping/services/fulfillmentPlan.service');
const order = require('../../../src/modules/order/public');
const finance = require('../../../src/modules/finance/public');
const production = require('../../../src/modules/production/public');
const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
const service = require('../../../src/modules/mapping/services/fulfillmentSideEffectRequest.service');
beforeEach(() => { jest.clearAllMocks(); repo.renew.mockResolvedValue(true); });
afterEach(() => service.stopFulfillmentSideEffectRecoveryScheduler());

test('processes two same-order items sequentially and refreshes shared projections once', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 2, items: { a: { orderItemId: 'a' }, b: { orderItemId: 'b' } } });
  await service.processOrder('order');
  expect(plan.applyFulfillmentSideEffects).toHaveBeenCalledTimes(2);
  expect(plan.applyFulfillmentSideEffects.mock.calls[0][0]).toMatchObject({ deferOrderRefresh: true, strict: true });
  expect(order.refreshFulfillmentStatusesForOrder).toHaveBeenCalledTimes(1);
  expect(repo.complete).toHaveBeenCalledWith('order', expect.any(String), 2);
});

test('manual Apply refreshes statuses and each affected Finance snapshot once before Production', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 2, items: {
    a: { orderItemId: 'a', financeItemIds: ['a', 'b'] },
    b: { orderItemId: 'b', financeItemIds: ['b'] },
  } });
  expect(await service.processOrder('order')).toEqual({ processed: 2 });
  expect(order.refreshFulfillmentStatusesForOrder).toHaveBeenCalledTimes(1);
  expect(finance.recalculateOrderItem.mock.calls).toEqual([
    ['a', { system: true, source: 'MAPPING' }], ['b', { system: true, source: 'MAPPING' }],
  ]);
  expect(finance.recalculateOrderItem.mock.invocationCallOrder[1])
    .toBeLessThan(plan.applyFulfillmentSideEffects.mock.invocationCallOrder[0]);
  expect(repo.complete).toHaveBeenCalledWith('order', expect.any(String), 2);
});

test('manual Apply retains its request and dispatch block if Finance fails', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 1, items: {
    a: { orderItemId: 'a', financeItemIds: ['a'] },
  }, manualApply: true });
  finance.recalculateOrderItem.mockRejectedValueOnce(Object.assign(new Error('retry'), { code: 'FINANCE_RETRY' }));
  expect(await service.processOrder('order')).toEqual({ deferred: true });
  expect(order.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith('order');
  expect(repo.fail).toHaveBeenCalledWith('order', expect.any(String), 1, 'FINANCE_RETRY', expect.any(Date));
  expect(repo.markSynchronized).not.toHaveBeenCalled();
  expect(repo.complete).not.toHaveBeenCalled();
});

test('rematch enables vendor dispatch only after the Finance and Production updates', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 3, manualApply: true, items: {
    a: { orderItemId: 'a', restartProduction: true, financeItemIds: ['a', 'b'] },
  } });
  repo.markSynchronized.mockResolvedValueOnce(true);
  expect(await service.processOrder('order')).toEqual({ processed: 1 });
  expect(production.restartForVendorChange).toHaveBeenCalledWith('a', expect.objectContaining({ system: true }),
    { includeDisplayDetails: false, deferVendorSubmission: true });
  expect(finance.recalculateOrderItem.mock.invocationCallOrder[1])
    .toBeLessThan(production.restartForVendorChange.mock.invocationCallOrder[0]);
  expect(production.restartForVendorChange.mock.invocationCallOrder[0])
    .toBeLessThan(repo.markSynchronized.mock.invocationCallOrder[0]);
  expect(repo.markSynchronized.mock.invocationCallOrder[0])
    .toBeLessThan(production.dispatchReadyTaskAfterVendorChange.mock.invocationCallOrder[0]);
});

test('a recovered synchronized rematch retries only vendor handoff', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 3, synchronizedVersion: 3, manualApply: true, items: {
    a: { orderItemId: 'a', restartProduction: true, financeItemIds: ['a'] },
  } });
  await service.processOrder('order');
  expect(finance.recalculateOrderItem).not.toHaveBeenCalled();
  expect(production.restartForVendorChange).not.toHaveBeenCalled();
  expect(production.dispatchReadyTaskAfterVendorChange).toHaveBeenCalledTimes(1);
  expect(repo.complete).toHaveBeenCalledWith('order', expect.any(String), 3);
});

test('expired owner does not apply effects or acknowledge work', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 1, items: { a: { orderItemId: 'a' } } });
  repo.renew.mockResolvedValue(false);
  await service.processOrder('order');
  expect(plan.applyFulfillmentSideEffects).not.toHaveBeenCalled();
  expect(repo.complete).not.toHaveBeenCalled();
});

test('finishing a worker waits for its in-flight lease heartbeat', async () => {
  jest.useFakeTimers();
  let finishEffect;
  let finishHeartbeat;
  repo.claim.mockResolvedValue({ requestedVersion: 1, items: { a: { orderItemId: 'a' } } });
  plan.applyFulfillmentSideEffects.mockImplementationOnce(() => new Promise((resolve) => { finishEffect = resolve; }));
  repo.renew.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise((resolve) => { finishHeartbeat = resolve; }));
  let done = false;
  const processing = service.processOrder('order').then(() => { done = true; });
  try {
    await jest.advanceTimersByTimeAsync(40000);
    finishEffect();
    await jest.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    finishHeartbeat(true);
    await processing;
    expect(done).toBe(true);
  } finally {
    finishHeartbeat?.(true);
    await processing;
    jest.useRealTimers();
  }
});

test('invalid item data is retained for bounded retries instead of acknowledged', async () => {
  repo.claim.mockResolvedValue({ requestedVersion: 1, items: { a: { orderItemId: 'a' } } });
  plan.applyFulfillmentSideEffects.mockRejectedValueOnce(Object.assign(new Error('bad data'), { code: 'VALIDATION_ERROR' }));
  await service.processOrder('order');
  expect(repo.fail).toHaveBeenCalledWith('order', expect.any(String), 1, 'VALIDATION_ERROR', expect.any(Date));
  expect(repo.complete).not.toHaveBeenCalled();
});

test('recovery signals saved work in bounded chunks', async () => {
  repo.listDue.mockResolvedValue(Array.from({ length: 100 }, (_, index) => ({ orderId: `order-${index}`, requestedVersion: 1 })));
  queue.signalOrders.mockResolvedValue({ queued: true });
  await service.recover();
  expect(repo.listDue).toHaveBeenCalledWith(100, { manualOnly: false });
  expect(queue.signalOrders).toHaveBeenCalledTimes(10);
  expect(queue.signalOrders.mock.calls.every(([rows]) => rows.length === 10)).toBe(true);
});
