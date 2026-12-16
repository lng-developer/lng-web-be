const { readFinance } = require('./dashboardFinance.service');
const auth = require('../../auth/public');
const catalog = require('../../catalog/public');
const order = require('../../order/public');
const finance = require('../../finance/public');
const report = require('./report.service');
const logger = require('../../../shared/utils/logger');

async function getOverview(query, context) {
  const scopes = (context.scopes || []).filter(auth.isScopeActive);
  const user = { ...context, scopes };
  const permissions = new Set([...(user.permissions || []), ...scopes.flatMap(scope => scope.permissions || [])]);
  const { dateFrom, dateTo, previousDateFrom, previousDateTo, salesChannelCode, month } = query;
  const current = { dateFrom, dateTo, salesChannelCode };
  const sections = {};
  const result = { asOf: new Date().toISOString(), unavailable: [] };
  if (permissions.has('ORDERS:READ') || permissions.has('ORDERS:WRITE')) {
    sections.orderSummary = () => order.getOrderSummary(current, user);
    if (previousDateFrom) {
      sections.previousOrderSummary = () => order.getOrderSummary({
        dateFrom: previousDateFrom, dateTo: previousDateTo, salesChannelCode,
      }, user);
    }
  }
  if (permissions.has('CATALOG:READ') || permissions.has('CATALOG:WRITE')) {
    sections.listingSummary = () => catalog.getListingSummary({ salesChannelCode }, user);
  }
  if (permissions.has('REPORTS:READ')) {
    const data = readFinance(query, user);
    for (const field of ['dailyProfit', 'sellerRanking']) {
      sections[field] = async () => {
        const rows = await data;
        if (rows.asOf) result.asOf = rows.asOf;
        if (rows[field].status === 'rejected') throw rows[field].reason;
        return rows[field].value;
      };
    }
    if (month && report.hasGlobalReportRead(user)) {
      sections.monthlyTarget = () => finance.getMonthlyRevenueTarget(month, user);
    }
  }

  await Promise.all(Object.entries(sections).map(async ([name, read]) => {
    try {
      result[name] = await read();
    } catch (error) {
      result.unavailable.push(name);
      logger.warn('Dashboard section unavailable', { section: name, code: error.code });
    }
  }));
  return result;
}

module.exports = { getOverview };
