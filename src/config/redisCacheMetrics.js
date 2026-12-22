const logger = require('../shared/utils/logger');
const { reportCacheReads } = require('../shared/utils/referenceCacheMetrics');
const { publishSnapshot } = require('./systemMetricsSnapshots');

async function readMetric(command) {
  let timer;
  try {
    return await Promise.race([command, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis metric timeout')), 1000);
      timer.unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function collectRedisMetrics(redis) {
  const info = await readMetric(redis.info('memory'));
  const number = key => {
    const value = info.match(new RegExp(`^${key}:(\\d+)\\r?$`, 'm'));
    return value ? Number(value[1]) : null;
  };
  const usedMemoryBytes = number('used_memory');
  const maxMemoryBytes = number('maxmemory');
  const keys = new Set();
  let cursor = '0';
  const deadline = Date.now() + 5000;
  // SCAN avoids blocking Redis with KEYS, and the budget bounds each sample.
  for (let page = 0; page < 512 && Date.now() < deadline; page++) {
    const [next, batch] = await readMetric(redis.scan(cursor, 'MATCH', 'lng:ref:*', 'COUNT', 500));
    for (const key of batch) keys.add(key);
    cursor = next;
    if (cursor === '0') break;
  }
  return {
    usedMemoryBytes, maxMemoryBytes, peakMemoryBytes: number('used_memory_peak'),
    memoryPct: maxMemoryBytes && usedMemoryBytes !== null ? Math.round(usedMemoryBytes * 10000 / maxMemoryBytes) / 100 : null,
    cacheKeys: cursor === '0' ? keys.size : null,
    cacheKeyCountComplete: cursor === '0',
  };
}

async function collectQueueMetrics(redis) {
  const names = new Set();
  let cursor = '0';
  const deadline = Date.now() + 5000;
  for (let page = 0; page < 512 && Date.now() < deadline; page++) {
    const [next, keys] = await readMetric(redis.scan(cursor, 'MATCH', 'bull:*:meta', 'COUNT', 500));
    for (const key of keys) names.add(key.slice(5, -5));
    cursor = next;
    if (cursor === '0') break;
  }
  if (cursor !== '0') return null;
  if (!names.size) return [];
  if (names.size > 200) return null;
  const fields = ['wait', 'active', 'prioritized', 'delayed', 'completed', 'failed', 'paused'];
  const pipeline = redis.pipeline();
  for (const name of names) for (const field of fields) {
    const key = `bull:${name}:${field}`;
    if (['wait', 'active', 'paused'].includes(field)) pipeline.llen(key);
    else pipeline.zcard(key);
  }
  const result = await readMetric(pipeline.exec());
  let index = 0;
  return [...names].map(name => ({
    name,
    ...Object.fromEntries(fields.map(field => {
      const [error, count] = result[index++];
      return [field, error ? null : count];
    })),
  }));
}

function startRedisCacheMetrics(redis, role) {
  let running = false;
  let stopped = false;
  const timer = setInterval(async () => {
    publishSnapshot('cache', role, reportCacheReads(role));
    if (running || stopped || !['scheduler', 'combined'].includes(role)) return;
    running = true;
    try {
      if (redis.status !== 'ready') throw new Error('Redis not ready');
      const metrics = await collectRedisMetrics(redis);
      if (!stopped) {
        logger.info('redis_cache_metrics', { role, pid: process.pid, ...metrics });
        publishSnapshot('redis', role, metrics);
      }
      const queues = await collectQueueMetrics(redis);
      if (!stopped) publishSnapshot('queues', role, queues);
    } catch {
      if (!stopped) logger.warn('redis_cache_metrics_unavailable', { role });
    } finally {
      running = false;
    }
  }, 60000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

module.exports = { startRedisCacheMetrics, collectRedisMetrics, collectQueueMetrics };
