const { createHash, randomUUID } = require('node:crypto');
const config = require('../../config');
const { getRedisClient } = require('../../config/redis');
const logger = require('./logger');
const shareInFlight = require('./shareInFlight');
const { recordCacheRead } = require('./referenceCacheMetrics');

const digest = value => createHash('sha256').update(value).digest('hex');
const pending = new Map();

// A slow cache must not hold up the database or change timeout policy for BullMQ.
async function bounded(command) {
  let timer;
  try {
    return await Promise.race([command, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis cache timeout')), 200);
      timer.unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function createReferenceCache(name, ttlSeconds) {
  const enabled = config.redis?.enabled && config.referenceCacheEnabled;
  if (!enabled) return { read: (_, load) => load(), invalidate: async () => {} };

  const database = config.database.uri.split('?')[0].replace(/^mongodb(?:\+srv)?:\/\/(?:[^@]*@)?/, '');
  const prefix = `lng:ref:v1:{${digest(database)}:${name}}`;
  const versionKey = `${prefix}:version`;
  let retryOnReady = false;

  async function read(params, load, cacheable = () => true) {
    const key = `${prefix}:${digest(JSON.stringify(params))}`;
    let redis;
    let version;
    try {
      redis = getRedisClient();
      if (redis.status !== 'ready') {
        recordCacheRead(name, 'fallback');
        return shareInFlight(pending, key, load);
      }
      const [current, raw] = await bounded(redis.mget(versionKey, key));
      version = current;
      if (!version) {
        const token = randomUUID();
        const won = await bounded(redis.set(versionKey, token, 'EX', ttlSeconds * 2, 'NX'));
        version = won ? token : await bounded(redis.get(versionKey));
      } else if (raw) {
        try {
          const entry = JSON.parse(raw);
          if (entry.version === version && entry.value != null) {
            recordCacheRead(name, 'hit');
            return entry.value;
          }
        } catch {
          // Replace a malformed entry on this read.
        }
      }
    } catch {
      recordCacheRead(name, 'fallback');
      return shareInFlight(pending, key, load);
    }

    recordCacheRead(name, 'miss');
    // A write retires the generation even if an earlier database read finishes later.
    return shareInFlight(pending, `${key}:${version}`, async () => {
      const value = await load();
      if (version && value != null && cacheable(value)) {
        try {
          await bounded(redis.set(key, JSON.stringify({ version, value }), 'EX', ttlSeconds));
        } catch {
          logger.warn('reference_cache_fill_failed', { name });
        }
      }
      return value;
    });
  }

  async function invalidate() {
    try {
      const redis = getRedisClient();
      if (redis.status !== 'ready') {
        if (!retryOnReady && redis.status !== 'wait' && redis.status !== 'end') {
          retryOnReady = true;
          redis.once('ready', () => {
            retryOnReady = false;
            void invalidate();
          });
        }
        return;
      }
      await bounded(redis.del(versionKey));
    } catch {
      logger.warn('reference_cache_invalidation_failed', { name });
    }
  }

  return { read, invalidate };
}

module.exports = createReferenceCache;
