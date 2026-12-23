jest.mock('../../src/config/redis', () => ({ getRedisClient: jest.fn() }));
jest.mock('../../src/shared/utils/logger', () => ({ warn: jest.fn(), info: jest.fn() }));

const config = require('../../src/config');
const { getRedisClient } = require('../../src/config/redis');
const createCache = require('../../src/shared/utils/referenceCache');
const { reportCacheReads } = require('../../src/shared/utils/referenceCacheMetrics');
const logger = require('../../src/shared/utils/logger');
let cache;
let redis;
let store;

beforeEach(() => {
  config.redis.enabled = true;
  store = new Map();
  redis = {
    status: 'ready',
    mget: jest.fn(async (...keys) => keys.map(key => store.get(key))),
    get: async key => store.get(key),
    set: jest.fn(async (key, value, ex, ttl, nx) => {
      if (nx && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    del: jest.fn(async key => store.delete(key)),
  };
  getRedisClient.mockReturnValue(redis);
  cache = createCache('test', 60);
});

afterEach(() => { reportCacheReads('test'); jest.useRealTimers(); jest.clearAllMocks(); });

test('counts real cache hits, misses and disconnected Redis fallbacks', async () => {
  await cache.read('a', async () => 'ok');
  await cache.read('a', async () => 'ok');
  redis.status = 'reconnecting';
  await cache.read('a', async () => 'ok');
  reportCacheReads('api');
  expect(logger.info).toHaveBeenCalledWith('reference_cache_metrics', expect.objectContaining({
    name: 'test', hit: 1, miss: 1, fallback: 1, hitRatePct: 33.33,
  }));
});

test('coalesces concurrent misses, isolates filters and expires responses in Redis', async () => {
  const read = jest.fn(async () => ({ items: ['A'] }));
  await Promise.all(Array.from({ length: 20 }, () => cache.read(['private search', 1], read)));
  expect(read).toHaveBeenCalledTimes(1);
  await cache.read(['private search', 1], read);
  await cache.read(['private search', 2], read);
  expect(read).toHaveBeenCalledTimes(2);
  expect(redis.set).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), 'EX', 60);
  expect([...store.keys()].join()).not.toContain('private search');
});

test('late read cannot restore stale data after another process invalidates the cache', async () => {
  const other = createCache('test', 60);
  let finish;
  const start = Promise.withResolvers();
  const stale = cache.read('a', () => new Promise(resolve => { finish = resolve; start.resolve(); }));
  await start.promise;
  await other.invalidate();
  const fresh = jest.fn(async () => ({ updated: true }));
  await expect(other.read('a', fresh)).resolves.toEqual({ updated: true });
  finish({ updated: false });
  await stale;
  await expect(cache.read('a', fresh)).resolves.toEqual({ updated: true });
});

test('disabled cache, disconnected Redis and bad cache data all use MongoDB', async () => {
  const read = jest.fn(async () => 'ok');
  config.redis.enabled = false;
  await createCache('off', 60).read('x', read);
  expect(getRedisClient).not.toHaveBeenCalled();
  redis.status = 'reconnecting';
  await cache.read('x', read);
  redis.status = 'ready';
  redis.mget.mockResolvedValueOnce(['version', '{']).mockRejectedValueOnce(new Error('offline'));
  await cache.read('x', read);
  await cache.read('x', read);
  expect(read).toHaveBeenCalledTimes(4);
});

test('a burst of writes during a reconnect retires stale data once Redis is ready', async () => {
  await cache.read('a', async () => 'old');
  redis.status = 'reconnecting';
  redis.once = jest.fn();
  await Promise.all([cache.invalidate(), cache.invalidate()]);
  expect(redis.once).toHaveBeenCalledTimes(1);
  redis.status = 'ready';
  redis.once.mock.calls[0][1]();
  await expect(cache.read('a', async () => 'new')).resolves.toBe('new');
});

test('the feature flag bypasses Redis independently from queues', async () => {
  config.referenceCacheEnabled = false;
  const off = createCache('off', 60);
  config.referenceCacheEnabled = true;
  await expect(off.read('sample', async () => 'fresh')).resolves.toBe('fresh');
  await off.invalidate();
  expect(getRedisClient).not.toHaveBeenCalled();
});

test('bounded Redis wait, failed fill and failed invalidation leave successful operations intact', async () => {
  jest.useFakeTimers();
  redis.mget.mockReturnValueOnce(new Promise(() => {}));
  const pending = cache.read('a', async () => 1);
  await jest.advanceTimersByTimeAsync(200);
  await expect(pending).resolves.toBe(1);
  redis.mget.mockResolvedValueOnce(['version', null]);
  redis.set.mockRejectedValueOnce(new Error('offline'));
  await expect(cache.read('a', async () => 2)).resolves.toBe(2);
  redis.del.mockRejectedValueOnce(new Error('offline'));
  await expect(cache.invalidate()).resolves.toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
});

test('does not mask a database error or cache a missing row', async () => {
  const load = jest.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce(null).mockResolvedValueOnce('ok');
  await expect(cache.read('a', load)).rejects.toThrow('db');
  await expect(cache.read('a', load)).resolves.toBeNull();
  await expect(cache.read('a', load)).resolves.toBe('ok');
  expect(load).toHaveBeenCalledTimes(3);
});
