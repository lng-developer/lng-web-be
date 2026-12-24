const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const Redis = require('ioredis');
const { collectQueueMetrics } = require('../../src/config/redisCacheMetrics');

const version = spawnSync('redis-server', ['--version'], { windowsHide: true });
const redisTest = version.status === 0 ? test : test.skip;

redisTest('counts retained failures, overdue jobs and real stalled events without changing active jobs', async () => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const server = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '""', '--appendonly', 'no'],
    { stdio: 'ignore', windowsHide: true });
  const redis = new Redis(port, '127.0.0.1', { retryStrategy: () => 50, maxRetriesPerRequest: 40 });
  redis.on('error', () => {});
  try {
    await redis.ping();
    const now = Date.now();
    await redis.pipeline()
      .hset('bull:sample:meta', 'version', 'test')
      .zadd('bull:sample:failed', now - 90000000, 'old', now - 10000, 'new')
      .zadd('bull:sample:delayed', (now - 1000) * 4096 + 4095, 'due', (now + 60000) * 4096, 'later')
      .rpush('bull:sample:active', 'a', 'b')
      .hset('bull:sample:a', 'processedOn', now - 10000)
      .hset('bull:sample:b', 'processedOn', now - 20000)
      .set('bull:sample:a:lock', 'locked')
      .sadd('bull:sample:stalled', 'a', 'b')
      .xadd('bull:sample:events', String(now - 80000), 'event', 'stalled', 'jobId', 'old')
      .xadd('bull:sample:events', '*', 'event', 'stalled', 'jobId', 'c')
      .xadd('bull:sample:events', '*', 'event', 'stalled', 'jobId', 'c')
      .exec();
    // The isolated Windows Redis 5 test server predates EVAL_RO. Production always uses EVAL_RO.
    const client = {
      scan: redis.scan.bind(redis),
      pipeline() {
        const pipe = redis.pipeline();
        if (Number(version.stdout.toString().match(/v=(\d+)/)?.[1]) < 7) pipe.eval_ro = pipe.eval;
        return pipe;
      },
    };
    const [row] = await collectQueueMetrics(client);
    expect(row).toMatchObject({ failed: 2, failed24h: 1, delayed: 2, overdue: 1, active: 2, lockless: 1, stalled: 1 });
    expect(row.oldestActiveMs).toBeGreaterThanOrEqual(20000);
    expect(await redis.lrange('bull:sample:active', 0, -1)).toEqual(['a', 'b']);
  } finally {
    redis.disconnect();
    server.kill();
  }
}, 15000);
