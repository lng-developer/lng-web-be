// Dry run by default. Only --apply may publish verified aggregates.
const mongoose = require('mongoose');
mongoose.set('autoCreate', false);
mongoose.set('autoIndex', false);
const config = require('../../../src/config');
const { reportDayStart, ALLOWED_REPORT_TIMEZONES } = require('../../../src/shared/utils/reportTimeZone');
const { readProjection } = require('../../../src/modules/report/services/dashboardProjection.service');
const report = require('../../../src/modules/report/services/report.service');

function parseDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('Invalid calendar day');
  }
  return value;
}

async function run() {
  const [from, to, previous, first = previous] = process.argv.slice(2).filter(arg => arg !== '--apply').map(parseDay);
  const apply = process.argv.includes('--apply');
  if (!(first <= previous && previous < from && from <= to && Date.parse(to) - Date.parse(first) < 366 * 86400000)) {
    throw new Error('Expected FROM TO PREVIOUS_START [FINANCE_START] [--apply], max 366 days');
  }
  const next = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
  await mongoose.connect(config.database.uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 5 });
  const auth = { permissions: ['REPORTS:READ'], system: true };
  for (const timeZone of ALLOWED_REPORT_TIMEZONES) {
    const query = {
      dateFrom: reportDayStart(from, timeZone),
      dateTo: new Date(+reportDayStart(next, timeZone) - 1),
      previousDateFrom: reportDayStart(previous, timeZone),
      financeDateFrom: reportDayStart(first, timeZone), timeZone,
    };
    const common = { timeZone, dateTo: query.dateTo, dateBasis: 'ORDERED_AT' };
    const start = Date.now();
    const [dailyProfit, sellerRanking] = await Promise.all([
      report.getFinanceDailyProfit({ ...common, dateFrom: query.financeDateFrom }, auth),
      report.getFinanceBySeller({
        ...common, dateFrom: query.dateFrom, rankingCompareFrom: query.previousDateFrom, includeSellerAvatars: true,
      }, auth),
    ]);
    const oldMs = Date.now() - start;
    const candidate = await readProjection(query, { persist: false });
    const normalize = rows => JSON.stringify(rows.map(row => JSON.stringify(row)).sort());
    const dailyMatches = normalize(candidate.dailyProfit) === normalize(dailyProfit);
    const rankingMatches = normalize(candidate.sellerRanking) === normalize(sellerRanking);
    console.log(JSON.stringify({
      timeZone, dailyRows: dailyProfit.length, sellers: sellerRanking.length,
      dailyMatches, rankingMatches, oldMs, dryBuildMs: Date.now() - start - oldMs,
    }));
    if (!dailyMatches || !rankingMatches) {
      process.exitCode = 1;
      continue;
    }
    if (apply) {
      await readProjection(query, { force: true });
      console.log('Published ' + timeZone);
    }
  }
}

run().catch(error => {
  console.error('Dashboard comparison failed', error.name, error.code || 'CHECK_ARGUMENTS_AND_CONNECTION');
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
