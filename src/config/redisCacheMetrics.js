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

// BullMQ's stalled set includes healthy active jobs. Count distinct jobs with
// actual stalled events in the past minute, and sample active locks atomically.
const activityScript = `
  local ids = redis.call('LRANGE', KEYS[1], 0, 128)
  local oldest, lockless = 0, 0
  if #ids > 128 then
    oldest, lockless = -1, -1
  else
    for _, id in ipairs(ids) do
      if string.sub(id, 1, 2) ~= '0:' then
        local key = ARGV[1] .. id
        local started = tonumber(redis.call('HGET', key, 'processedOn'))
        if not started then oldest = -1
        elseif oldest >= 0 then oldest = math.max(oldest, tonumber(ARGV[2]) - started) end
        if redis.call('EXISTS', key .. ':lock') == 0 then lockless = lockless + 1 end
      end
    end
  end
  local events = redis.call('XRANGE', KEYS[2], ARGV[3], '+', 'COUNT', 2049)
  if #events > 2048 then return {oldest, lockless, -1} end
  local seen, stalled = {}, 0
  for _, row in ipairs(events) do
    local event, id
    for i = 1, #row[2], 2 do
      if row[2][i] == 'event' then event = row[2][i+1] end
      if row[2][i] == 'jobId' then id = row[2][i+1] end
    end
    if event == 'stalled' and id and not seen[id] then
      seen[id], stalled = true, stalled + 1
    end
  end
  return {oldest, lockless, stalled}
`;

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
  const now = Date.now();
  for (const name of names) {
    const prefix = `bull:${name}:`;
    for (const field of fields) {
      if (['wait', 'active', 'paused'].includes(field)) pipeline.llen(prefix + field);
      else pipeline.zcard(prefix + field);
    }
    pipeline.zcount(prefix + 'failed', now - 86400000, '+inf');
    pipeline.zcount(prefix + 'delayed', '-inf', (now + 1) * 4096 - 1);
    pipeline.eval_ro(activityScript, 2, prefix + 'active', prefix + 'events', prefix, now, now - 60000);
  }
  const result = await readMetric(pipeline.exec());
  let index = 0;
  function next() {
    const [error, value] = result[index++];
    return error ? null : value;
  }
  return [...names].map(name => {
    const row = Object.fromEntries(fields.map(field => [field, next()]));
    const failed24h = next();
    const overdue = next();
    const [age, lockless, stalled] = next() || [];
    return {
      name, ...row, failed24h, overdue,
      oldestActiveMs: row.active && age >= 0 ? age : null,
      lockless: lockless >= 0 ? lockless : null,
      stalled: stalled >= 0 ? stalled : null,
    };
  });
}

function startRedisCacheMetrics(redis, role) {
  let running = false;
  let stopped = false;
  const heartbeat = () => publishSnapshot('runtime', role, { pid: process.pid });
  heartbeat();
  const timer = setInterval(async () => {
    heartbeat();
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
