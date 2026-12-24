jest.mock('../../src/shared/utils/logger', () => ({ info: jest.fn(), warn: jest.fn() }));
const logger = require('../../src/shared/utils/logger');
const { recordCacheRead, reportCacheReads } = require('../../src/shared/utils/referenceCacheMetrics');
const { collectRedisMetrics, collectQueueMetrics, startRedisCacheMetrics } = require('../../src/config/redisCacheMetrics');

beforeEach(() => jest.clearAllMocks());

test('reports hit rate per cache and resets counters each minute', () => {
  recordCacheRead('vendors', 'hit');
  recordCacheRead('vendors', 'hit');
  recordCacheRead('vendors', 'miss');
  recordCacheRead('vendors', 'fallback');
  recordCacheRead('catalog', 'miss');
  reportCacheReads('api');
  expect(logger.info).toHaveBeenCalledWith('reference_cache_metrics', expect.objectContaining({
    name: 'vendors', hit: 2, miss: 1, fallback: 1, hitRatePct: 50,
  }));
  expect(logger.info).toHaveBeenCalledWith('reference_cache_metrics', expect.objectContaining({
    name: 'catalog', hitRatePct: 0,
  }));
  reportCacheReads('api');
  expect(logger.info).toHaveBeenCalledTimes(2);
});

test('reports Redis server memory and unique cache keys across SCAN pages', async () => {
  const redis = {
    info: jest.fn().mockResolvedValue('used_memory:1024\r\nused_memory_peak:2048\r\nmaxmemory:4096\r\n'),
    scan: jest.fn().mockResolvedValueOnce(['1', ['a', 'b']]).mockResolvedValueOnce(['0', ['b', 'c']]),
  };
  expect(await collectRedisMetrics(redis)).toEqual({
    usedMemoryBytes: 1024, peakMemoryBytes: 2048, maxMemoryBytes: 4096,
    memoryPct: 25, cacheKeys: 3, cacheKeyCountComplete: true,
  });
  expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', 'lng:ref:*', 'COUNT', 500);
});

test('does not report a partial key count as complete', async () => {
  const redis = {
    info: jest.fn().mockResolvedValue('used_memory:1024\nmaxmemory:0\n'),
    scan: jest.fn().mockResolvedValue(['1', ['a']]),
  };
  expect(await collectRedisMetrics(redis)).toMatchObject({
    memoryPct: null, cacheKeys: null, cacheKeyCountComplete: false,
  });
  expect(redis.scan).toHaveBeenCalledTimes(512);
});

test('counts queue jobs using read-only commands', async () => {
  const pipeline = { llen: jest.fn(), zcard: jest.fn(), zcount: jest.fn(), eval_ro: jest.fn(), exec: jest.fn().mockResolvedValue(
    [2, 1, 3, 4, 5, 6, 0, 2, 1, [12345, 1, 3]].map(count => [null, count])
  ) };
  const redis = { scan: jest.fn().mockResolvedValue(['0', ['bull:orders:meta']]), pipeline: () => pipeline };
  expect(await collectQueueMetrics(redis)).toEqual([{
    name: 'orders', wait: 2, active: 1, prioritized: 3, delayed: 4, completed: 5, failed: 6, paused: 0,
    failed24h: 2, overdue: 1, oldestActiveMs: 12345, lockless: 1, stalled: 3,
  }]);
  const now = pipeline.eval_ro.mock.calls[0][5];
  expect(pipeline.zcount).toHaveBeenCalledWith('bull:orders:failed', now - 86400000, '+inf');
  expect(pipeline.zcount).toHaveBeenCalledWith('bull:orders:delayed', '-inf', (now + 1) * 4096 - 1);
  expect(pipeline.eval_ro.mock.calls[0].slice(1)).toEqual([
    2, 'bull:orders:active', 'bull:orders:events', 'bull:orders:', now, now - 60000,
  ]);
  pipeline.exec.mockResolvedValueOnce([...Array(9).fill([null, 1]), [null, [-1, -1, -1]]]);
  expect((await collectQueueMetrics(redis))[0]).toMatchObject({ oldestActiveMs: null, lockless: null, stalled: null });
  expect(pipeline.llen).toHaveBeenCalledWith('bull:orders:wait');
  expect(pipeline.zcard).toHaveBeenCalledWith('bull:orders:failed');
});

test('only scheduler or combined collects Redis server stats and timer stops', async () => {
  jest.useFakeTimers();
  const redis = { status: 'ready', info: jest.fn().mockResolvedValue(''), scan: jest.fn().mockResolvedValue(['0', []]) };
  const stopApi = startRedisCacheMetrics(redis, 'api');
  const stopScheduler = startRedisCacheMetrics(redis, 'scheduler');
  try {
    await jest.advanceTimersByTimeAsync(60000);
    expect(redis.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('redis_cache_metrics', expect.objectContaining({ cacheKeys: 0 }));
    redis.status = 'reconnecting';
    await jest.advanceTimersByTimeAsync(60000);
    expect(logger.warn).toHaveBeenCalledWith('redis_cache_metrics_unavailable', { role: 'scheduler' });
  } finally {
    stopApi();
    stopScheduler();
    jest.useRealTimers();
  }
});
