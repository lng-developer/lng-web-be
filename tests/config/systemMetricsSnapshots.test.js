jest.mock('../../src/config/redis', () => ({ getRedisClient: jest.fn() }));
const config = require('../../src/config');
const { getRedisClient } = require('../../src/config/redis');
const { publishSnapshot, readSnapshots } = require('../../src/config/systemMetricsSnapshots');

test('shares current samples via Redis with a bounded lifetime and excludes stale samples', async () => {
  config.redis.enabled = true;
  config.runtime.role = 'api';
  const store = new Map();
  const redis = {
    status: 'ready',
    set: jest.fn(async (key, value) => store.set(key, value)),
    mget: jest.fn(async (...keys) => keys.map(key => store.get(key))),
  };
  getRedisClient.mockReturnValue(redis);
  publishSnapshot('runtime', 'worker', { pid: process.pid });
  publishSnapshot('mongo', 'worker', { open: 3 });
  expect(redis.set).toHaveBeenCalledWith(expect.stringContaining(':mongo:worker'), expect.any(String), 'EX', 180);
  expect((await readSnapshots()).mongo).toEqual([expect.objectContaining({ role: 'worker', data: { open: 3 } })]);
  const [key, raw] = [...store.entries()].find(([name]) => name.endsWith(':mongo:worker'));
  store.set(key, JSON.stringify({ ...JSON.parse(raw), pid: process.pid + 1 }));
  expect((await readSnapshots()).mongo).toEqual([]);
  store.set(key, JSON.stringify({ ...JSON.parse(raw), sampledAt: new Date(Date.now() - 181000).toISOString() }));
  expect((await readSnapshots()).mongo).toEqual([]);
  redis.status = 'reconnecting';
  expect(await readSnapshots()).toBeNull();
});

test('selects the serving API slot and drops invalid or unapproved fields before returning DTOs', async () => {
  const { toRuntimeMetricsDto } = require('../../src/modules/system/dtos/runtimeMetrics.dto');
  const previous = process.env.LNG_RELEASE_SLOT;
  const store = new Map();
  config.redis.enabled = true;
  config.runtime.role = 'api';
  getRedisClient.mockReturnValue({
    status: 'ready',
    set: jest.fn(async (key, value) => store.set(key, value)),
    mget: jest.fn(async (...keys) => keys.map(key => store.get(key))),
  });
  try {
    for (const slot of ['blue', 'green']) {
      process.env.LNG_RELEASE_SLOT = slot;
      publishSnapshot('runtime', 'api', { pid: process.pid, extra: 'private' });
    }
    publishSnapshot('cache', 'api', {});
    publishSnapshot('runtime', 'scheduler', { pid: process.pid });
    publishSnapshot('queues', 'scheduler', [{ name: 'a', failed: 'bad' }]);
    publishSnapshot('redis', 'scheduler', { usedMemoryBytes: 10, peakMemoryBytes: 12, maxMemoryBytes: 0,
      cacheKeys: null, memoryPct: null, extra: 'private' });
    const dto = toRuntimeMetricsDto(await readSnapshots());
    expect(dto.roles).toEqual(['api-green', 'worker', 'scheduler']);
    expect(dto.runtime.map(x => x.role)).toEqual(['api-green', 'scheduler']);
    expect(dto.cache).toEqual([]);
    expect(dto.queues).toEqual([]);
    expect(dto.redis[0].data.usedMemoryBytes).toBe(10);
    expect(JSON.stringify(dto)).not.toContain('private');
    expect(toRuntimeMetricsDto(null)).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.LNG_RELEASE_SLOT;
    else process.env.LNG_RELEASE_SLOT = previous;
  }
});
