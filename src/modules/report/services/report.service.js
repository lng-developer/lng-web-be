const { profitStages, salesReportProfit } = require('./reportProfitStages');
const { reportDateKey, reportDayStart } = require('../../../shared/utils/reportTimeZone');
const authPublic = require('../../auth/public');
const financePublic = require('../../finance/public');
const hrPublic = require('../../hr/public');
const organizationPublic = require('../../organization/public');
const orderPublic = require('../../order/public');
const productionPublic = require('../../production/public');
const shopPublic = require('../../shop/public');
const shipmentPublic = require('../../shipment/public');
const vendorSubmissionPublic = require('../../vendorSubmission/public');
const { reportPermissions } = require('../constants/report.constants');
const {
  toAdsChannelPerformanceDto,
  toAdsDailyDto,
  toAdsSellerAttributionDto,
  toAdsSellerDailyDto,
  toBuyerInsightsDto,
  toProductSalesRowDto,
  toFinanceBySellerDto,
  toSellerRankingDto,
  toFinanceCoverageDto,
  toFinanceSellerDailyDto,
  toFinanceByTeamDto,
  toFinanceDailyDto,
  toFinanceDailyProfitDto,
  toFinanceOrderProfitabilityDto,
  toOperationsOverviewDto,
  toVendorPerformanceDto,
} = require('../dtos/report.dto');

const SHOP_SCOPE_TYPE = 'shop';

function hasGlobalReportRead(authContext = {}) {
  if (authPublic.personalSellerAccountId?.(authContext)) return false;
  return (authContext.permissions || []).includes(reportPermissions.READ);
}

function reportAccessConditions(authContext = {}) {
  const sellerAccountId = authPublic.personalSellerAccountId?.(authContext);
  if (sellerAccountId) {
    const allowed = (authContext.permissions || []).includes(reportPermissions.READ)
      || (authContext.scopes || []).some(scope => (scope.permissions || []).includes(reportPermissions.READ));
    return allowed ? [{ sellerAccountId }] : [];
  }
  return (authContext.scopes || [])
    .filter((scope) => (scope.permissions || []).includes(reportPermissions.READ))
    .flatMap((scope) => {
      if (scope.scopeType === 'shop' && scope.scopeId) return [{ shopId: String(scope.scopeId) }];
      if (scope.scopeType === 'department' && scope.scopeId) return [{ departmentId: String(scope.scopeId) }];
      if (scope.scopeType === 'team' && scope.scopeId) return [{ teamId: String(scope.scopeId) }];
      if (scope.scopeType === 'own' && authContext.accountId) {
        return [{ sellerAccountId: String(authContext.accountId) }];
      }
      return [];
    })
    .filter(
      (condition, index, all) =>
        index === all.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(condition)),
    );
}

function applyReportScope(query = {}, authContext = {}, { financeDimensions = false } = {}) {
  if (hasGlobalReportRead(authContext)) return query;
  const conditions = reportAccessConditions(authContext);
  if (financeDimensions) {
    if (!conditions.length) return null;
    const shopIds = conditions.map((condition) => condition.shopId).filter(Boolean);
    if (conditions.length === shopIds.length) {
      if (
        query.shopId &&
        !authPublic.canAccessScope(authContext, reportPermissions.READ, {
          scopeType: SHOP_SCOPE_TYPE,
          scopeId: query.shopId,
        })
      )
        return null;
      return { ...query, shopIds };
    }
    return { ...query, accessOr: conditions };
  }
  const shopIds = conditions.map((condition) => condition.shopId).filter(Boolean);
  if (query.shopId) {
    return authPublic.canAccessScope(authContext, reportPermissions.READ, {
      scopeType: SHOP_SCOPE_TYPE,
      scopeId: query.shopId,
    })
      ? query
      : null;
  }
  if (shopIds.length === 0) {
    if (authContext?.actionRbac && conditions.length > 0) return { ...query, accessOr: conditions };
    return null;
  }
  return { ...query, shopIds };
}

function systemContext(authContext = {}) {
  return { system: true, source: 'REPORT', accountId: authContext.accountId || null };
}

async function resolveScopedAdsQuery(scopedQuery, authContext = {}) {
  if (scopedQuery && ['financialStatus', 'costCoverage', 'costStatus', 'externalOrderId', 'orderId', 'teamId', 'departmentId'].some(key => scopedQuery[key])) return null;
  if (!scopedQuery || hasGlobalReportRead(authContext) || !scopedQuery.accessOr) return scopedQuery;
  const { accessOr, ...query } = scopedQuery;
  const shopIds = accessOr.map((condition) => condition.shopId).filter(Boolean);
  const teamIds = accessOr.map((condition) => condition.teamId).filter(Boolean);
  const departmentIds = accessOr.map((condition) => condition.departmentId).filter(Boolean);
  const accountIds = accessOr.map((condition) => condition.sellerAccountId).filter(Boolean);
  const departmentTeams = await Promise.all(
    departmentIds.map((departmentId) => organizationPublic.listTeamsByDepartment(departmentId)),
  );
  const scopedTeamIds = [
    ...new Set([
      ...teamIds,
      ...departmentTeams
        .flat()
        .map((team) => team.id)
        .filter(Boolean),
    ]),
  ];
  const [teamProfiles, ownProfiles] = await Promise.all([
    scopedTeamIds.length ? hrPublic.listAssignableProfiles({ teamIds: scopedTeamIds, limit: 1000 }) : [],
    Promise.all(accountIds.map((accountId) => hrPublic.getEmployeeProfileByAccountId(accountId))),
  ]);
  const sellerEmployeeCodes = [
    ...new Set([...teamProfiles, ...ownProfiles].map((profile) => profile?.employeeCode).filter(Boolean)),
  ];
  const hasSellerScope = scopedTeamIds.length > 0 || accountIds.length > 0;
  const adsAccessOr = [...shopIds.map((shopId) => ({ shopId })), ...(hasSellerScope ? [{ sellerEmployeeCodes }] : [])];
  return adsAccessOr.length ? { ...query, adsAccessOr } : null;
}

function sellerPerformanceKey(row = {}) {
  return [row.sellerEmployeeCode || 'UNASSIGNED', row.currency || 'USD'].join('|');
}

function operatingScope(row, query) {
  const unsupported = row.currency !== 'USD' || ['shopId', 'shopIds', 'salesChannelCode', 'marketplaceCode', 'financialStatus', 'orderId', 'externalOrderId'].some(key => query[key]);
  const confirmedZero = row.operatingCostCoverage === 'RECORDED' && row.operatingCostAmount === 0;
  return (unsupported && !confirmedZero) || row.operatingCostCoverage === 'MISSING'
    ? { ...row, operatingCostCoverage: 'MISSING', profitAfterOperatingCostsAmount: null } : row;
}

function reportDayCount(query) {
  if (!query.dateFrom || !query.dateTo) return null;
  const key = value => reportDateKey(value, query.timeZone);
  return Math.round((new Date(key(query.dateTo)) - new Date(key(query.dateFrom))) / 86400000) + 1;
}

function sellerDailyKey(row = {}) {
  return [row.date || '', row.sellerEmployeeCode || 'UNASSIGNED', row.currency || 'USD'].join('|');
}

function mergeSellerPerformanceWithAds(sellerRows = [], adsRows = [], { includeAdOnly = false, expectedDays = null } = {}) {
  const rows = new Map((sellerRows || []).map((row) => [sellerPerformanceKey(row), { ...row, ...profitStages(row) }]));
  (adsRows || []).forEach((adsRow) => {
    const key = sellerPerformanceKey(adsRow);
    const current = rows.get(key);
    if (!current && !includeAdOnly) return;
    const row = current || {
      sellerEmployeeCode: adsRow.sellerEmployeeCode || 'UNASSIGNED',
      sellerAccountId: null,
      sellerName: null,
      currency: adsRow.currency || 'USD',
      itemCount: 0,
      revenueAmount: 0,
      baseCostAmount: 0,
      grossProfitAmount: null,
      operatingCostAmount: 0,
      operatingCostDays: 0,
      netProfitAmount: null,
      netMarginBps: null,
      grossMarginBps: null,
      missingCostCount: 0,
    };
    const adSpendAmount = Number(adsRow.spendAmount || 0);
    const totalAdSpendAmount = Number(row.adSpendAmount || 0) + adSpendAmount;
    const grossProfitBeforeRefundAndAds =
      row.grossProfitAmount === null || row.grossProfitAmount === undefined
        ? null
        : Number(row.grossProfitAmount) + Number(row.refundAmount || 0);
    const grossProfitAmount =
      grossProfitBeforeRefundAndAds === null
        ? null
        : grossProfitBeforeRefundAndAds - totalAdSpendAmount;
    const netProfitAmount =
      grossProfitAmount === null
        ? null
        : grossProfitAmount - Number(row.refundAmount || 0) - Number(row.operatingCostAmount || 0);
    rows.set(key, {
      ...row,
      ...profitStages(row, totalAdSpendAmount, expectedDays !== null && new Set(adsRow.dateKeys || []).size === expectedDays),
      adSpendAmount: totalAdSpendAmount,
      grossProfitAmount,
      netProfitAmount,
      grossMarginBps:
        grossProfitAmount !== null && row.revenueAmount > 0
          ? Math.round((grossProfitAmount / row.revenueAmount) * 10000)
          : null,
      netMarginBps:
        netProfitAmount !== null && row.revenueAmount > 0
          ? Math.round((netProfitAmount / row.revenueAmount) * 10000)
          : null,
    });
  });
  return [...rows.values()].sort((left, right) =>
    sellerPerformanceKey(left).localeCompare(sellerPerformanceKey(right)),
  );
}

function teamPerformanceKey(row = {}) {
  return [row.teamId || 'UNASSIGNED', row.currency || 'USD'].join('|');
}

async function getTeamBySellerEmployeeCode(adsRows = []) {
  const employeeCodes = [
    ...new Set((adsRows || []).map((row) => row.sellerEmployeeCode).filter((code) => code && code !== 'UNASSIGNED')),
  ];
  if (!employeeCodes.length) return new Map();

  const profiles = await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes);
  const organizations = await organizationPublic.listAccountOrganizationSummaries(
    profiles.map((profile) => profile.accountId).filter(Boolean),
  );
  const organizationByAccountId = new Map(
    organizations.map((organization) => [String(organization.accountId), organization]),
  );
  return new Map(
    profiles
      .map((profile) => [profile.employeeCode, organizationByAccountId.get(String(profile.accountId))])
      .filter(([, organization]) => organization?.team?.id),
  );
}

function mergeTeamPerformanceWithAds(teamRows = [], adsRows = [], teamBySellerCode = new Map(), expectedDays = null) {
  const rows = new Map((teamRows || []).map((row) => [teamPerformanceKey(row), { ...row, ...profitStages(row) }]));
  const sellersByTeam = new Map();
  const incompleteTeams = new Set();
  (adsRows || []).forEach((adsRow) => {
    const organization = teamBySellerCode.get(adsRow.sellerEmployeeCode);
    if (!organization?.team?.id) return;
    const key = teamPerformanceKey({ teamId: organization.team.id, currency: adsRow.currency });
    if (expectedDays === null || new Set(adsRow.dateKeys || []).size !== expectedDays) incompleteTeams.add(key);
    const current = rows.get(key) || {
      teamId: organization.team.id,
      teamName: organization.team.name,
      teamCode: organization.team.code,
      departmentId: organization.department?.id || null,
      departmentName: organization.department?.name || null,
      departmentCode: organization.department?.code || null,
      currency: adsRow.currency || 'USD',
      itemCount: 0,
      revenueAmount: 0,
      baseCostAmount: 0,
      grossProfitAmount: null,
      operatingCostAmount: 0,
      operatingCostDays: 0,
      netProfitAmount: null,
      netMarginBps: null,
      grossMarginBps: null,
      missingCostCount: 0,
      activeSellerCount: 0,
    };
    const adSpendAmount = Number(adsRow.spendAmount || 0);
    const totalAdSpendAmount = Number(current.adSpendAmount || 0) + adSpendAmount;
    const grossProfitBeforeRefundAndAds =
      current.grossProfitAmount === null || current.grossProfitAmount === undefined
        ? null
        : Number(current.grossProfitAmount) + Number(current.refundAmount || 0);
    const grossProfitAmount =
      grossProfitBeforeRefundAndAds === null
        ? null
        : grossProfitBeforeRefundAndAds - totalAdSpendAmount;
    const netProfitAmount =
      grossProfitAmount === null
        ? null
        : grossProfitAmount - Number(current.refundAmount || 0) - Number(current.operatingCostAmount || 0);
    rows.set(key, {
      ...current,
      ...profitStages(current, totalAdSpendAmount),
      adSpendAmount: totalAdSpendAmount,
      grossProfitAmount,
      netProfitAmount,
      grossMarginBps:
        grossProfitAmount !== null && current.revenueAmount > 0
          ? Math.round((grossProfitAmount / current.revenueAmount) * 10000)
          : null,
      netMarginBps:
        netProfitAmount !== null && current.revenueAmount > 0
          ? Math.round((netProfitAmount / current.revenueAmount) * 10000)
          : null,
    });
    if (!sellersByTeam.has(key)) sellersByTeam.set(key, new Set());
    sellersByTeam.get(key).add(adsRow.sellerEmployeeCode);
  });
  return [...rows.entries()]
    .map(([key, row]) => ({
      ...row,
      ...profitStages(row, row.adSpendAmount ?? null, !incompleteTeams.has(key) && Boolean(row.sellerEmployeeCodes?.length) && row.sellerEmployeeCodes.every(code => sellersByTeam.get(key)?.has(code))),
      activeSellerCount: Math.max(Number(row.activeSellerCount || 0), sellersByTeam.get(key)?.size || 0),
    }))
    .sort((left, right) => teamPerformanceKey(left).localeCompare(teamPerformanceKey(right)));
}
async function summarizeProduction(scopedQuery, authContext) {
  const { shopIds, ...query } = scopedQuery;
  if (!shopIds || shopIds.length === 0) {
    return productionPublic.summarizeTasks(query, systemContext(authContext));
  }

  const summaries = await Promise.all(
    shopIds.map((shopId) => productionPublic.summarizeTasks({ ...query, shopId }, systemContext(authContext))),
  );

  return summaries.reduce(
    (result, summary) => {
      Object.entries(summary || {}).forEach(([key, value]) => {
        if (key === 'blockers') return;
        result[key] = (result[key] || 0) + (Number(value) || 0);
      });
      Object.entries(summary?.blockers || {}).forEach(([key, value]) => {
        result.blockers[key] = (result.blockers[key] || 0) + (Number(value) || 0);
      });
      return result;
    },
    { blockers: {} },
  );
}

async function getFinanceDaily(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  const result = scopedQuery
    ? (await financePublic.summarizeDaily(scopedQuery, systemContext(authContext))).map(toFinanceDailyDto)
    : [];
  return result;
}

async function getFinanceCoverage(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  const result = scopedQuery ? await financePublic.summarizeQuality(scopedQuery, systemContext(authContext)) : [];
  return result.map(toFinanceCoverageDto);
}

async function getProductSales({ month, timeZone, dateFrom, dateTo, includeVendorBreakdown }, authContext) {
  if (month) {
    const firstDay = `${month}-01`;
    const nextMonth = new Date(firstDay);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    dateFrom = reportDayStart(firstDay, timeZone);
    const endExclusive = reportDayStart(nextMonth.toISOString().split('T')[0], timeZone).getTime();
    dateTo = new Date(endExclusive - 1);
  }
  const scoped = applyReportScope({ dateFrom, dateTo, includeVendorBreakdown }, authContext);
  if (!scoped) return [];
  const rows = await orderPublic.summarizeProductSales(scoped);
  return rows.map(toProductSalesRowDto);
}

async function getBuyerInsights(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext);
  if (!scopedQuery) return toBuyerInsightsDto();
  return toBuyerInsightsDto(await orderPublic.summarizeBuyerInsights(scopedQuery, systemContext(authContext)));
}

function channelKey(row = {}) {
  return [row.salesChannelCode || '', row.marketplaceCode || '', row.currency || ''].join('|');
}

async function getAdsChannelPerformance(query = {}, authContext) {
  const reportQuery = applyReportScope(query, authContext, { financeDimensions: true });
  const scopedQuery = await resolveScopedAdsQuery(reportQuery, authContext);
  if (!scopedQuery) {
    return [];
  }
  const [adsRows, buyerRows] = await Promise.all([
    financePublic.summarizeAdsByChannel(scopedQuery, systemContext(authContext)),
    reportQuery.accessOr ? Promise.resolve([]) : orderPublic.summarizeNewBuyersByChannel(scopedQuery, systemContext(authContext)),
  ]);
  const buyersByChannel = new Map((buyerRows || []).map((row) => [channelKey(row), Number(row.newBuyerCount || 0)]));
  const result = (adsRows || []).map((row) =>
    // shortcut: buyer acquisition is not SKU-attributed yet; keep it unavailable for Seller scopes.
    toAdsChannelPerformanceDto({ ...row, newBuyerCount: reportQuery.accessOr ? null : buyersByChannel.get(channelKey(row)) || 0 }),
  );
  return result;
}

async function getAdsSellerAttribution(query = {}, authContext) {
  const scopedQuery = await resolveScopedAdsQuery(applyReportScope(query, authContext, { financeDimensions: true }), authContext);
  const result = scopedQuery
    ? (await financePublic.summarizeAdsBySeller(scopedQuery, systemContext(authContext))).map(toAdsSellerAttributionDto)
    : [];
  return result;
}

async function getAdsDaily(query = {}, authContext) {
  const scopedQuery = await resolveScopedAdsQuery(applyReportScope(query, authContext, { financeDimensions: true }), authContext);
  const result = scopedQuery
    ? (await financePublic.summarizeAdsDaily(scopedQuery, systemContext(authContext))).map(toAdsDailyDto)
    : [];
  return result;
}

async function getAdsSellerDaily(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  const adsQuery = await resolveScopedAdsQuery(scopedQuery, authContext);
  if (!adsQuery) return [];
  const rows = await financePublic.summarizeAdsSellerDaily(adsQuery, systemContext(authContext));
  const employeeCodes = [
    ...new Set(rows.map((row) => row.sellerEmployeeCode).filter((code) => code && code !== 'UNASSIGNED')),
  ];
  const profiles = await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes);
  const sellerNameByCode = new Map(profiles.map((profile) => [profile.employeeCode, profile.fullName || null]));
  return rows.map((row) =>
    toAdsSellerDailyDto({ ...row, sellerName: sellerNameByCode.get(row.sellerEmployeeCode) || null }),
  );
}

async function getFinanceDailyProfit(query = {}, authContext) {
  const reportQuery = applyReportScope(query, authContext, { financeDimensions: true });
  const adsQuery = await resolveScopedAdsQuery(reportQuery, authContext);
  const scopedQuery = reportQuery ? { ...reportQuery, ...(adsQuery || { excludeAds: true }) } : null;
  const result = scopedQuery
    ? (await financePublic.summarizeDailyProfit(scopedQuery, systemContext(authContext))).map(toFinanceDailyProfitDto)
    : [];
  return result;
}

async function orderProfitabilityQuery(query, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  if (scopedQuery && (query.batchSearch || query.search)) {
    const batchReferences = query.batchSearch ? await orderPublic.resolveBatchSearch(query.batchSearch)
      : await orderPublic.resolveSearch(query.search);
    const orderItemIds = [...new Set(batchReferences.filter(ref => ref.orderItemId).map(ref => String(ref.orderItemId)))];
    return { ...scopedQuery, orderItemIds, ...(query.batchSearch && { batchReferences }) };
  }
  if (!scopedQuery || !query.externalOrderId) return scopedQuery;
  const orderItemIds = await orderPublic.findItemIds({ externalOrderId: query.externalOrderId });
  return orderItemIds?.length ? { ...scopedQuery, orderItemIds } : null;
}

async function getFinanceOrderProfitability(query = {}, authContext) {
  const financeQuery = await orderProfitabilityQuery(query, authContext);
  if (!financeQuery) {
    return { ...(query.batchSearch ? { batchMatched: [] } : {}), items: [], pagination: { total: 0, page: query.page || 1, limit: query.limit || 20 }, summaryByCurrency: [] };
  }
  const result = await financePublic.summarizeOrderProfitability(
    financeQuery,
    systemContext(authContext),
  );
  return { ...result, items: (result.items || []).map(toFinanceOrderProfitabilityDto) };
}

async function withSellerAvatars(rows) {
  const employeeCodes = [...new Set(rows.map(row => row.sellerEmployeeCode).filter(code => code && code !== 'UNASSIGNED'))];
  const profiles = employeeCodes.length ? await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes) : [];
  const avatarByCode = new Map(profiles.map(profile => [profile.employeeCode, profile.avatarUrl]));
  return rows.map(row => ({ ...row, sellerAvatarUrl: avatarByCode.get(row.sellerEmployeeCode) || null }));
}

async function getFinanceBySeller({ includeSellerAvatars, ...query } = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  if (!scopedQuery) {
    return [];
  }
  if (query.rankingCompareFrom) {
    const ranking = await financePublic.summarizeSellerRanking(scopedQuery, systemContext(authContext));
    return (includeSellerAvatars ? await withSellerAvatars(ranking) : ranking).map(toSellerRankingDto);
  }
  const adsQuery = await resolveScopedAdsQuery(scopedQuery, authContext);
  const canReadAdsForScope = Boolean(adsQuery);
  const [sellerRows, adsRows] = await Promise.all([
    financePublic.summarizeBySeller(scopedQuery, systemContext(authContext)),
    canReadAdsForScope ? financePublic.summarizeAdsBySeller(adsQuery, systemContext(authContext)) : Promise.resolve([]),
  ]);
  const rows = mergeSellerPerformanceWithAds(sellerRows, adsRows, {
    includeAdOnly: canReadAdsForScope,
    expectedDays: reportDayCount(query),
  });
  const sellers = includeSellerAvatars ? await withSellerAvatars(rows) : rows;
  return sellers.map(row => toFinanceBySellerDto(operatingScope(row, scopedQuery)));
}

async function getFinanceSellerDaily(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  if (!scopedQuery) return [];
  const adsQuery = await resolveScopedAdsQuery(scopedQuery, authContext);
  const canReadAdsForScope = Boolean(adsQuery);
  const [sellerRows, adsRows, zeroDays] = await Promise.all([
    financePublic.summarizeSellerDaily(scopedQuery, systemContext(authContext)),
    canReadAdsForScope
      ? financePublic.summarizeAdsSellerDaily(adsQuery, systemContext(authContext))
      : Promise.resolve([]),
    canReadAdsForScope ? financePublic.listConfirmedZeroAdsDays(scopedQuery) : Promise.resolve([]),
  ]);
  const rows = new Map((sellerRows || []).map((row) => [sellerDailyKey(row), { ...row, ...profitStages(row), adSpendAmount: 0 }]));
  const sellerNameByCode = new Map();
  const sellerAccountIdByCode = new Map();
  (sellerRows || []).forEach((row) => {
    if (row.sellerEmployeeCode && row.sellerName) {
      sellerNameByCode.set(row.sellerEmployeeCode, row.sellerName);
    }
    if (row.sellerEmployeeCode && row.sellerAccountId) {
      sellerAccountIdByCode.set(row.sellerEmployeeCode, row.sellerAccountId);
    }
  });

  const missingEmployeeCodes = [
    ...new Set(
      (adsRows || [])
        .map((r) => r.sellerEmployeeCode)
        .filter((code) => code && code !== 'UNASSIGNED' && (!sellerNameByCode.has(code) || !sellerAccountIdByCode.has(code))),
    ),
  ];
  if (missingEmployeeCodes.length) {
    const profiles = await hrPublic.listEmployeeProfilesByEmployeeCodes(missingEmployeeCodes);
    profiles.forEach((p) => {
      if (p.employeeCode && p.fullName) {
        sellerNameByCode.set(p.employeeCode, p.fullName);
      }
      if (p.employeeCode && p.accountId) sellerAccountIdByCode.set(p.employeeCode, p.accountId);
    });
  }

  const adsOnlyCosts = await financePublic.resolveOperatingCosts((adsRows || [])
    .filter(row => !rows.has(sellerDailyKey(row)))
    .map(row => ({ sellerAccountId: sellerAccountIdByCode.get(row.sellerEmployeeCode), date: row.date })), query.timeZone);

  (adsRows || []).forEach((adsRow) => {
    const key = sellerDailyKey(adsRow);
    const current = rows.get(key);
    const adSpendAmount = Number(adsRow.adSpendAmount ?? adsRow.spendAmount ?? 0);
    if (!current) {
      const accountId = sellerAccountIdByCode.get(adsRow.sellerEmployeeCode) || null;
      const costKey = `${accountId}|${adsRow.date}`;
      const hasOperatingCost = adsOnlyCosts.has(costKey);
      const operatingCostAmount = adsOnlyCosts.get(costKey) ?? 0;
      const operatingCostCoverage = hasOperatingCost ? 'RECORDED' : 'MISSING';
      rows.set(key, {
        date: adsRow.date,
        sellerEmployeeCode: adsRow.sellerEmployeeCode || 'UNASSIGNED',
        sellerAccountId: accountId,
        sellerName: sellerNameByCode.get(adsRow.sellerEmployeeCode) || null,
        currency: adsRow.currency || 'USD',
        itemCount: 0,
        orderCount: 0,
        revenueAmount: 0,
        baseCostAmount: 0,
        totalCostAmount: 0,
        additionalFulfillmentCostAmount: 0,
        marketplaceFeeAmount: 0,
        cancelledRevenueAdjustmentAmount: 0,
        refundAmount: 0,
        discountAmount: 0,
        taxAmount: 0,
        ...profitStages({ grossProfitAmount: 0, operatingCostCoverage, operatingCostAmount }, adSpendAmount), operatingCostCoverage,
        grossProfitAmount: -adSpendAmount,
        partialGrossProfitAmount: -adSpendAmount,
        operatingCostAmount,
        adSpendAmount,
        netProfitAmount: -adSpendAmount - operatingCostAmount,
        partialNetProfitAmount: -adSpendAmount - operatingCostAmount,
        netMarginBps: null,
        missingCostCount: 0,
        costedItemCount: 0,
      });
      return;
    }
    const grossProfitBeforeRefund =
      current.grossProfitAmount === null || current.grossProfitAmount === undefined
        ? null
        : Number(current.grossProfitAmount) + Number(current.refundAmount || 0);
    const grossProfitAmount =
      grossProfitBeforeRefund === null
        ? null
        : grossProfitBeforeRefund - adSpendAmount;
    const netProfitAmount =
      grossProfitAmount === null
        ? null
        : grossProfitAmount - Number(current.refundAmount || 0) - Number(current.operatingCostAmount || 0);
    const partialGrossProfitBeforeRefund =
      current.partialGrossProfitAmount === null || current.partialGrossProfitAmount === undefined
        ? null
        : Number(current.partialGrossProfitAmount) + Number(current.refundAmount || 0);
    const proratedAdSpend = Math.round(
      (adSpendAmount * Number(current.partialRevenueAmount || 0)) / Number(current.revenueAmount || 1),
    );
    const partialGrossProfitAmount =
      partialGrossProfitBeforeRefund === null
        ? null
        : partialGrossProfitBeforeRefund - proratedAdSpend;
    const proratedOperatingCost = Math.round(
      (Number(current.operatingCostAmount || 0) * Number(current.partialRevenueAmount || 0)) /
        Number(current.revenueAmount || 1),
    );
    const partialNetProfitAmount =
      partialGrossProfitAmount === null
        ? null
        : partialGrossProfitAmount - Number(current.refundAmount || 0) - proratedOperatingCost;
    rows.set(key, {
      ...current,
      ...profitStages(current, adSpendAmount),
      adSpendAmount,
      grossProfitAmount,
      netProfitAmount,
      ...(partialGrossProfitAmount === null ? {} : { partialGrossProfitAmount }),
      ...(partialNetProfitAmount === null ? {} : { partialNetProfitAmount }),
      netMarginBps:
        netProfitAmount !== null && current.revenueAmount > 0
          ? Math.round((netProfitAmount / current.revenueAmount) * 10000)
          : null,
    });
  });
  const selectedShop = scopedQuery.shopId || (scopedQuery.shopIds?.length === 1 ? scopedQuery.shopIds[0] : null);
  const matchingZero = (row, day) => selectedShop && scopedQuery.salesChannelCode && scopedQuery.marketplaceCode && (zeroDays || []).some(confirmation =>
    String(confirmation.shopId) === String(selectedShop) && confirmation.salesChannelCode === scopedQuery.salesChannelCode && confirmation.marketplaceCode === scopedQuery.marketplaceCode &&
    confirmation.date === day && confirmation.currency === row.currency && row.adsScopes?.length === 1 &&
    String(confirmation.shopId) === String(row.adsScopes[0].shopId) &&
    confirmation.salesChannelCode === row.adsScopes[0].salesChannelCode &&
    confirmation.marketplaceCode === row.adsScopes[0].marketplaceCode);
  for (const [key, row] of rows) {
    if (row.adsCoverage === 'MISSING' && matchingZero(row, row.date)) {
      const stages = row.missingSnapshotCount
        ? { adsCoverage: 'RECORDED', profitAfterAdsAmount: null, profitAfterOperatingCostsAmount: null }
        : profitStages(row, 0);
      rows.set(key, { ...row, ...stages, adSpendAmount: 0 });
    }
  }
  if (selectedShop && scopedQuery.salesChannelCode && scopedQuery.marketplaceCode) {
    const dates = (zeroDays || []).filter(day => String(day.shopId) === String(selectedShop) &&
      day.salesChannelCode === scopedQuery.salesChannelCode && day.marketplaceCode === scopedQuery.marketplaceCode);
    for (const [key, row] of rows) {
      rows.set(key, { ...row, confirmedZeroAdsDates: dates.filter(day => day.currency === row.currency).map(day => day.date) });
    }
  }
  const days = reportDayCount(query);
  if (days && query.dateFrom) {
    const firstDay = new Date(reportDateKey(query.dateFrom, query.timeZone));
    const dates = Array.from({ length: days }, (_, index) => new Date(firstDay.getTime() + index * 86400000).toISOString().slice(0, 10));
    const accounts = [...new Set([...rows.values()].map(row => row.sellerAccountId).filter(Boolean).map(String))];
    const calendarCosts = await financePublic.resolveOperatingCosts(accounts.flatMap(sellerAccountId => dates.map(date => ({ sellerAccountId, date }))), query.timeZone);
    for (const [key, row] of rows) {
      if (!row.sellerAccountId) continue;
      const costs = Object.fromEntries(dates.flatMap(date => {
        const cost = calendarCosts.get(`${row.sellerAccountId}|${date}`);
        if (cost == null || operatingScope({ ...row, operatingCostCoverage: 'RECORDED', operatingCostAmount: cost }, scopedQuery).operatingCostCoverage !== 'RECORDED') return [];
        return [[date, cost]];
      }));
      rows.set(key, { ...row, operatingCostByDate: costs });
    }
  }
  const firstDate = query.dateFrom ? reportDateKey(query.dateFrom, query.timeZone) : null;
  const lastDate = query.dateTo ? reportDateKey(query.dateTo, query.timeZone) : null;
  const assumeZeroForNovember = firstDate?.startsWith('2026-11-') && lastDate?.startsWith('2026-11-');
  const calendarsIncluded = new Set();
  return [...rows.values()]
    .sort((left, right) => sellerDailyKey(left).localeCompare(sellerDailyKey(right)))
    .map(row => {
      const scopedRow = operatingScope(row, scopedQuery);
      const salesProfit = salesReportProfit(scopedRow, assumeZeroForNovember);
      const sellerKey = sellerPerformanceKey(row);
      if (!firstDate || !lastDate || calendarsIncluded.has(sellerKey)) {
        return toFinanceSellerDailyDto({ ...scopedRow, salesProfit });
      }
      calendarsIncluded.add(sellerKey);
      const zeroAdsDates = new Set(scopedRow.confirmedZeroAdsDates);
      const calendarCosts = scopedRow.operatingCostByDate || {};
      const emptyDates = [...new Set([...Object.keys(calendarCosts), ...zeroAdsDates])]
        .filter(date => date >= firstDate && date <= lastDate && !rows.has(sellerDailyKey({ ...row, date })));
      const salesProfitOnEmptyDates = Object.fromEntries(emptyDates.map(date => {
        const { profit2Amount, profit2MissingInputs } = salesReportProfit({
          date,
          cancelledRevenueAdjustmentAmount: 0,
          totalCostAmount: 0,
          adsCoverage: zeroAdsDates.has(date) ? 'RECORDED' : 'MISSING',
          adSpendAmount: 0,
          operatingCostByDate: calendarCosts,
        }, assumeZeroForNovember);
        return [date, { profit2Amount, profit2MissingInputs }];
      }));
      return toFinanceSellerDailyDto({ ...scopedRow, salesProfit, salesProfitOnEmptyDates });
    });
}

async function getFinanceByTeam(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext, { financeDimensions: true });
  if (!scopedQuery) {
    return [];
  }
  const adsQuery = await resolveScopedAdsQuery(scopedQuery, authContext);
  const canReadAdsForScope = Boolean(adsQuery);
  const [teamRows, adsRows] = await Promise.all([
    financePublic.summarizeByTeam(scopedQuery, systemContext(authContext)),
    canReadAdsForScope ? financePublic.summarizeAdsBySeller(adsQuery, systemContext(authContext)) : Promise.resolve([]),
  ]);
  const result = mergeTeamPerformanceWithAds(
    teamRows,
    adsRows,
    canReadAdsForScope ? await getTeamBySellerEmployeeCode(adsRows) : new Map(),
    reportDayCount(query),
  ).map(row => toFinanceByTeamDto(operatingScope(row, scopedQuery)));
  return result;
}

async function getVendorPerformance(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext);
  if (!scopedQuery) {
    return {
      items: [],
      total: 0,
      page: Number(query.page) || 1,
      limit: Math.min(Math.max(Number(query.limit) || 100, 1), 500),
    };
  }
  const page = await vendorSubmissionPublic.summarizePerformancePage(scopedQuery, systemContext(authContext));
  const rows = page.items || [];
  const orderItemIds = [
    ...new Set((rows || []).flatMap((row) => (row.orderItemIds || []).map(String).filter(Boolean))),
  ];
  const shippedByOrderItemId = await shipmentPublic.summarizeShippedByOrderItemIds(
    orderItemIds,
    systemContext(authContext),
  );

  return {
    ...page,
    items: (rows || []).map((row) => {
      const submitted = Number(row.submittedCount || 0);
      const failed = Number(row.failedCount || 0);
      const denominator = submitted + failed;
      const shippedCount = (row.orderItemIds || []).reduce(
        (total, orderItemId) => total + Number(shippedByOrderItemId[String(orderItemId)] || 0),
        0,
      );
      return toVendorPerformanceDto({
        vendorId: row._id,
        vendorCode: row.vendorCode,
        vendorName: row.vendorName,
        readyCount: row.readyCount,
        submittedCount: submitted,
        failedCount: failed,
        cancelledCount: row.cancelledCount,
        shippedCount,
        successRateBps: denominator > 0 ? Math.round((submitted / denominator) * 10000) : null,
        avgProcessingHours: row.avgProcessingMs
          ? Math.round((Number(row.avgProcessingMs) / 3600000) * 100) / 100
          : null,
      });
    }),
  };
}

function productionByStatus(summary = {}) {
  return {
    BLOCKED: summary.blocked || 0,
    NEED_SCALE: summary.needScale || 0,
    QC_PENDING: summary.qcPending || 0,
    READY_TO_SEND_VENDOR: summary.readyToSendVendor || 0,
  };
}

function vendorSubmissionStatusTotals(rows = []) {
  return rows.reduce(
    (result, row) => {
      result.READY += row.readyCount || 0;
      result.SUBMITTED += row.submittedCount || 0;
      result.FAILED += row.failedCount || 0;
      result.CANCELLED += row.cancelledCount || 0;
      return result;
    },
    { READY: 0, SUBMITTED: 0, FAILED: 0, CANCELLED: 0 },
  );
}

async function getOperationsOverview(query = {}, authContext) {
  const scopedQuery = applyReportScope(query, authContext);
  if (!scopedQuery) return toOperationsOverviewDto();

  const [orderItemsByStatus, production, vendorRows, shipmentSummary] = await Promise.all([
    orderPublic.summarizeOrderItems(scopedQuery, systemContext(authContext)),
    summarizeProduction(scopedQuery, authContext),
    vendorSubmissionPublic.summarizePerformance(scopedQuery, systemContext(authContext)),
    shipmentPublic.summarizeShipments(scopedQuery, systemContext(authContext)),
  ]);

  return toOperationsOverviewDto({
    orderItemsByStatus,
    productionByStatus: productionByStatus(production),
    productionBlockers: production.blockers || {},
    vendorSubmissionsByStatus: vendorSubmissionStatusTotals(vendorRows),
    shipmentsByStatus: shipmentSummary.byStatus || {},
  });
}

async function getFilterOptions(authContext = {}) {
  const scopedQuery = applyReportScope({}, authContext, { financeDimensions: true });
  if (!scopedQuery) {
    return { channels: [], marketplaces: [], sellers: [], teams: [], departments: [], shops: [] };
  }
  const options = await financePublic.listFilterOptions(scopedQuery, systemContext(authContext));
  const shopIds = (options.shops || []).map((shop) => String(shop.id)).filter(Boolean);
  const shops = shopIds.length ? await shopPublic.findByIds(shopIds) : [];
  const shopById = new Map(shops.map((shop) => [String(shop.id || shop._id), shop]));
  return {
    ...options,
    shops: shopIds.map((id) => ({ id, name: shopById.get(id)?.name || null, code: shopById.get(id)?.code || null })),
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
}

async function exportOrderCostCsv(query = {}, authContext) {
  const scoped = await orderProfitabilityQuery(query, authContext);
  const batches = scoped ? financePublic.orderProfitabilityBatches(scoped, systemContext(authContext)) : [];
  return orderCostCsv(batches, query.timeZone);
}

async function* orderCostCsv(batches, timeZone = 'America/Los_Angeles') {
  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const amount = value => value == null ? null : value / 100;
  const safeCell = value => typeof value === 'string' && /^\s*[=+\-@]/.test(value) ? "'" + value : value;
  yield '\uFEFF' + csvRows([[
    'Order ID', 'Ordered at (' + timeZone + ')', 'Channel', 'Marketplace', 'Shop', 'Seller code', 'Seller', 'Team',
    'Department', 'Items', 'SKU', 'Title', 'Quantity', 'Currency', 'Revenue', 'Discount', 'Refund', 'Net revenue',
    'Marketplace fee', 'Product cost', 'Shipping cost', 'LNG fulfillment fee', 'Vendor additional cost',
    'Estimated cost', 'Actual vendor total', 'Effective cost', 'Cost variance', 'Profit before ads', 'Margin (%)',
    'Cost source', 'Fee confidence', 'Missing cost count',
  ]]) + '\r\n';
  for await (const batch of batches) {
    const shops = await shopPublic.findByIds([...new Set(batch.map(row => row.shopId).filter(Boolean))]);
    const names = new Map(shops.map(shop => [String(shop.id || shop._id), shop.name || shop.code]));
    const rows = batch.map(raw => {
      const row = toFinanceOrderProfitabilityDto(raw);
      const items = key => row.itemThumbnails.map(item => item[key]).join(' | ');
      return [
        row.externalOrderId || row.orderId, row.orderedAt ? date.format(new Date(row.orderedAt)) : null,
        row.salesChannelCode, row.marketplaceCode, names.get(row.shopId) || row.shopId, row.sellerEmployeeCode,
        row.sellerName, row.teamName, row.departmentName, row.itemCount, items('sku'), items('title'), items('quantity'),
        row.currency, amount(row.revenueAmount), amount(row.discountAmount), amount(row.refundAmount),
        amount(row.netRevenueAmount), amount(row.marketplaceFeeAmount), amount(row.costBreakdown.productAmount),
        amount(row.costBreakdown.shippingAmount), amount(row.lngFulfillmentFeeAmount), amount(row.vendorAdditionalCostAmount),
        amount(row.estimatedFulfillmentCostAmount), amount(row.actualVendorTotalAmount), amount(row.effectiveFulfillmentCostAmount),
        amount(row.costVarianceAmount), amount(row.profitBeforeAdsAmount), amount(row.marginBps), row.costSource,
        row.feeConfidences.join(' | '), row.missingCostCount,
      ].map(safeCell);
    });
    yield csvRows(rows) + '\r\n';
  }
}

function statusRows(title, rows = {}) {
  return [[title], ['Status', 'Count'], ...Object.entries(rows)];
}

async function exportReportCsv(query = {}, authContext) {
  const [daily, sellers, teams, channels, operations, vendors] = await Promise.all([
    hasGlobalReportRead(authContext) && (!authContext.actionRbac || authContext.permissions.includes('REPORTS:READ_DAILY_PROFIT'))
      ? getFinanceDailyProfit(query, authContext) : getFinanceDaily(query, authContext),
    getFinanceBySeller(query, authContext),
    getFinanceByTeam(query, authContext),
    getAdsChannelPerformance(query, authContext),
    getOperationsOverview(query, authContext),
    getVendorPerformance({ ...query, page: 1, limit: 500 }, authContext),
  ]);

  return `${[
    csvRows([
      ['Finance Daily'],
      [
        'Date',
        'Channel',
        'Marketplace',
        'Currency',
        'Items',
        'Revenue (minor)',
        'Profit before ads (minor)',
        'Profit after ads (minor)',
        'Profit after ads and operating costs (minor)',
        'Missing cost',
      ],
      ...daily.map((row) => [
        row.date,
        row.salesChannelCode,
        row.marketplaceCode,
        row.currency,
        row.itemCount,
        row.revenueAmount,
        row.profitBeforeAdsAmount,
        row.profitAfterAdsAmount,
        row.profitAfterOperatingCostsAmount,
        row.missingCostCount,
      ]),
    ]),
    csvRows([
      ['Finance By Seller'],
      [
        'Seller code',
        'Seller name',
        'Currency',
        'Items',
        'Revenue (minor)',
        'Profit after ads (minor)',
        'Profit after ads and operating costs (minor)',
        'Net margin bps',
        'Missing cost',
      ],
      ...sellers.map((row) => [
        row.sellerEmployeeCode,
        row.sellerName,
        row.currency,
        row.itemCount,
        row.revenueAmount,
        row.profitAfterAdsAmount,
        row.profitAfterOperatingCostsAmount,
        row.profitAfterOperatingCostsMarginBps,
        row.missingCostCount,
      ]),
    ]),
    csvRows([
      ['Finance By Team'],
      [
        'Team code',
        'Team name',
        'Department',
        'Currency',
        'Sellers',
        'Items',
        'Revenue (minor)',
        'Profit after ads (minor)',
        'Profit after ads and operating costs (minor)',
        'Net margin bps',
      ],
      ...teams.map((row) => [
        row.teamCode,
        row.teamName,
        row.departmentName,
        row.currency,
        row.activeSellerCount,
        row.itemCount,
        row.revenueAmount,
        row.profitAfterAdsAmount,
        row.profitAfterOperatingCostsAmount,
        row.profitAfterOperatingCostsMarginBps,
      ]),
    ]),
    csvRows([
      ['Ads Channel Performance'],
      [
        'Channel',
        'Marketplace',
        'Currency',
        'Spend (minor)',
        'Attributed sales (minor)',
        'Orders',
        'New buyers',
        'CTR bps',
        'Conversion bps',
      ],
      ...channels.map((row) => [
        row.salesChannelCode,
        row.marketplaceCode,
        row.currency,
        row.spendAmount,
        row.attributedSalesAmount,
        row.attributedOrdersCount,
        row.newBuyerCount,
        row.ctrBps,
        row.conversionBps,
      ]),
    ]),
    csvRows(statusRows('Order Items By Status', operations.orderItemsByStatus)),
    csvRows(statusRows('Production By Status', operations.productionByStatus)),
    csvRows(statusRows('Shipments By Status', operations.shipmentsByStatus)),
    csvRows([
      ['Vendor Performance'],
      [
        'Vendor code',
        'Vendor name',
        'Ready',
        'Submitted',
        'Failed',
        'Cancelled',
        'Shipped',
        'Success rate bps',
        'Avg processing hours',
      ],
      ...(vendors.items || []).map((row) => [
        row.vendorCode,
        row.vendorName,
        row.readyCount,
        row.submittedCount,
        row.failedCount,
        row.cancelledCount,
        row.shippedCount,
        row.successRateBps,
        row.avgProcessingHours,
      ]),
    ]),
  ].join('\r\n\r\n')}\r\n`;
}

module.exports = {
  hasGlobalReportRead,
  withSellerAvatars,
  getProductSales,
  exportReportCsv,
  getAdsChannelPerformance,
  getAdsDaily,
  getAdsSellerAttribution,
  getAdsSellerDaily,
  getBuyerInsights,
  getFinanceBySeller,
  getFinanceCoverage,
  getFinanceSellerDaily,
  getFinanceByTeam,
  getFinanceDaily,
  getFinanceDailyProfit,
  exportOrderCostCsv,
  getFinanceOrderProfitability,
  getFilterOptions,
  getOperationsOverview,
  getVendorPerformance,
};
