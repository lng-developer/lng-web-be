const { EventEmitter } = require('node:events');
const { monitorMongoPool } = require('../../src/config/mongoPoolMetrics');
const logger = require('../../src/shared/utils/logger');

jest.mock('../../src/shared/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

let client;
let stop;
const minute = () => jest.advanceTimersByTime(60000);
function checkOut(connectionId, durationMS = 0, address = 'first') {
  const event = { address, connectionId, durationMS };
  client.emit('connectionCreated', event);
  client.emit('connectionReady', event);
  client.emit('connectionCheckedOut', event);
  return event;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  client = new EventEmitter();
  stop = monitorMongoPool(client, 'worker', 20);
});
afterEach(() => { stop(); jest.useRealTimers(); });

test('one report per minute separates servers and keeps live gauges across windows', () => {
  const a = checkOut(1);
  const b = checkOut(1, 7, 'second');
  client.emit('connectionCheckedIn', a);
  expect(logger.info).not.toHaveBeenCalled();
  minute();
  expect(logger.info).toHaveBeenCalledWith('mongo_pool_metrics', {
    role: 'worker', pid: process.pid, maxPoolSize: 20, open: 2, inUse: 1, idle: 1,
    peakInUsePerServer: 1, peakPoolPct: 5, createdPerMinute: 2, checkouts: 2, checkoutP95Ms: 7, checkoutFailures: 0,
  });
  client.emit('connectionClosed', a);
  client.emit('connectionPoolClosed', b);
  minute();
  expect(logger.info).toHaveBeenLastCalledWith('mongo_pool_metrics', expect.objectContaining({
    peakInUsePerServer: 1, open: 0, inUse: 0, idle: 0, createdPerMinute: 0, checkouts: 0, checkoutP95Ms: null,
  }));
  stop();
  minute();
  expect(logger.info).toHaveBeenCalledTimes(2);
  expect(client.eventNames()).toEqual([]);
});

test('reports P95 without treating a single slow checkout as typical', () => {
  for (let id = 0; id < 20; id++) client.emit('connectionCheckedIn', checkOut(id, id === 0 ? 500 : 0));
  minute();
  expect(logger.info).toHaveBeenCalledWith('mongo_pool_metrics', expect.objectContaining({ checkoutP95Ms: 0 }));
});

test('a missing timing sample cannot interrupt driver checkout or expose the server', () => {
  const event = { address: 'private.example', connectionId: 1 };
  client.emit('connectionReady', event);
  client.emit('connectionCheckedOut', event);
  minute();
  expect(logger.info).toHaveBeenCalledWith('mongo_pool_metrics', expect.objectContaining({
    open: 1, inUse: 1, checkouts: 1, checkoutP95Ms: null,
  }));
  expect(JSON.stringify(logger.info.mock.calls)).not.toContain(event.address);
});

test.each([[15, 0, 'warn'], [18, 0, 'error'], [1, 50, 'warn'], [1, 200, 'error']])(
  'flags %i connections or %i ms checkout at %s level', (count, latency, level) => {
    for (let id = 0; id < count; id++) checkOut(id, latency);
    minute();
    expect(logger[level]).toHaveBeenCalledTimes(1);
  },
);

test('escalates consecutive failed windows and recovers after a clean minute', () => {
  for (const level of ['warn', 'error', 'info', 'warn']) {
    if (level !== 'info') client.emit('connectionCheckOutFailed', { error: new Error('sensitive') });
    minute();
    expect(logger[level]).toHaveBeenCalledWith('mongo_pool_metrics', expect.objectContaining({
      checkoutFailures: level === 'info' ? 0 : 1,
    }));
    jest.clearAllMocks();
  }
});
