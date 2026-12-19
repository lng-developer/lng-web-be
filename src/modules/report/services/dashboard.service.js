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
  const sectionUser = (code, alias) => user.actionRbac ? auth.projectAction(user, code, [alias]) : user;
  if (permissions.has('ORDERS:READ') || permissions.has('ORDERS:WRITE')) {
    const reader = sectionUser('DASHBOARD:READ_ORDERS', 'ORDERS:READ');
    sections.orderSummary = () => order.getOrderSummary(current, reader);
    if (previousDateFrom) {
      sections.previousOrderSummary = () => order.getOrderSummary({
        dateFrom: previousDateFrom, dateTo: previousDateTo, salesChannelCode,
      }, reader);
    }
  }
  if (permissions.has('CATALOG:READ') || permissions.has('CATALOG:WRITE')) {
    sections.listingSummary = () => catalog.getListingSummary(
      { salesChannelCode }, sectionUser('DASHBOARD:READ_LISTINGS', 'CATALOG:READ'),
    );
  }
  if (permissions.has('REPORTS:READ')) {
    const legacy = user.actionRbac ? null : readFinance(query, user);
    for (const [field, code] of [['dailyProfit', 'DASHBOARD:READ_PROFIT'], ['sellerRanking', 'DASHBOARD:READ_RANKING']]) {
      if (user.actionRbac && !permissions.has(code)) continue;
      sections[field] = async () => {
        const rows = await (legacy || readFinance(query, sectionUser(code, 'REPORTS:READ')));
        if (rows.asOf) result.asOf = rows.asOf;
        if (rows[field].status === 'rejected') throw rows[field].reason;
        return rows[field].value;
      };
    }
    if (month && (user.actionRbac ? permissions.has('REVENUE_TARGETS:READ') : report.hasGlobalReportRead(user))) {
      sections.monthlyTarget = () => finance.getMonthlyRevenueTarget(month, sectionUser('REVENUE_TARGETS:READ', 'REPORTS:READ'));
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
