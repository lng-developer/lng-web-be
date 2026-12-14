jest.mock('../../../src/config', () => ({ redis: { enabled: true }, mapping: { durableSideEffectsEnabled: true } }));
jest.mock('../../../src/shared/utils/logger', () => ({ warn: jest.fn() }));
const mockQueue = { add: jest.fn(), addBulk: jest.fn() };
jest.mock('../../../src/config/queue', () => ({ createQueue: () => mockQueue }));
jest.mock('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository', () => ({ request: jest.fn() }));
const repo = require('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository');
const config = require('../../../src/config');
const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
beforeEach(() => jest.clearAllMocks());
test('saves durable work before queue notification and reports it during Redis outage', async () => {
  repo.request.mockResolvedValue({ orderId: 'order', requestedVersion: 1 });
  mockQueue.addBulk.mockRejectedValueOnce(new Error('redis down'));
  expect(await queue.enqueueFulfillmentSideEffects({ orderId: 'order', orderItemId: 'item' }))
    .toEqual({ queued: false, durable: true });
  expect(repo.request.mock.invocationCallOrder[0]).toBeLessThan(mockQueue.addBulk.mock.invocationCallOrder[0]);
});
test('bulk signals keep only order identity in Redis', async () => {
  await queue.signalOrders([{ orderId: 'order', requestedVersion: 1, secret: 'private' }]);
  expect(mockQueue.addBulk).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(mockQueue.addBulk.mock.calls)).not.toContain('private');
});

test('manual Apply writes outbox work with global durability disabled', async () => {
  config.mapping.durableSideEffectsEnabled = false;
  const payload = { orderId: 'order', orderItemId: 'item', financeItemIds: ['item'] };
  repo.request.mockResolvedValue({ orderId: 'order', requestedVersion: 2 });
  try {
    expect(await queue.enqueueFulfillmentSideEffects(payload)).toEqual({ queued: true, durable: true });
    expect(repo.request).toHaveBeenCalledWith(payload);
    expect(mockQueue.add).not.toHaveBeenCalled();
  } finally {
    config.mapping.durableSideEffectsEnabled = true;
  }
});
