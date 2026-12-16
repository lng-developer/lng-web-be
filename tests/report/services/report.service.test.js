jest.mock('../../../src/modules/auth/public', () => ({ canAccessScope: jest.fn(),
  personalSellerAccountId: require('../../../src/modules/auth/services/sellerAccess.service').personalSellerAccountId,
}));

jest.mock('../../../src/modules/finance/public', () => ({
  listFilterOptions: jest.fn(),
  summarizeBySeller: jest.fn(),
  summarizeSellerRanking: jest.fn(),
  summarizeByTeam: jest.fn(),
  summarizeSellerDaily: jest.fn(),
  summarizeDaily: jest.fn(),
  summarizeQuality: jest.fn(),
  summarizeDailyProfit: jest.fn(),
  summarizeOrderProfitability: jest.fn(),
  summarizeAdsByChannel: jest.fn(),
  summarizeAdsBySeller: jest.fn(),
  summarizeAdsDaily: jest.fn(),
  summarizeAdsSellerDaily: jest.fn(),
  listConfirmedZeroAdsDays: jest.fn(),
  resolveOperatingCosts: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({
  getEmployeeProfileByAccountId: jest.fn(),
  listAssignableProfiles: jest.fn(),
  listEmployeeProfilesByEmployeeCodes: jest.fn(),
}));

jest.mock('../../../src/modules/organization/public', () => ({
  listAccountOrganizationSummaries: jest.fn(),
  listTeamsByDepartment: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  summarizeBuyerInsights: jest.fn(),
  summarizeNewBuyersByChannel: jest.fn(),
  summarizeOrderItems: jest.fn(),
  findItemIds: jest.fn(),
}));

jest.mock('../../../src/modules/shop/public', () => ({ findByIds: jest.fn() }));

jest.mock('../../../src/modules/production/public', () => ({ summarizeTasks: jest.fn() }));

jest.mock('../../../src/modules/shipment/public', () => ({
  summarizeShippedByOrderItemIds: jest.fn(),
  summarizeShipments: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  summarizePerformance: jest.fn(),
  summarizePerformancePage: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

const authPublic = require('../../../src/modules/auth/public');
const financePublic = require('../../../src/modules/finance/public');
const hrPublic = require('../../../src/modules/hr/public');
const organizationPublic = require('../../../src/modules/organization/public');
const orderPublic = require('../../../src/modules/order/public');
const shopPublic = require('../../../src/modules/shop/public');
const productionPublic = require('../../../src/modules/production/public');
const shipmentPublic = require('../../../src/modules/shipment/public');
const vendorSubmissionPublic = require('../../../src/modules/vendorSubmission/public');
const auditPublic = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/report/services/report.service');

describe('report.service', () => {
  test('Seller reports and Ads stay personal even when given a team grant and a forged filter', async () => {
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', scopeId: 'team-a', permissions: ['REPORTS:READ'] }] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    await service.getFinanceDaily({ sellerAccountId: 'seller-b' }, auth);
    expect(financePublic.summarizeDaily).toHaveBeenLastCalledWith({
      sellerAccountId: 'seller-b', accessOr: [{ sellerAccountId: 'seller-a' }],
    }, expect.any(Object));
    await service.getAdsDaily({ sellerEmployeeCode: 'J9999' }, auth);
    expect(financePublic.summarizeAdsDaily).toHaveBeenLastCalledWith({
      sellerEmployeeCode: 'J9999', adsAccessOr: [{ sellerEmployeeCodes: ['J2502'] }],
    }, expect.any(Object));
    await service.getFinanceDailyProfit({}, auth);
    expect(financePublic.summarizeDailyProfit).toHaveBeenLastCalledWith({
      accessOr: [{ sellerAccountId: 'seller-a' }], adsAccessOr: [{ sellerEmployeeCodes: ['J2502'] }],
    }, expect.any(Object));
    financePublic.summarizeAdsByChannel.mockResolvedValue([{ spendAmount: 100 }]);
    expect(await service.getAdsChannelPerformance({}, auth)).toEqual([
      expect.objectContaining({ newBuyerCount: null, cpaAmount: null }),
    ]);
    expect(orderPublic.summarizeNewBuyersByChannel).not.toHaveBeenCalled();
  });
  const shopId = '660000000000000000000201';
  const scopedAuth = {
    permissions: [],
    scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['REPORTS:READ'] }],
  };

  beforeEach(() => {
    jest.resetAllMocks();
    authPublic.canAccessScope.mockReturnValue(true);
    financePublic.summarizeDaily.mockResolvedValue([]);
    financePublic.summarizeQuality.mockResolvedValue([]);
    financePublic.summarizeDailyProfit.mockResolvedValue([]);
    financePublic.summarizeOrderProfitability.mockResolvedValue({
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
    });
    financePublic.summarizeAdsByChannel.mockResolvedValue([]);
    financePublic.summarizeAdsBySeller.mockResolvedValue([]);
    financePublic.summarizeAdsDaily.mockResolvedValue([]);
    financePublic.summarizeBySeller.mockResolvedValue([]);
    financePublic.summarizeByTeam.mockResolvedValue([]);
    financePublic.summarizeSellerDaily.mockResolvedValue([]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValue([]);
    financePublic.listConfirmedZeroAdsDays.mockResolvedValue([]);
    financePublic.resolveOperatingCosts.mockResolvedValue(new Map());
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue(null);
    hrPublic.listAssignableProfiles.mockResolvedValue([]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([]);
    organizationPublic.listAccountOrganizationSummaries.mockResolvedValue([]);
    organizationPublic.listTeamsByDepartment.mockResolvedValue([]);
    financePublic.listFilterOptions.mockResolvedValue({
      channels: [],
      marketplaces: [],
      sellers: [],
      teams: [],
      departments: [],
      shops: [],
    });
    shopPublic.findByIds.mockResolvedValue([]);
    orderPublic.summarizeBuyerInsights.mockResolvedValue({});
    orderPublic.summarizeNewBuyersByChannel.mockResolvedValue([]);
    orderPublic.summarizeOrderItems.mockResolvedValue({});
    productionPublic.summarizeTasks.mockResolvedValue({});
    shipmentPublic.summarizeShippedByOrderItemIds.mockResolvedValue({});
    shipmentPublic.summarizeShipments.mockResolvedValue({});
    vendorSubmissionPublic.summarizePerformance.mockResolvedValue([]);
    vendorSubmissionPublic.summarizePerformancePage.mockResolvedValue({ items: [], total: 0, page: 1, limit: 100 });
  });

  test('does not audit routine finance and ads report reads', async () => {
    const auth = {
      accountId: '660000000000000000000299',
      permissions: ['REPORTS:READ'],
      auditContext: { requestId: 'report-sensitive-read' },
    };
    const query = { shopId, dateFrom: '2026-07-01', dateTo: '2026-07-28' };

    await service.getFinanceDaily(query, auth);
    await service.getAdsChannelPerformance(query, auth);
    await service.getAdsSellerAttribution(query, auth);
    await service.getAdsDaily(query, auth);
    await service.getFinanceDailyProfit(query, auth);
    await service.getFinanceBySeller(query, auth);
    await service.getFinanceByTeam(query, auth);
    await service.getFinanceSellerDaily(query, auth);
    await service.getBuyerInsights(query, auth);
    await service.getVendorPerformance(query, auth);
    await service.getOperationsOverview(query, auth);

    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('preserves confirmed zero operating cost in a channel scope but not missing or positive costs', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([
      { date: '2026-11-13', sellerEmployeeCode: 'J2508', currency: 'USD', grossProfitAmount: 1000, operatingCostAmount: 0, operatingCostCoverage: 'RECORDED' },
      { date: '2026-11-13', sellerEmployeeCode: 'J2509', currency: 'USD', grossProfitAmount: 1000, operatingCostAmount: 0, operatingCostCoverage: 'MISSING' },
      { date: '2026-11-13', sellerEmployeeCode: 'J2510', currency: 'USD', grossProfitAmount: 1000, operatingCostAmount: 200, operatingCostCoverage: 'RECORDED' },
    ]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      ...['J2508', 'J2509', 'J2510'].map(sellerEmployeeCode => ({ date: '2026-11-13', sellerEmployeeCode, currency: 'USD', adSpendAmount: 100 })),
    ]);
    const result = await service.getFinanceSellerDaily({ salesChannelCode: 'AMAZON' }, { permissions: ['REPORTS:READ'] });
    expect(result.find(row => row.sellerEmployeeCode === 'J2508')).toMatchObject({ operatingCostAmount: 0, operatingCostCoverage: 'RECORDED', profitAfterOperatingCostsAmount: 900 });
    expect(result.find(row => row.sellerEmployeeCode === 'J2509')).toMatchObject({ operatingCostCoverage: 'MISSING', profitAfterOperatingCostsAmount: null });
    expect(result.find(row => row.sellerEmployeeCode === 'J2510')).toMatchObject({ operatingCostCoverage: 'MISSING', profitAfterOperatingCostsAmount: null });
  });

  test('uses the confirmed 13 November zero only for the matching shop, without replacing actual ads', async () => {
    const scope = { shopId: '6977176c9e8e7a4069e3816c', salesChannelCode: 'AMAZON', marketplaceCode: 'US' };
    financePublic.listConfirmedZeroAdsDays.mockResolvedValueOnce([{ ...scope, date: '2026-11-12', currency: 'USD' }]);
    const row = { date: '2026-11-12', currency: 'USD', grossProfitAmount: 1000, operatingCostAmount: 0, operatingCostCoverage: 'RECORDED', adsScopes: [scope] };
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([
      { ...row, sellerEmployeeCode: 'J2508' },
      { ...row, sellerEmployeeCode: 'J2509', date: '2026-12-02' },
      { ...row, sellerEmployeeCode: 'J2510', adsScopes: [{ ...scope, shopId: 'another-shop' }] },
      { ...row, sellerEmployeeCode: 'J2511' },
    ]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([{ date: '2026-11-12', sellerEmployeeCode: 'J2511', currency: 'USD', adSpendAmount: 125 }]);
    const result = await service.getFinanceSellerDaily({ shopId: scope.shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US' }, { permissions: ['REPORTS:READ'] });
    expect(result.find(item => item.sellerEmployeeCode === 'J2508')).toMatchObject({ adSpendAmount: 0, adsCoverage: 'RECORDED', operatingCostCoverage: 'RECORDED', profitAfterAdsAmount: 1000, profitAfterOperatingCostsAmount: 1000 });
    expect(result.find(item => item.sellerEmployeeCode === 'J2509')).toMatchObject({ adsCoverage: 'MISSING', profitAfterAdsAmount: null });
    expect(result.find(item => item.sellerEmployeeCode === 'J2510')).toMatchObject({ adsCoverage: 'MISSING', profitAfterAdsAmount: null });
    expect(result.find(item => item.sellerEmployeeCode === 'J2511')).toMatchObject({ adSpendAmount: 125, profitAfterAdsAmount: 875 });
  });

  test('exposes confirmed zero days only for the selected shop and marketplace', async () => {
    const scope = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', currency: 'USD', date: '2026-11-13' };
    financePublic.listConfirmedZeroAdsDays.mockResolvedValue([scope]);
    financePublic.summarizeSellerDaily.mockResolvedValue([{ date: '2026-11-14', sellerEmployeeCode: 'J2508', currency: 'USD' }]);
    const auth = { permissions: ['REPORTS:READ'] };
    const filtered = await service.getFinanceSellerDaily({ shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US' }, auth);
    expect(filtered[0].confirmedZeroAdsDates).toEqual(['2026-11-13']);
    const allShops = await service.getFinanceSellerDaily({ salesChannelCode: 'AMAZON' }, auth);
    expect(allShops[0].confirmedZeroAdsDates).toEqual([]);
  });

  test('does not apply one shop zero-ads confirmation to an all-shop report', async () => {
    const scope = { shopId: '6977176c9e8e7a4069e3816c', salesChannelCode: 'AMAZON', marketplaceCode: 'US' };
    financePublic.listConfirmedZeroAdsDays.mockResolvedValueOnce([{ ...scope, date: '2026-11-13', currency: 'USD' }]);
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([{ date: '2026-11-13', sellerEmployeeCode: 'J2508', currency: 'USD', grossProfitAmount: 1000, operatingCostCoverage: 'MISSING', adsScopes: [scope] }]);
    const [row] = await service.getFinanceSellerDaily({ salesChannelCode: 'AMAZON' }, { permissions: ['REPORTS:READ'] });
    expect(row.adsCoverage).toBe('MISSING');
  });

  test('seller daily report merges seller-attributed ads on the same day and currency', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-09-05',
        sellerEmployeeCode: 'J2502',
        sellerAccountId: 'account-1',
        sellerName: 'Mai',
        currency: 'USD',
        itemCount: 1,
        revenueAmount: 10000,
        baseCostAmount: 4000,
        totalCostAmount: 4500,
        additionalFulfillmentCostAmount: 500,
        marketplaceFeeAmount: 1500,
        refundAmount: 0,
        discountAmount: 0,
        taxAmount: 0,
        grossProfitAmount: 4500,
        costedItemCount: 1,
        partialRevenueAmount: 5000,
        partialGrossProfitAmount: 3000,
        partialNetProfitAmount: 2500,
        missingCostCount: 0,
        operatingCostAmount: 3000,
      },
    ]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      { date: '2026-09-05', sellerEmployeeCode: 'J2502', currency: 'USD', adSpendAmount: 800 },
    ]);

    const result = await service.getFinanceSellerDaily({}, { permissions: ['REPORTS:READ'] });

    expect(financePublic.summarizeSellerDaily).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        date: '2026-09-05',
        sellerEmployeeCode: 'J2502',
        adSpendAmount: 800,
        grossProfitAmount: 3700,
        netProfitAmount: 700,
        partialGrossProfitAmount: 2600,
        partialNetProfitAmount: 1100,
        costedItemCount: 1,
      }),
    ]);
  });

  test('returns Sales Report profit after R&C, total fulfillment cost, ads and operating cost', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([{
      date: '2026-12-01',
      sellerEmployeeCode: 'J2508',
      sellerName: 'Seller',
      sellerAccountId: 'account-1',
      currency: 'USD',
      itemCount: 1,
      revenueAmount: 10000,
      refundAmount: 300,
      cancelledRevenueAdjustmentAmount: 200,
      discountAmount: 400,
      marketplaceFeeAmount: 1500,
      baseCostAmount: 4000,
      totalCostAmount: 4500,
      operatingCostAmount: 200,
      operatingCostCoverage: 'RECORDED',
    }]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      { date: '2026-12-01', sellerEmployeeCode: 'J2508', currency: 'USD', adSpendAmount: 800 },
    ]);
    financePublic.resolveOperatingCosts.mockResolvedValue(new Map([
      ['account-1|2026-12-01', 200],
      ['account-1|2026-12-02', 120],
    ]));

    const [row] = await service.getFinanceSellerDaily({
      dateFrom: '2026-11-30T17:00:00.000Z',
      dateTo: '2026-12-02T16:59:59.999Z',
    }, { permissions: ['REPORTS:READ'] });

    expect(row.salesProfit).toEqual({
      refundAndCancelAmount: 500,
      refundAndCancelMissing: null,
      totalCostAmount: 4500,
      profit1Amount: 3100,
      profit1MissingInputs: [],
      profit2Amount: 2100,
      profit2MissingInputs: [],
    });
    expect(row.salesProfitOnEmptyDates).toEqual({
      '2026-12-02': { profit2Amount: -120, profit2MissingInputs: ['ads'] },
    });
  });

  test('returns a scoped operating-cost calendar without assuming ads for inactive days', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([{ date: '2026-11-01', sellerEmployeeCode: 'J2508', sellerAccountId: 'account-1', sellerName: 'Seller', currency: 'USD', grossProfitAmount: 1000, operatingCostAmount: 0, operatingCostCoverage: 'RECORDED' }]);
    financePublic.resolveOperatingCosts.mockResolvedValue(new Map([['account-1|2026-11-01', 0], ['account-1|2026-11-02', 0]]));
    const result = await service.getFinanceSellerDaily({ salesChannelCode: 'AMAZON', dateFrom: '2026-11-01T00:00:00+07:00', dateTo: '2026-11-02T23:59:59+07:00' }, { permissions: ['REPORTS:READ'] });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ operatingCostByDate: { '2026-11-01': 0, '2026-11-02': 0 }, adsCoverage: 'MISSING', profitAfterAdsAmount: null });
  });

  test('resolves account cost on ads-only days without guessing missing accounts', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      { date: '2026-11-01', sellerEmployeeCode: 'J2508', currency: 'USD', adSpendAmount: 1783 },
      { date: '2026-11-01', sellerEmployeeCode: 'J2509', currency: 'USD', adSpendAmount: 500 },
    ]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{ employeeCode: 'J2508', fullName: 'Seller', accountId: 'account-1' }]);
    financePublic.resolveOperatingCosts.mockResolvedValueOnce(new Map([['account-1|2026-11-01', 0]]));
    const result = await service.getFinanceSellerDaily({ salesChannelCode: 'AMAZON' }, { permissions: ['REPORTS:READ'] });
    expect(result.find(row => row.sellerEmployeeCode === 'J2508')).toMatchObject({ operatingCostCoverage: 'RECORDED', operatingCostAmount: 0, profitAfterOperatingCostsAmount: -1783 });
    expect(result.find(row => row.sellerEmployeeCode === 'J2509')).toMatchObject({ operatingCostCoverage: 'MISSING', profitAfterOperatingCostsAmount: null });
  });

  test('seller daily report preserves seller ad spend on days with zero orders and reflects negative profit', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-09-05',
        sellerEmployeeCode: 'J2502',
        sellerAccountId: 'account-1',
        sellerName: 'Mai',
        currency: 'USD',
        itemCount: 1,
        orderCount: 1,
        revenueAmount: 10000,
        baseCostAmount: 4000,
        totalCostAmount: 4500,
        additionalFulfillmentCostAmount: 500,
        marketplaceFeeAmount: 1500,
        refundAmount: 0,
        discountAmount: 0,
        taxAmount: 0,
        grossProfitAmount: 4500,
        costedItemCount: 1,
        partialRevenueAmount: 5000,
        partialGrossProfitAmount: 3000,
        partialNetProfitAmount: 2500,
        missingCostCount: 0,
        operatingCostAmount: 3000,
      },
    ]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      { date: '2026-09-05', sellerEmployeeCode: 'J2502', currency: 'USD', adSpendAmount: 800 },
      { date: '2026-09-06', sellerEmployeeCode: 'J2502', currency: 'USD', adSpendAmount: 500 },
      { date: '2026-09-06', sellerEmployeeCode: 'J2608', currency: 'USD', adSpendAmount: 300 },
    ]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([
      { employeeCode: 'J2608', fullName: 'Nguyen Thi Hai Yen' },
    ]);

    const result = await service.getFinanceSellerDaily({}, { permissions: ['REPORTS:READ'] });

    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledWith(['J2608']);
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          date: '2026-09-05',
          sellerEmployeeCode: 'J2502',
          adSpendAmount: 800,
          grossProfitAmount: 3700,
          netProfitAmount: 700,
        }),
        expect.objectContaining({
          date: '2026-09-06',
          sellerEmployeeCode: 'J2502',
          sellerName: 'Mai',
          sellerAccountId: 'account-1',
          orderCount: 0,
          revenueAmount: 0,
          totalCostAmount: 0,
          adSpendAmount: 500,
          grossProfitAmount: -500,
          netProfitAmount: -500,
        }),
        expect.objectContaining({
          date: '2026-09-06',
          sellerEmployeeCode: 'J2608',
          sellerName: 'Nguyen Thi Hai Yen',
          orderCount: 0,
          revenueAmount: 0,
          totalCostAmount: 0,
          adSpendAmount: 300,
          grossProfitAmount: -300,
          netProfitAmount: -300,
        }),
      ]),
    );
  });

  test('seller daily report subtracts ads before gross profit and subtracts refunds after gross profit', async () => {
    financePublic.summarizeSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-11-11',
        sellerEmployeeCode: 'J2512',
        sellerAccountId: 'account-1',
        sellerName: 'Duc',
        currency: 'USD',
        itemCount: 2,
        orderCount: 2,
        revenueAmount: 9275,
        baseCostAmount: 1020,
        totalCostAmount: 2340,
        additionalFulfillmentCostAmount: 1320,
        marketplaceFeeAmount: 428,
        refundAmount: 4290,
        discountAmount: 0,
        taxAmount: 594,
        grossProfitAmount: 2237,
        costedItemCount: 2,
        partialRevenueAmount: 9275,
        partialGrossProfitAmount: 2237,
        partialNetProfitAmount: 2237,
        missingCostCount: 0,
        operatingCostAmount: 0,
      },
    ]);
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      { date: '2026-11-11', sellerEmployeeCode: 'J2512', currency: 'USD', adSpendAmount: 1921 },
    ]);

    const result = await service.getFinanceSellerDaily({}, { permissions: ['REPORTS:READ'] });

    expect(result).toEqual([
      expect.objectContaining({
        date: '2026-11-11',
        sellerEmployeeCode: 'J2512',
        revenueAmount: 9275,
        totalCostAmount: 2340,
        marketplaceFeeAmount: 428,
        adSpendAmount: 1921,
        grossProfitAmount: 4606,
        refundAmount: 4290,
        netProfitAmount: 316,
      }),
    ]);
  });

  test('finance daily scopes shop users and maps compact totals', async () => {
    financePublic.summarizeDaily.mockResolvedValueOnce([
      {
        date: '2026-07-11',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        itemCount: 2,
        orderCount: 1,
        revenueAmount: 10000,
        baseCostAmount: 4000,
        grossProfitAmount: 5000,
        grossMarginBps: 5000,
        missingCostCount: 0,
        currency: 'USD',
      },
    ]);

    const result = await service.getFinanceDaily({}, scopedAuth);

    expect(financePublic.summarizeDaily).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({ date: '2026-07-11', itemCount: 2, revenueAmount: 10000, grossProfitAmount: 5000 }),
    ]);
  });

  test.each([
    ['department', '660000000000000000000501', { departmentId: '660000000000000000000501' }],
    ['team', '660000000000000000000502', { teamId: '660000000000000000000502' }],
    ['own', null, { sellerAccountId: '660000000000000000000503' }],
  ])('finance daily applies %s report scope', async (scopeType, scopeId, condition) => {
    const auth = {
      accountId: '660000000000000000000503',
      permissions: [],
      scopes: [{ scopeType, scopeId, permissions: ['REPORTS:READ'] }],
    };

    await service.getFinanceDaily({}, auth);

    expect(financePublic.summarizeDaily).toHaveBeenCalledWith(
      { accessOr: [condition] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
  });

  test('organization scoped users do not fall back to global operational data', async () => {
    const auth = {
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000502', permissions: ['REPORTS:READ'] }],
    };

    expect(await service.getOperationsOverview({}, auth)).toEqual({
      orderItemsByStatus: {},
      productionByStatus: {},
      productionBlockers: {},
      vendorSubmissionsByStatus: {},
      shipmentsByStatus: {},
    });
    expect(orderPublic.summarizeOrderItems).not.toHaveBeenCalled();
  });

  test('filter options use the same scoped finance dimensions', async () => {
    const auth = {
      permissions: [],
      scopes: [{ scopeType: 'department', scopeId: '660000000000000000000501', permissions: ['REPORTS:READ'] }],
    };

    await service.getFilterOptions(auth);

    expect(financePublic.listFilterOptions).toHaveBeenCalledWith(
      { accessOr: [{ departmentId: '660000000000000000000501' }] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
  });

  test('filter options resolve shop labels instead of exposing bare ids', async () => {
    financePublic.listFilterOptions.mockResolvedValueOnce({
      channels: [],
      marketplaces: [],
      sellers: [],
      teams: [],
      departments: [],
      shops: [{ id: shopId }],
    });
    shopPublic.findByIds.mockResolvedValueOnce([{ _id: shopId, name: 'Amazon US', code: 'AMZ_US' }]);

    const result = await service.getFilterOptions({ permissions: ['REPORTS:READ'] });

    expect(result.shops).toEqual([{ id: shopId, name: 'Amazon US', code: 'AMZ_US' }]);
  });

  test('bounded daily profit and by-seller reports preserve global and shop-scoped Finance queries', async () => {
    const query = {
      dateBasis: 'ORDERED_AT',
      dateFrom: new Date('2026-12-06T17:00:00Z'),
      dateTo: new Date('2026-12-13T16:59:59Z'),
    };
    const globalAuth = { ...scopedAuth, permissions: ['ORDERS:READ', 'REPORTS:READ'] };
    const shopAuth = { ...scopedAuth, permissions: ['ORDERS:READ'] };

    await Promise.all([service.getFinanceDailyProfit(query, globalAuth), service.getFinanceBySeller(query, globalAuth)]);
    expect(financePublic.summarizeDailyProfit).toHaveBeenLastCalledWith(query, expect.any(Object));
    expect(financePublic.summarizeBySeller).toHaveBeenLastCalledWith(query, expect.any(Object));

    const shopQuery = { ...query, shopIds: [shopId] };
    await Promise.all([service.getFinanceDailyProfit(query, shopAuth), service.getFinanceBySeller(query, shopAuth)]);
    expect(financePublic.summarizeDailyProfit).toHaveBeenLastCalledWith(shopQuery, expect.any(Object));
    expect(financePublic.summarizeBySeller).toHaveBeenLastCalledWith(shopQuery, expect.any(Object));
  });

  test('daily profit keeps currencies separate and includes ad spend in net profit', async () => {
    financePublic.summarizeDailyProfit.mockResolvedValueOnce([
      {
        date: '2026-07-11',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        itemCount: 2,
        orderCount: 1,
        revenueAmount: 10000,
        recognizedNetRevenueAmount: 9500,
        shippingCostAmount: 500,
        baseCostAmount: 4000,
        grossProfitAmount: 5000,
        adSpendAmount: 1250,
        netProfitAmount: 3750,
        netMarginBps: 3750,
        missingCostCount: 0,
      },
      {
        date: '2026-07-11',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'CAD',
        itemCount: 1,
        revenueAmount: 8000,
        baseCostAmount: 3000,
        grossProfitAmount: 3500,
        adSpendAmount: 0,
        netProfitAmount: 3500,
        netMarginBps: 4375,
        missingCostCount: 0,
      },
    ]);

    const result = await service.getFinanceDailyProfit({}, scopedAuth);

    expect(financePublic.summarizeDailyProfit).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({ currency: 'USD', recognizedNetRevenueAmount: 9500, shippingCostAmount: 500,
        adSpendAmount: 1250, netProfitAmount: 3750, netMarginBps: 3750 }),
      expect.objectContaining({ currency: 'CAD', adSpendAmount: 0, netProfitAmount: 3500, netMarginBps: 4375 }),
    ]);
  });

  test('order profitability keeps order-level costs together under the report scope', async () => {
    financePublic.summarizeOrderProfitability.mockResolvedValueOnce({
      items: [
        {
          orderId: '660000000000000000000701',
          externalOrderId: '114-1234567-1234567',
          currency: 'USD',
          revenueAmount: 10000,
          marketplaceFeeAmount: 1500,
          refundAmount: 0,
          discountAmount: 500,
          lngFulfillmentFeeAmount: 100,
          shippingCostAmount: 599,
          costBreakdown: { productAmount: 2500, shippingAmount: 599 },
          vendorAdditionalCostAmount: 801,
          totalCostAmount: 4000,
          profitAmount: 4000,
          marginBps: 4000,
          missingCostCount: 0,
        },
      ],
      pagination: { total: 1, page: 1, limit: 20 },
    });

    const result = await service.getFinanceOrderProfitability({}, scopedAuth);

    expect(financePublic.summarizeOrderProfitability).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            externalOrderId: '114-1234567-1234567',
            totalCostAmount: 4000,
            lngFulfillmentFeeAmount: 100,
            shippingCostAmount: 599,
            costBreakdown: { productAmount: 2500, shippingAmount: 599 },
            vendorAdditionalCostAmount: 801,
            profitAmount: 4000,
          }),
        ],
        pagination: { total: 1, page: 1, limit: 20 },
      }),
    );
  });

  test('order profitability uses the same canonical cancelled filter as Finance', async () => {
    orderPublic.findItemIds.mockResolvedValueOnce(['660000000000000000000702']);
    financePublic.summarizeOrderProfitability.mockResolvedValueOnce({
      items: [], pagination: { total: 0, page: 1, limit: 20 },
    });

    await service.getFinanceOrderProfitability({ financialStatus: 'CANCELLED' }, scopedAuth);

    expect(orderPublic.findItemIds).not.toHaveBeenCalled();
    expect(financePublic.summarizeOrderProfitability).toHaveBeenCalledWith(
      { shopIds: [shopId], financialStatus: 'CANCELLED' },
      expect.any(Object),
    );
  });


  test('daily employee ads preserve all campaign metrics', async () => {
    financePublic.summarizeAdsSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-09-05',
        sellerEmployeeCode: 'J2502',
        currency: 'USD',
        spendAmount: 800,
        attributedSalesAmount: 4000,
        impressions: 1000,
        clicks: 50,
        attributedOrdersCount: 4,
      },
    ]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{ employeeCode: 'J2502', fullName: 'Mai' }]);

    const result = await service.getAdsSellerDaily({ salesChannelCode: 'AMAZON' }, scopedAuth);

    expect(financePublic.summarizeAdsSellerDaily).toHaveBeenCalledWith(
      { salesChannelCode: 'AMAZON', shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        date: '2026-09-05',
        sellerEmployeeCode: 'J2502',
        sellerName: 'Mai',
        attributedSalesAmount: 4000,
        impressions: 1000,
        clicks: 50,
        attributedOrdersCount: 4,
      }),
    ]);
  });

  test('finance coverage preserves the caller finance scope', async () => {
    financePublic.summarizeQuality.mockResolvedValueOnce([
      {
        currency: 'USD',
        itemCount: 10,
        actualCount: 3,
        estimatedCount: 5,
        incompleteCostCount: 2,
        missingDateCount: 1,
      },
    ]);

    const result = await service.getFinanceCoverage({}, scopedAuth);

    expect(financePublic.summarizeQuality).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({ currency: 'USD', actualCount: 3, incompleteCostCount: 2, missingDateCount: 1 }),
    ]);
  });

  test('daily profit preserves unavailable profit when any included item lacks cost', async () => {
    financePublic.summarizeDailyProfit.mockResolvedValueOnce([
      {
        date: '2026-07-11',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        itemCount: 2,
        orderCount: 1,
        revenueAmount: 10000,
        baseCostAmount: 4000,
        knownCostAmount: 4750,
        grossProfitAmount: null,
        adSpendAmount: 1250,
        netProfitAmount: null,
        netMarginBps: null,
        missingCostCount: 1,
        estimatedFeeCount: 1,
        estimatedCostCount: 1,
      },
    ]);

    await expect(service.getFinanceDailyProfit({}, scopedAuth)).resolves.toEqual([
      expect.objectContaining({
        orderCount: 1,
        knownCostAmount: 4750,
        totalCostAmount: null,
        grossProfitAmount: null,
        netProfitAmount: null,
        missingCostCount: 1,
        estimatedFeeCount: 1,
        estimatedCostCount: 1,
      }),
    ]);
  });

  test('out-of-scope explicit shop returns empty report', async () => {
    authPublic.canAccessScope.mockReturnValueOnce(false);

    const result = await service.getFinanceDaily({ shopId: '660000000000000000000202' }, scopedAuth);

    expect(result).toEqual([]);
    expect(financePublic.summarizeDaily).not.toHaveBeenCalled();
  });

  test('finance by seller scopes query and maps seller totals', async () => {
    financePublic.summarizeBySeller.mockResolvedValueOnce([
      {
        sellerEmployeeCode: 'J2508',
        sellerAccountId: '660000000000000000000901',
        sellerName: 'J2508 Seller',
        currency: 'USD',
        itemCount: 3,
        revenueAmount: 12000,
        baseCostAmount: 5000,
        grossProfitAmount: 6000,
        operatingCostAmount: 3000,
        operatingCostDays: 1,
        netProfitAmount: 3000,
        netMarginBps: 2500,
        grossMarginBps: 5000,
        missingCostCount: 0,
        costedItemCount: 3,
        partialGrossProfitAmount: 6000,
      },
    ]);

    const result = await service.getFinanceBySeller({}, scopedAuth);

    expect(financePublic.summarizeBySeller).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        sellerEmployeeCode: 'J2508',
        sellerName: 'J2508 Seller',
        itemCount: 3,
        grossProfitAmount: 6000,
        operatingCostAmount: 3000,
        netProfitAmount: 3000,
        costedItemCount: 3,
        partialGrossProfitAmount: 6000,
      }),
    ]);
  });

  test('seller ranking scopes both periods and skips operating costs and ads', async () => {
    const range = { rankingCompareFrom: new Date('2026-11-16'), dateFrom: new Date('2026-12-01'), dateTo: new Date('2026-12-15') };
    financePublic.summarizeSellerRanking.mockResolvedValueOnce([
      { sellerEmployeeCode: 'J1', currency: 'USD', revenueAmount: 8000, previousRevenueAmount: 0, itemCount: 2 },
    ]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{ employeeCode: 'J1', avatarUrl: '/image' }]);
    const rows = await service.getFinanceBySeller({ ...range, includeSellerAvatars: true }, scopedAuth);
    expect(financePublic.summarizeSellerRanking).toHaveBeenCalledWith({ ...range, shopIds: [shopId] }, expect.any(Object));
    expect(financePublic.summarizeBySeller).not.toHaveBeenCalled();
    expect(financePublic.summarizeAdsBySeller).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ sellerAvatarUrl: '/image', itemCount: 2, revenueAmount: 8000, previousRevenueAmount: 0 });
    expect(rows[0]).not.toHaveProperty('grossProfitAmount');
  });

  test('finance by seller includes profile avatars only when requested', async () => {
    const sellers = [
      { sellerEmployeeCode: 'J2508', sellerName: 'Seller One', currency: 'USD' },
      { sellerEmployeeCode: 'J2502', sellerName: 'Seller Two', currency: 'USD' },
      { sellerEmployeeCode: 'UNASSIGNED', currency: 'USD' },
    ];
    const auth = { permissions: ['REPORTS:READ'] };
    const avatarUrl = '/api/hr/employee-profiles/profile-id/avatar';
    financePublic.summarizeBySeller.mockResolvedValue(sellers);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{ employeeCode: 'J2508', avatarUrl }]);

    const regularReport = await service.getFinanceBySeller({}, auth);

    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).not.toHaveBeenCalled();
    expect(regularReport[0]).not.toHaveProperty('sellerAvatarUrl');

    const dashboardReport = await service.getFinanceBySeller({ includeSellerAvatars: true }, auth);

    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledTimes(1);
    expect(hrPublic.listEmployeeProfilesByEmployeeCodes.mock.calls[0][0].toSorted()).toEqual(['J2502', 'J2508']);
    expect(dashboardReport).toEqual(expect.arrayContaining([
      expect.objectContaining({ sellerEmployeeCode: 'J2508', sellerAvatarUrl: avatarUrl }),
      expect.objectContaining({ sellerEmployeeCode: 'J2502', sellerAvatarUrl: null }),
    ]));
  });

  test('finance by seller subtracts attributed ads spend and keeps unassigned spend visible', async () => {
    financePublic.summarizeBySeller.mockResolvedValueOnce([
      {
        sellerEmployeeCode: 'J2508',
        sellerAccountId: '660000000000000000000901',
        sellerName: 'J2508 Seller',
        currency: 'USD',
        itemCount: 3,
        revenueAmount: 12000,
        baseCostAmount: 5000,
        grossProfitAmount: 6000,
        operatingCostAmount: 3000,
        operatingCostDays: 1,
        netProfitAmount: 3000,
        netMarginBps: 2500,
        grossMarginBps: 5000,
        missingCostCount: 0,
      },
    ]);
    financePublic.summarizeAdsBySeller.mockResolvedValueOnce([
      { sellerEmployeeCode: 'J2508', currency: 'USD', spendAmount: 800 },
      { sellerEmployeeCode: 'UNASSIGNED', currency: 'USD', spendAmount: 200 },
    ]);

    const result = await service.getFinanceBySeller({}, { permissions: ['REPORTS:READ'] });

    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sellerEmployeeCode: 'J2508',
          adSpendAmount: 800,
          netProfitAmount: 2200,
          netMarginBps: 1833,
        }),
        expect.objectContaining({
          sellerEmployeeCode: 'UNASSIGNED',
          revenueAmount: 0,
          adSpendAmount: 200,
          netProfitAmount: null,
        }),
      ]),
    );
  });

  test('finance by seller restricts ads spend to the team sellers in a scoped report', async () => {
    const teamId = '660000000000000000000501';
    hrPublic.listAssignableProfiles.mockResolvedValueOnce([{ employeeCode: 'J2508' }]);

    await service.getFinanceBySeller(
      {},
      { permissions: [], scopes: [{ scopeType: 'team', scopeId: teamId, permissions: ['REPORTS:READ'] }] },
    );

    expect(financePublic.summarizeAdsBySeller).toHaveBeenCalledWith(
      { adsAccessOr: [{ sellerEmployeeCodes: ['J2508'] }] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
  });

  test('finance by team allows null team bucket', async () => {
    financePublic.summarizeByTeam.mockResolvedValueOnce([
      {
        teamId: null,
        teamName: null,
        teamCode: null,
        currency: 'USD',
        itemCount: 1,
        revenueAmount: 1000,
        baseCostAmount: 400,
        grossProfitAmount: 500,
        grossMarginBps: 5000,
        missingCostCount: 0,
      },
    ]);

    const result = await service.getFinanceByTeam({}, { permissions: ['REPORTS:READ'] });

    expect(financePublic.summarizeByTeam).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([expect.objectContaining({ teamId: null, itemCount: 1, grossProfitAmount: 500 })]);
  });

  test('unsupported ads scope preserves authorized pre-ads daily rows', async () => {
    financePublic.summarizeDailyProfit.mockResolvedValueOnce([{ currency: 'USD', grossProfitAmount: 500, profitBeforeAdsAmount: 500 }]);
    const result = await service.getFinanceDailyProfit({ teamId: 'team' }, { permissions: ['REPORTS:READ'] });
    expect(financePublic.summarizeDailyProfit).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'team', excludeAds: true }), expect.any(Object));
    expect(result[0]).toMatchObject({ profitBeforeAdsAmount: 500, profitAfterAdsAmount: null });
  });

  test('one seller ad record cannot complete a two-seller team', async () => {
    financePublic.summarizeByTeam.mockResolvedValueOnce([{ teamId: 'team', currency: 'USD', grossProfitAmount: 1000, activeSellerCount: 2, sellerEmployeeCodes: ['A', 'B'] }]);
    financePublic.summarizeAdsBySeller.mockResolvedValueOnce([{ sellerEmployeeCode: 'A', currency: 'USD', spendAmount: 100, dateKeys: ['2026-11-24'] }]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{ accountId: 'account', employeeCode: 'A' }]);
    organizationPublic.listAccountOrganizationSummaries.mockResolvedValueOnce([{ accountId: 'account', team: { id: 'team' } }]);
    const result = await service.getFinanceByTeam({ dateFrom: '2026-11-24T00:00:00+07:00', dateTo: '2026-11-24T23:59:59+07:00' }, { permissions: ['REPORTS:READ'] });
    expect(result[0]).toMatchObject({ activeSellerCount: 2, profitBeforeAdsAmount: 1000, profitAfterAdsAmount: null, adsCoverage: 'PARTIAL' });
  });

  test('finance by team includes ads-only sellers in their organization team', async () => {
    financePublic.summarizeAdsBySeller.mockResolvedValueOnce([
      { sellerEmployeeCode: 'J2522', currency: 'USD', spendAmount: 291 },
    ]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([
      { accountId: '660000000000000000000922', employeeCode: 'J2522', fullName: 'Seller 2522' },
    ]);
    organizationPublic.listAccountOrganizationSummaries.mockResolvedValueOnce([
      {
        accountId: '660000000000000000000922',
        team: { id: '660000000000000000000522', code: 'SALES', name: 'Sales' },
        department: { id: '660000000000000000000622', code: 'COM', name: 'Commercial' },
      },
    ]);

    const result = await service.getFinanceByTeam({}, { permissions: ['REPORTS:READ'] });

    expect(result).toEqual([
      expect.objectContaining({
        teamCode: 'SALES',
        teamName: 'Sales',
        activeSellerCount: 1,
        adSpendAmount: 291,
        netProfitAmount: null,
      }),
    ]);
  });

  test('vendor performance adds shipped count and success rate', async () => {
    vendorSubmissionPublic.summarizePerformancePage.mockResolvedValueOnce({
      items: [
        {
          _id: '660000000000000000000301',
          vendorCode: 'BEEFUL',
          vendorName: 'Beeful',
          orderItemIds: ['660000000000000000000401'],
          readyCount: 1,
          submittedCount: 3,
          failedCount: 1,
          cancelledCount: 1,
          avgProcessingMs: 7200000,
        },
        {
          _id: '660000000000000000000302',
          vendorCode: 'MANGOTEE',
          vendorName: 'Mangotee',
          orderItemIds: ['660000000000000000000402', '660000000000000000000403'],
          readyCount: 0,
          submittedCount: 1,
          failedCount: 0,
          cancelledCount: 0,
          avgProcessingMs: null,
        },
      ],
      total: 2,
      page: 1,
      limit: 100,
    });
    shipmentPublic.summarizeShippedByOrderItemIds.mockResolvedValueOnce({
      '660000000000000000000401': 1,
      '660000000000000000000402': 1,
      '660000000000000000000403': 0,
    });

    const result = await service.getVendorPerformance({}, { permissions: ['REPORTS:READ'] });

    expect(vendorSubmissionPublic.summarizePerformancePage).toHaveBeenCalledWith(
      expect.objectContaining({}),
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(shipmentPublic.summarizeShippedByOrderItemIds).toHaveBeenCalledTimes(1);
    expect(shipmentPublic.summarizeShippedByOrderItemIds).toHaveBeenCalledWith(
      ['660000000000000000000401', '660000000000000000000402', '660000000000000000000403'],
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        total: 2,
        page: 1,
        limit: 100,
        items: [
          expect.objectContaining({
            vendorCode: 'BEEFUL',
            submittedCount: 3,
            failedCount: 1,
            shippedCount: 1,
            successRateBps: 7500,
            avgProcessingHours: 2,
          }),
          expect.objectContaining({
            vendorCode: 'MANGOTEE',
            submittedCount: 1,
            failedCount: 0,
            shippedCount: 1,
            successRateBps: 10000,
          }),
        ],
      }),
    );
  });

  test('operations overview merges source summaries', async () => {
    orderPublic.summarizeOrderItems.mockResolvedValueOnce({ SHIPPED: 4 });
    productionPublic.summarizeTasks.mockResolvedValueOnce({
      blocked: 1,
      needScale: 2,
      qcPending: 3,
      readyToSendVendor: 4,
      blockers: { PSD_MISSING: 1 },
    });
    vendorSubmissionPublic.summarizePerformance.mockResolvedValueOnce([
      { readyCount: 1, submittedCount: 2, failedCount: 3, cancelledCount: 4 },
    ]);
    shipmentPublic.summarizeShipments.mockResolvedValueOnce({ total: 5, byStatus: { SHIPPED: 5 }, byCarrier: [] });

    const result = await service.getOperationsOverview({}, { permissions: ['REPORTS:READ'] });

    expect(result).toEqual({
      orderItemsByStatus: { SHIPPED: 4 },
      productionByStatus: { BLOCKED: 1, NEED_SCALE: 2, QC_PENDING: 3, READY_TO_SEND_VENDOR: 4 },
      productionBlockers: { PSD_MISSING: 1 },
      vendorSubmissionsByStatus: { READY: 1, SUBMITTED: 2, FAILED: 3, CANCELLED: 4 },
      shipmentsByStatus: { SHIPPED: 5 },
    });
  });

  test('buyer insights stays scoped and does not expose buyer identities', async () => {
    orderPublic.summarizeBuyerInsights.mockResolvedValueOnce({
      knownBuyerCount: 8,
      newBuyerCount: 3,
      returningBuyerCount: 5,
      repeatBuyerCount: 2,
      unidentifiedOrderCount: 1,
      totalOrderCount: 10,
    });

    const result = await service.getBuyerInsights({}, scopedAuth);

    expect(orderPublic.summarizeBuyerInsights).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual({
      knownBuyerCount: 8,
      newBuyerCount: 3,
      returningBuyerCount: 5,
      repeatBuyerCount: 2,
      unidentifiedOrderCount: 1,
      totalOrderCount: 10,
    });
    expect(result).not.toHaveProperty('externalBuyerId');
    expect(result).not.toHaveProperty('email');
    expect(result).not.toHaveProperty('name');
  });

  test('channel acquisition merges scoped spend and buyer aggregates without identities', async () => {
    financePublic.summarizeAdsByChannel.mockResolvedValueOnce([
      {
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
      },
      {
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'CAD',
        spendAmount: 5000,
        attributedSalesAmount: 15000,
        impressions: 5000,
        clicks: 50,
        attributedOrdersCount: 5,
      },
    ]);
    orderPublic.summarizeNewBuyersByChannel.mockResolvedValueOnce([
      { salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', currency: 'USD', newBuyerCount: 4 },
      { salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', currency: 'CAD', newBuyerCount: 2 },
    ]);

    const result = await service.getAdsChannelPerformance({}, scopedAuth);

    expect(financePublic.summarizeAdsByChannel).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(orderPublic.summarizeNewBuyersByChannel).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      {
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
        newBuyerCount: 4,
        ctrBps: 100,
        conversionBps: 800,
        cpaAmount: 2000,
      },
      {
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'CAD',
        spendAmount: 5000,
        attributedSalesAmount: 15000,
        impressions: 5000,
        clicks: 50,
        attributedOrdersCount: 5,
        newBuyerCount: 2,
        ctrBps: 100,
        conversionBps: 1000,
        cpaAmount: 2500,
      },
    ]);
    expect(result[0]).not.toHaveProperty('externalBuyerId');
  });

  test('ads seller attribution scopes and maps seller metrics', async () => {
    financePublic.summarizeAdsBySeller.mockResolvedValueOnce([
      {
        sellerEmployeeCode: 'J2508',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
      },
      {
        sellerEmployeeCode: 'UNASSIGNED',
        currency: 'CAD',
        spendAmount: 0,
        attributedSalesAmount: 0,
        impressions: 0,
        clicks: 0,
        attributedOrdersCount: 0,
      },
    ]);

    const result = await service.getAdsSellerAttribution({}, scopedAuth);

    expect(financePublic.summarizeAdsBySeller).toHaveBeenCalledWith(
      { shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      {
        sellerEmployeeCode: 'J2508',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
        ctrBps: 100,
        conversionBps: 800,
        cpaAmount: 1000,
      },
      {
        sellerEmployeeCode: 'UNASSIGNED',
        currency: 'CAD',
        spendAmount: 0,
        attributedSalesAmount: 0,
        impressions: 0,
        clicks: 0,
        attributedOrdersCount: 0,
        ctrBps: null,
        conversionBps: null,
        cpaAmount: null,
      },
    ]);
  });

  test('ads daily scopes filters and maps daily attribution metrics', async () => {
    financePublic.summarizeAdsDaily.mockResolvedValueOnce([
      {
        reportDate: '2026-07-11',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
      },
    ]);

    const result = await service.getAdsDaily({ salesChannelCode: 'AMAZON' }, scopedAuth);

    expect(financePublic.summarizeAdsDaily).toHaveBeenCalledWith(
      { salesChannelCode: 'AMAZON', shopIds: [shopId] },
      expect.objectContaining({ system: true, source: 'REPORT' }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        reportDate: '2026-07-11',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        currency: 'USD',
        spendAmount: 8000,
        attributedSalesAmount: 24000,
        impressions: 10000,
        clicks: 100,
        attributedOrdersCount: 8,
        ctrBps: 100,
        conversionBps: 800,
        cpaAmount: 1000,
      }),
    ]);
  });
});
