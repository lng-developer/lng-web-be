jest.mock('../../src/config/redis', () => ({ getRedisClient: jest.fn() }));
const config = require('../../src/config');
const { getRedisClient } = require('../../src/config/redis');
const { publishSnapshot, readSnapshots } = require('../../src/config/systemMetricsSnapshots');

test('shares current samples via Redis with a bounded lifetime and excludes stale samples', async () => {
  config.redis.enabled = true;
  const store = new Map();
  const redis = {
    status: 'ready',
    set: jest.fn(async (key, value) => store.set(key, value)),
    mget: jest.fn(async (...keys) => keys.map(key => store.get(key))),
  };
  getRedisClient.mockReturnValue(redis);
  publishSnapshot('mongo', 'worker', { open: 3 });
  expect(redis.set).toHaveBeenCalledWith(expect.stringContaining(':mongo:worker'), expect.any(String), 'EX', 180);
  expect((await readSnapshots()).mongo).toEqual([expect.objectContaining({ role: 'worker', data: { open: 3 } })]);
  const [key, raw] = [...store.entries()][0];
  store.set(key, JSON.stringify({ ...JSON.parse(raw), sampledAt: new Date(Date.now() - 181000).toISOString() }));
  expect((await readSnapshots()).mongo).toEqual([]);
  redis.status = 'reconnecting';
  expect(await readSnapshots()).toBeNull();
});
