const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { normalizePagination, getPaginationOffset } = require('../../../shared/utils/pagination');
const { reportDateKey, resolveReportTimeZone } = require('../../../shared/utils/reportTimeZone');
const { accessibleShopIds } = require('./financeAccess.service');
const { listForecastSources } = require('./financeForecastSource.service');
const { reconcileForecast } = require('./financeForecastReconciliation');
const { toForecastItemDto, toForecastShopDto } = require('../dtos/financeForecast.dto');

const { financePermissions } = require('../constants/finance.constants');
const { applyForecastDecisions } = require('./refundConflictGroups');

const metrics = {
  DEFERRED: 'deferred', DAYS_7: 'days7', DAYS_14: 'days14', DAYS_30: 'days30',
  WEEK_1: 'week1', WEEK_2: 'week2', DAYS_15_TO_30: 'days15To30', LATER: 'later',
  OVERDUE: 'overdue', UNSCHEDULED: 'unscheduled', REVIEW: 'review', CONFLICT: 'conflict',
};

function emptySummary(currency) {
  const summary = { currency };
  for (const metric of Object.values(metrics)) summary[metric] = { amount: 0, count: 0 };
  return summary;
}

function bucketsFor({ bucket, refundConflict }) {
  if (refundConflict) return ['REVIEW', 'CONFLICT'];
  switch (bucket) {
    case 'REVIEW': return ['REVIEW'];
    case 'CONFLICT': return ['DEFERRED', 'REVIEW', 'CONFLICT'];
    case 'WEEK_1': return ['DEFERRED', bucket, 'DAYS_7', 'DAYS_14', 'DAYS_30'];
    case 'WEEK_2': return ['DEFERRED', bucket, 'DAYS_14', 'DAYS_30'];
    case 'DAYS_15_TO_30': return ['DEFERRED', bucket, 'DAYS_30'];
    default: return ['DEFERRED', bucket];
  }
}

function addValue(metric, amount) {
  metric.count += 1;
  metric.amount += amount;
}

function orderKey(row) {
  if (!row.externalOrderId || row.externalOrderId === '---') return null;
  return JSON.stringify([row.shopId, row.marketplaceCode, row.currency, row.externalOrderId]);
}

function groupOrders(rows) {
  const byOrder = Map.groupBy(rows, row => orderKey(row) ?? row.id);
  return Array.from(byOrder.values(), group => group.length === 1 ? group[0] : {
    ...group[0], id: `order:${group[0].id}`, children: group,
    amount: group.reduce((sum, row) => sum + row.amount, 0),
  });
}

async function getForecast(query = {}, auth = {}, now = new Date()) {
  const shopIds = accessibleShopIds(auth);
  const writable = auth.accountId && auth.tokenType !== 'EXTENSION' ? accessibleShopIds(auth, financePermissions.WRITE) : [];
  if (shopIds && (!shopIds.length || (query.shopId && !shopIds.includes(query.shopId)))) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  const timeZone = resolveReportTimeZone(query.timeZone);
  const asOfDate = reportDateKey(now, timeZone);
  const { shopId, marketplaceCode, currency } = query;
  const sources = await listForecastSources({ shopIds, shopId, marketplaceCode, currency, now });
  const shops = [];
  const summaries = new Map();
  const days = new Map();
  const items = [];
  const selected = query.bucket || (query.reason ? 'REVIEW' : 'DEFERRED');
  const search = query.externalOrderId?.toUpperCase();
  for (const source of sources) {
    const id = String(source.shopId);
    if ((shopIds && !shopIds.includes(id)) || (shopId && shopId !== id)
      || (marketplaceCode && marketplaceCode !== source.marketplaceCode)
      || (currency && currency !== source.currency)) continue;
    const summary = emptySummary(source.currency);
    const include = source.status === 'CURRENT' || (source.status === 'STALE' && shopId);
    const adjusted = await applyForecastDecisions(source, !writable || writable.includes(id));
    const rows = source.status === 'MISSING' ? [] : await reconcileForecast(adjusted, timeZone, asOfDate);
    if (include && !summaries.has(source.currency)) summaries.set(source.currency, emptySummary(source.currency));
    for (const row of rows) {
      const buckets = bucketsFor(row);
      for (const bucket of buckets) {
        addValue(summary[metrics[bucket]], row.amount);
        if (include) addValue(summaries.get(source.currency)[metrics[bucket]], row.amount);
      }
      if (!include) continue;
      if (!row.reason && row.releaseDate && row.releaseDate >= asOfDate) {
        const key = `${row.currency}:${row.releaseDate}`;
        if (!days.has(key)) {
          days.set(key, { currency: row.currency, date: row.releaseDate, amount: 0, count: 0, orders: new Set() });
        }
        const day = days.get(key);
        addValue(day, row.amount);
        const order = orderKey(row);
        if (order) day.orders.add(order);
      }
      if (buckets.includes(selected)
        && (!query.releaseDate || (!row.reason && query.releaseDate === row.releaseDate))
        && (!query.reason || row.reason === query.reason)
        && (!search || row.externalOrderId?.toUpperCase().includes(search))) items.push(row);
    }
    shops.push(toForecastShopDto(source, summary));
  }
  const daily = Array.from(days.values(), ({ orders, ...day }) => ({ ...day, orderCount: orders.size }))
    .sort((a, b) => a.date.localeCompare(b.date));
  items.sort((a, b) => (a.releaseDate || 'z').localeCompare(b.releaseDate || 'z') || a.id.localeCompare(b.id));
  const results = query.groupBy === 'ORDER' ? groupOrders(items) : items;
  const { page, limit } = normalizePagination(query);
  const offset = getPaginationOffset({ page, limit });
  return {
    timeZone, asOfDate, shops, daily, summaryByCurrency: [...summaries.values()],
    items: results.slice(offset, offset + limit).map(toForecastItemDto),
    pagination: { page, limit, total: results.length, totalPages: Math.ceil(results.length / limit) },
  };
}

module.exports = { getForecast };
