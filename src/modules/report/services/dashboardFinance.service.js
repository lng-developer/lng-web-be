const { createHash } = require('node:crypto');
const config = require('../../../config');
const redis = require('../../../config/redis');
const logger = require('../../../shared/utils/logger');
const shareInFlight = require('../../../shared/utils/shareInFlight');
const projection = require('./dashboardProjection.service');
const report = require('./report.service');

const pending = new Map();
const TTL_SECONDS = 25;
const fields = ['dailyProfit', 'sellerRanking'];

async function loadLive(query, user) {
  const { dateFrom, dateTo, salesChannelCode, previousDateFrom, financeDateFrom, timeZone } = query;
  const filters = { dateFrom, dateTo, salesChannelCode, timeZone, dateBasis: 'ORDERED_AT' };
  const results = await Promise.allSettled([
    report.getFinanceDailyProfit({ ...filters, dateFrom: financeDateFrom || previousDateFrom || dateFrom }, user),
    report.getFinanceBySeller({ ...filters, rankingCompareFrom: previousDateFrom, includeSellerAvatars: true }, user),
  ]);
  return Object.fromEntries(results.map((result, index) => [fields[index], result]));
}

function fulfilled(data) {
  return Object.fromEntries(fields.map(name => [name, { status: 'fulfilled', value: data[name] }]));
}

function sameRows(left, right) {
  const normalize = rows => rows.map(row => JSON.stringify(row)).sort();
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

async function loadGlobal(query, user, mode) {
  if (mode === 'off' || !projection.canProject(query)) return loadLive(query, user);
  const projected = projection.readProjection(query).catch(error => {
    logger.warn('Dashboard projection failed, using live reports', { code: error.code });
    return null;
  });
  if (mode === 'shadow') {
    const [live, candidate] = await Promise.all([loadLive(query, user), projected]);
    if (candidate) {
      for (const field of fields) {
        if (live[field].status === 'fulfilled' && !sameRows(live[field].value, candidate[field])) {
          logger.warn('Dashboard projection mismatch', { field, timeZone: query.timeZone });
        }
      }
    }
    return live;
  }
  const candidate = await projected;
  return candidate ? fulfilled(candidate) : loadLive(query, user);
}

function readFinance(query, user) {
  // Scope resolution may depend on current team membership. Never reuse global data for scoped readers.
  if (!report.hasGlobalReportRead(user)) return loadLive(query, user);
  const mode = config.dashboardProjectionMode || 'off';
  const hash = createHash('sha256').update(JSON.stringify([config.database.uri, mode, query])).digest('hex');
  const key = 'dashboard:global:v1:' + hash;
  return shareInFlight(pending, key, async () => {
    const client = config.redis.enabled && mode !== 'shadow' ? redis.getRedisClient() : null;
    if (client?.status === 'ready') {
      try {
        const raw = await client.get(key);
        const cached = raw && JSON.parse(raw);
        if (cached && fields.every(name => Array.isArray(cached[name]))) {
          return { ...fulfilled(cached), asOf: cached.asOf };
        }
      } catch { /* A cache miss must not make the dashboard unavailable. */ }
    }
    const asOf = new Date().toISOString();
    const data = await loadGlobal(query, user, mode);
    if (client?.status === 'ready' && fields.every(name => data[name].status === 'fulfilled')) {
      const value = { asOf, dailyProfit: data.dailyProfit.value, sellerRanking: data.sellerRanking.value };
      await client.set(key, JSON.stringify(value), 'EX', TTL_SECONDS).catch(() => {});
    }
    return { ...data, asOf };
  });
}

module.exports = { readFinance };
