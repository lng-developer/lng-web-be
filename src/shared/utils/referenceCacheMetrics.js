const logger = require('./logger');

const counters = new Map();

function recordCacheRead(name, outcome) {
  if (!counters.has(name)) counters.set(name, { hit: 0, miss: 0, fallback: 0 });
  counters.get(name)[outcome]++;
}

function reportCacheReads(role) {
  const rows = [];
  for (const [name, { hit, miss, fallback }] of counters) {
    const total = hit + miss + fallback;
    const metrics = {
      role, pid: process.pid, name, hit, miss, fallback,
      hitRatePct: total ? Math.round(hit * 10000 / total) / 100 : null,
    };
    logger.info('reference_cache_metrics', metrics);
    rows.push(metrics);
  }
  counters.clear();
  return rows;
}

module.exports = { recordCacheRead, reportCacheReads };
