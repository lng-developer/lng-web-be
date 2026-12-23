jest.mock('../../../src/config/queue', () => ({ createWorker: jest.fn() }));
jest.mock('../../../src/modules/shipment/services/trackingSyncConfig.service', () => ({ get: jest.fn() }));
jest.mock('../../../src/modules/shipment/repositories/vendorTrackingPoll.repository', () => ({
  claim: jest.fn(), finish: jest.fn(), renew: jest.fn(),
}));
jest.mock('../../../src/modules/shipment/services/shipment.service', () => ({
  recheckVendorTracking: jest.fn(), shouldSkipShipment: jest.fn(),
}));
const worker = require('../../../src/modules/shipment/workers/vendorTracking.worker');
const polls = require('../../../src/modules/shipment/repositories/vendorTrackingPoll.repository');
const shipment = require('../../../src/modules/shipment/services/shipment.service');
const job = { data: { vendorSubmissionId: 'submission' } };
beforeEach(() => {
  jest.resetAllMocks();
  require('../../../src/modules/shipment/services/trackingSyncConfig.service').get.mockResolvedValue({ enabled: true, intervalMinutes: 60 });
  polls.claim.mockResolvedValue({ attempt: 2 });
  polls.finish.mockResolvedValue(true);
});

test('duplicate notification cannot poll an owned or not-due submission', async () => {
  polls.claim.mockResolvedValue(null);
  await expect(worker.processTrackingCheck(job)).resolves.toEqual({ outcome: 'NOT_DUE' });
  expect(shipment.recheckVendorTracking).not.toHaveBeenCalled();
});

test.each([
  [{ reason: 'NO_LONGER_ELIGIBLE' }, 'COMPLETE', null],
  [{ reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' }, 'MANUAL_TRACKING_ALLOCATION_REQUIRED', 3600000],
  [{ reason: 'TRACKING_NOT_FOUND' }, 'TRACKING_NOT_FOUND', 3600000],
])('records terminal or hourly schedule after result %j', async (result, outcome, delay) => {
  shipment.recheckVendorTracking.mockResolvedValue(result);
  expect(await worker.processTrackingCheck(job)).toEqual({ outcome });
  const [, , , next, now] = polls.finish.mock.calls[0];
  expect(next === null ? null : next - now).toBe(delay);
});

test('repair failure leaves stored update pending and retry receives that same intent', async () => {
  const pendingUpdate = { trackingNumber: 'stored' };
  polls.claim.mockResolvedValue({ attempt: 0, pendingUpdate });
  shipment.recheckVendorTracking.mockRejectedValueOnce(new Error('workbench write failed'))
    .mockResolvedValueOnce({ reason: 'NO_LONGER_ELIGIBLE' });
  expect((await worker.processTrackingCheck(job)).outcome).toBe('TRANSIENT_FAILURE');
  expect(polls.finish.mock.calls[0][6]).toBe(false);
  expect((await worker.processTrackingCheck(job)).outcome).toBe('COMPLETE');
  expect(shipment.recheckVendorTracking.mock.calls[1][2].pending).toEqual(pendingUpdate);
  expect(polls.finish.mock.calls[1][6]).toBe(true);
});

test('keeps a vendor response scheduled until Amazon finishes the previous upload', async () => {
  shipment.recheckVendorTracking.mockResolvedValue({ reason: 'AWAITING_MARKETPLACE_RESULT' });
  expect((await worker.processTrackingCheck(job)).outcome).toBe('AWAITING_MARKETPLACE_RESULT');
  const [, , , next, now, , clearPending] = polls.finish.mock.calls[0];
  expect(next.getTime()).toBeGreaterThan(now.getTime());
  expect(clearPending).toBe(false);
});

test('lost lease suppresses completion', async () => {
  shipment.recheckVendorTracking.mockResolvedValue({ reason: 'LEASE_LOST' });
  expect(await worker.processTrackingCheck(job)).toEqual({ outcome: 'LEASE_LOST' });
  expect(polls.finish).not.toHaveBeenCalled();
});

test('honors Retry-After, backs off transient errors and defers invalid references', () => {
  expect(worker.classifyError({ details: { statusCode: 429 }, retryMs: 123000 }, 2))
    .toEqual({ outcome: 'RATE_LIMITED', delay: 123000, attempt: 3 });
  const timeout = worker.classifyError(new Error('timeout'), 2);
  expect(timeout.delay).toBeGreaterThanOrEqual(120000);
  expect(timeout.delay).toBeLessThan(150000);
  expect(worker.classifyError({ statusCode: 400 }, 2).outcome).toBe('INVALID_REFERENCE');
});

test('only retries a missing BurgerPrints order three times within 15 minutes of submission', () => {
  const now = new Date('2026-12-23T00:00:00Z');
  jest.useFakeTimers().setSystemTime(now);
  try {
    const error = { details: { provider: 'BURGERPRINTS', statusCode: 404 }, missingOrderSubmittedAt: now };
    for (const [attempt, delay] of [60000, 120000, 240000].entries()) {
      expect(worker.classifyError(error, attempt)).toEqual({ outcome: 'TRANSIENT_FAILURE', delay, attempt: attempt + 1 });
    }
    const deferred = { outcome: 'INVALID_REFERENCE', delay: 86400000 };
    expect(worker.classifyError(error, 3)).toMatchObject(deferred);
    expect(worker.classifyError({ ...error, invalidTrackingReference: true }, 0)).toMatchObject(deferred);
    expect(worker.classifyError({ ...error, details: { provider: 'MERCHIZE', statusCode: 404 } }, 0)).toMatchObject(deferred);
    for (const missingOrderSubmittedAt of [null, 'invalid', new Date(+now + 1), new Date(+now - 900000)]) {
      expect(worker.classifyError({ ...error, missingOrderSubmittedAt }, 0)).toMatchObject(deferred);
    }
  } finally { jest.useRealTimers(); }
});

test('disabled scheduler prevents queued vendor calls', async () => {
  require('../../../src/modules/shipment/services/trackingSyncConfig.service').get.mockResolvedValue({ enabled: false, intervalMinutes: 15 });
  expect(await worker.processTrackingCheck(job)).toEqual({ outcome: 'PAUSED' });
  expect(polls.claim).not.toHaveBeenCalled();
  expect(shipment.recheckVendorTracking).not.toHaveBeenCalled();
});
test('uses configured polling interval', async () => {
  require('../../../src/modules/shipment/services/trackingSyncConfig.service').get.mockResolvedValue({ enabled: true, intervalMinutes: 15 });
  shipment.recheckVendorTracking.mockResolvedValue({ reason: 'TRACKING_NOT_FOUND' });
  await worker.processTrackingCheck(job);
  const [, , , next, now] = polls.finish.mock.calls[0];
  expect(next - now).toBe(15 * 60000);
});

test('starts one serial worker per provider plus legacy drain and closes every worker', async () => {
  const config = require('../../../src/config');
  const { createWorker } = require('../../../src/config/queue');
  const close = jest.fn().mockResolvedValue();
  createWorker.mockImplementation(name => ({ name, close }));
  config.shipment.trackingQueueEnabled = true;
  try {
    const workers = worker.startVendorTrackingWorker();
    const { SUPPORTED_TRACKING_PROVIDERS } = require('../../../src/modules/shipment/constants/shipment.constants');
    expect(workers).toHaveLength(SUPPORTED_TRACKING_PROVIDERS.length + 1);
    expect(createWorker).toHaveBeenCalledWith('vendor-tracking-beeful', expect.any(Function), { concurrency: 1 });
    expect(createWorker).toHaveBeenCalledWith('vendor-tracking-twinklprint', expect.any(Function), { concurrency: 1 });
    expect(createWorker).toHaveBeenCalledWith('vendor-tracking-mangotee', expect.any(Function), { concurrency: 1 });
    expect(createWorker).toHaveBeenCalledWith('vendor-tracking-burgerprints', expect.any(Function), { concurrency: 1 });
    expect(worker.startVendorTrackingWorker()).toBe(workers);
    await worker.stopVendorTrackingWorker();
    expect(close).toHaveBeenCalledTimes(workers.length);
  } finally { config.shipment.trackingQueueEnabled = false; }
});

test('busy admission delays the same BullMQ job without waiting for scheduler rediscovery', async () => {
  const moveToDelayed = jest.fn().mockResolvedValue();
  shipment.recheckVendorTracking.mockRejectedValue(Object.assign(new Error('cooldown'), { trackingBusy: true, retryMs: 1000 }));
  await expect(worker.processTrackingCheck({ ...job, moveToDelayed }, 'queue-token')).rejects.toThrow('bullmq:movedToDelayed');
  expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'queue-token');
  expect(polls.finish.mock.calls[0][2]).toBe('CLIENT_BUSY');
  expect(polls.finish.mock.calls[0][5]).toBe(2);
});

test('shares reads only between jobs of the same discovery pass', async () => {
  shipment.recheckVendorTracking.mockResolvedValue({ reason: 'TRACKING_NOT_FOUND' });
  for (const discoveryId of ['first', 'first', 'next']) {
    await worker.processTrackingCheck({ data: { ...job.data, discoveryId } });
  }
  const [first, sibling, next] = shipment.recheckVendorTracking.mock.calls.map(call => call[3].lookups);
  expect(first).toBeInstanceOf(Map);
  expect(first).toBe(sibling);
  expect(first).not.toBe(next);
});
