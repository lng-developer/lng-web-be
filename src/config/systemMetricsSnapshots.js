const config = require('./index');
const { createHash } = require('node:crypto');
const { getRedisClient } = require('./redis');

const roles = ['api', 'api-blue', 'api-green', 'worker', 'scheduler', 'combined'];
const kinds = ['mongo', 'cache', 'redis', 'queues'];
const key = (kind, role) => {
  const namespace = createHash('sha256').update(config.database.uri.split('?')[0].replace(/^mongodb(?:\+srv)?:\/\/(?:[^@]*@)?/, '')).digest('hex');
  return `lng:system-metrics:v1:${namespace}:${kind}:${role}`;
};

function publishSnapshot(kind, role, data) {
  if (!config.redis?.enabled) return;
  const slot = process.env.LNG_RELEASE_SLOT;
  const label = role === 'api' && ['blue', 'green'].includes(slot) ? `api-${slot}` : role;
  try {
    const redis = getRedisClient();
    if (redis.status === 'ready') {
      void redis.set(key(kind, label), JSON.stringify({ role: label, sampledAt: new Date().toISOString(), data }), 'EX', 180).catch(() => {});
    }
  } catch {
    // Telemetry must never interrupt a database operation.
  }
}

async function readSnapshots() {
  if (!config.redis?.enabled) return null;
  const redis = getRedisClient();
  if (redis.status !== 'ready') return null;
  let timer;
  try {
    const keys = kinds.flatMap(kind => roles.map(role => key(kind, role)));
    const values = await Promise.race([redis.mget(...keys), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('metrics read timeout')), 1000);
      timer.unref();
    })]);
    const samples = { mongo: [], cache: [], redis: [], queues: [] };
    for (let i = 0; i < values.length; i++) {
      if (!values[i]) continue;
      try {
        const row = JSON.parse(values[i]);
        if (Date.now() - Date.parse(row.sampledAt) <= 180000) samples[kinds[Math.floor(i / roles.length)]].push(row);
      } catch { /* Ignore malformed samples. */ }
    }
    return samples;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

module.exports = { publishSnapshot, readSnapshots };
