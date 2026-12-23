const config = require('./index');
const { createHash } = require('node:crypto');
const { getRedisClient } = require('./redis');

const kinds = ['runtime', 'mongo', 'cache', 'redis', 'queues'];
function runtimeLabel(role) {
  const slot = process.env.LNG_RELEASE_SLOT;
  return role === 'api' && ['blue', 'green'].includes(slot) ? `api-${slot}` : role;
}
const key = (kind, role) => {
  const namespace = createHash('sha256').update(config.database.uri.split('?')[0].replace(/^mongodb(?:\+srv)?:\/\/(?:[^@]*@)?/, '')).digest('hex');
  return `lng:system-metrics:v1:${namespace}:${kind}:${role}`;
};

function publishSnapshot(kind, role, data) {
  if (!config.redis?.enabled) return;
  const label = runtimeLabel(role);
  try {
    const redis = getRedisClient();
    if (redis.status === 'ready') {
      const sample = { role: label, pid: process.pid, sampledAt: new Date().toISOString(), data };
      void redis.set(key(kind, label), JSON.stringify(sample), 'EX', 180).catch(() => {});
    }
  } catch {
    // Telemetry must never interrupt a database operation.
  }
}

async function readSnapshots() {
  if (!config.redis?.enabled) return null;
  let timer;
  try {
    const redis = getRedisClient();
    if (redis.status !== 'ready') return null;
    // The responding API is the routed slot. Ignore the standby during a cutover.
    const roles = config.runtime.role === 'combined' ? ['combined'] : [runtimeLabel('api'), 'worker', 'scheduler'];
    const keys = kinds.flatMap(kind => roles.map(role => key(kind, role)));
    const values = await Promise.race([redis.mget(...keys), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('metrics read timeout')), 1000);
      timer.unref();
    })]);
    const samples = { roles, runtime: [], mongo: [], cache: [], redis: [], queues: [] };
    for (let i = 0; i < values.length; i++) {
      if (!values[i]) continue;
      try {
        const row = JSON.parse(values[i]);
        const role = roles[i % roles.length];
        const kind = kinds[Math.floor(i / roles.length)];
        const age = Date.now() - Date.parse(row.sampledAt);
        if (row.role !== role || !(age >= 0 && age < 180000)) continue;
        if (kind === 'runtime') {
          if (row.pid !== row.data?.pid || !Number.isSafeInteger(row.pid) || row.pid <= 0) continue;
        } else if (!samples.runtime.some(sample => sample.role === role && sample.data.pid === row.pid)) continue;
        samples[kind].push({ role, sampledAt: row.sampledAt, data: row.data });
      } catch { /* Ignore malformed samples. */ }
    }
    return samples;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

module.exports = { publishSnapshot, readSnapshots };
