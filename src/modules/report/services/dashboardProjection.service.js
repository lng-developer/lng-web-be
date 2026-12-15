const { reportDayStart, reportDateKey } = require('../../../shared/utils/reportTimeZone');
const finance = require('../../finance/public');
const repository = require('../repositories/dashboardDaily.repository');
const { toFinanceDailyProfitDto, toSellerRankingDto } = require('../dtos/report.dto');
const { withSellerAvatars } = require('./report.service');

const nextDate = date => new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
const key = (zone, date) => 'v1:' + zone + ':' + date;
const startOf = (value, zone) => reportDayStart(reportDateKey(value, zone), zone);
const endOf = (date, zone) => new Date(reportDayStart(nextDate(date), zone).getTime() - 1);

function canProject({ dateFrom, dateTo, previousDateFrom, financeDateFrom, timeZone }) {
  if (!previousDateFrom || !dateTo || !dateFrom) return false;
  const first = financeDateFrom || previousDateFrom;
  return first <= previousDateFrom && dateTo - first <= 370 * 86400000 &&
    [first, dateFrom, previousDateFrom].every(value => +startOf(value, timeZone) === +value) &&
    +endOf(reportDateKey(dateTo, timeZone), timeZone) === +dateTo;
}

function rank(sellers, start, previous) {
  const groups = new Map();
  for (const row of sellers) {
    if (row.date < previous || row.sellerEmployeeCode === 'UNASSIGNED') continue;
    const id = JSON.stringify([row.sellerEmployeeCode, row.currency]);
    const entry = groups.get(id) || {
      sellerEmployeeCode: row.sellerEmployeeCode, currency: row.currency,
      itemCount: 0, revenueAmount: 0, previousRevenueAmount: null,
    };
    if (row.date >= start) {
      entry.itemCount += row.itemCount;
      entry.revenueAmount += row.revenueAmount || 0;
      if (row.sellerName && (!entry.sellerName || entry.sellerName < row.sellerName)) entry.sellerName = row.sellerName;
    } else if (!row.missing) {
      entry.previousRevenueAmount = (entry.previousRevenueAmount || 0) + row.revenueAmount;
    }
    groups.set(id, entry);
  }
  const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
  return [...groups.values()].filter(row => row.revenueAmount > 0).sort((a, b) =>
    b.revenueAmount - a.revenueAmount || compare(a.sellerEmployeeCode, b.sellerEmployeeCode) || compare(a.currency, b.currency));
}

async function refreshDays({ dateFrom, dateTo, timeZone }, { persist = true, force = false } = {}) {
  const dates = [];
  const last = reportDateKey(dateTo, timeZone);
  for (let date = reportDateKey(dateFrom, timeZone); date <= last; date = nextDate(date)) dates.push(date);
  const query = { dateFrom, dateTo, timeZone, dateBasis: 'ORDERED_AT' };
  const [cached, versions] = await Promise.all([
    persist ? repository.findDays(dates.map(date => key(timeZone, date))) : [],
    finance.dashboardRevisions(query),
  ]);
  const byDate = new Map(cached.map(day => [day.date, day]));
  const sources = versions.map(rows => new Map(rows.map(row => [row._id, row])));
  const revision = date => JSON.stringify(sources.map(index => index.get(date)));
  // Reconcile periodically even for legacy writes that bypass Mongoose timestamps.
  const cutoff = Date.now() - 24 * 3600000;
  const dirty = dates.filter(date => {
    const day = byDate.get(date);
    return force || !day || day.revision !== revision(date) || +day.builtAt < cutoff;
  });
  for (let i = 0; i < dirty.length;) {
    const batch = [dirty[i++]];
    while (batch.length < 31 && dirty[i] === nextDate(batch.at(-1))) batch.push(dirty[i++]);
    const builtAt = new Date();
    const { daily, sellers } = await finance.dashboardDays({
      ...query, dateFrom: reportDayStart(batch[0], timeZone), dateTo: endOf(batch.at(-1), timeZone),
    });
    const days = batch.map(date => ({
      _id: key(timeZone, date), date, builtAt, revision: revision(date),
      daily: daily.filter(row => row.date === date).map(toFinanceDailyProfitDto),
      sellers: sellers.filter(row => row.date === date),
    }));
    if (persist) await repository.publishDays(days);
    for (const day of days) byDate.set(day.date, day);
  }
  return dates.map(date => byDate.get(date));
}

async function readProjection(query, options) {
  const { timeZone, previousDateFrom, dateFrom, salesChannelCode } = query;
  const days = await refreshDays({ ...query, dateFrom: query.financeDateFrom || previousDateFrom }, options);
  const matches = row => !salesChannelCode || row.salesChannelCode === salesChannelCode;
  const ranking = rank(days.flatMap(day => day.sellers).filter(matches),
    reportDateKey(dateFrom, timeZone), reportDateKey(previousDateFrom, timeZone));
  return {
    dailyProfit: days.flatMap(day => day.daily).filter(matches),
    sellerRanking: (await withSellerAvatars(ranking)).map(toSellerRankingDto),
  };
}

module.exports = { canProject, readProjection, refreshDays };
