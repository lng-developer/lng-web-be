const Joi = require('joi');
const config = require('../../../config');

const count = Joi.number().integer().min(0).required();
const optionalCount = count.allow(null);
const pct = Joi.number().min(0).required();
const schemas = {
  runtime: Joi.object({ pid: count.positive() }),
  mongo: Joi.object({
    pid: count.positive(), open: count, inUse: count, idle: count, maxPoolSize: count.positive(),
    peakPoolPct: pct, checkoutP95Ms: optionalCount, checkoutFailures: count,
  }),
  cache: Joi.array().items(Joi.object({
    name: Joi.string().valid('catalog', 'catalog-variants', 'vendors', 'tracking-schedule').required(),
    hit: count, miss: count, fallback: count, hitRatePct: pct.max(100).allow(null),
  })),
  redis: Joi.object({
    usedMemoryBytes: optionalCount, peakMemoryBytes: optionalCount, maxMemoryBytes: optionalCount,
    memoryPct: pct.allow(null), cacheKeys: optionalCount,
  }),
  queues: Joi.array().max(200).items(Joi.object({
    name: Joi.string().max(200).required(), wait: optionalCount, active: optionalCount,
    prioritized: optionalCount, delayed: optionalCount, completed: optionalCount, failed: optionalCount,
    paused: optionalCount, failed24h: optionalCount, overdue: optionalCount,
    oldestActiveMs: optionalCount, lockless: optionalCount, stalled: optionalCount,
  })),
};

function toRuntimeMetricsDto(samples) {
  if (!samples) return null;
  const result = {
    generatedAt: new Date().toISOString(), roles: samples.roles,
    cacheEnabled: config.referenceCacheEnabled, poolEnabled: config.database.poolMetricsEnabled,
  };
  for (const [kind, schema] of Object.entries(schemas)) {
    result[kind] = [];
    for (const { role, sampledAt, data } of samples[kind]) {
      if (typeof sampledAt !== 'string' || !Number.isFinite(Date.parse(sampledAt))) continue;
      const { error, value } = schema.required().validate(data, { convert: false, stripUnknown: true });
      if (!error) result[kind].push({ role, sampledAt, data: value });
    }
  }
  return result;
}

module.exports = { toRuntimeMetricsDto };
