jest.mock('../../../src/modules/finance/repositories/financeRecalculationRequest.repository', () => ({ prepareGuard: jest.fn(), lockOrder: jest.fn() }));
jest.mock('../../../src/modules/order/public', () => ({
  pageFinanceItems: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findItemById: jest.fn(),
  findItemIds: jest.fn(),
  resolveBatchSearch: jest.fn(),
  findItemsByIds: jest.fn(),
  listItems: jest.fn(),
  listItemsByOrder: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/public', () => ({ getFulfillmentPlanForOrderItem: jest.fn() }));

jest.mock('../../../src/modules/shipment/public', () => ({
  getShipmentByOrderItem: jest.fn(),
  hasTrackingHistoryForOrderItem: jest.fn().mockResolvedValue(false),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  ...jest.requireActual('../../../src/modules/auth/services/actionAccess.service'),
  canAccessScope: jest.fn(),
  listOperatingCostAccounts: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({ getEmployeeProfileByEmployeeCode: jest.fn() }));

jest.mock('../../../src/modules/organization/public', () => ({
  getTeamByCode: jest.fn(),
  listTeamMembers: jest.fn(),
  listAccountOrganizationSummaries: jest.fn(),
}));

jest.mock('../../../src/modules/finance/repositories/financeSnapshot.repository', () => ({
  updateActualVendorCost: jest.fn(),
  snapshotCollection: 'financesnapshots',
  listMatchingItemIds: jest.fn(),
  findByOrderItem: jest.fn(),
  list: jest.fn(),
  listByOrder: jest.fn(),
  listByOrderItemIds: jest.fn(),
  listFulfillmentCostFields: jest.fn(),
  summarizeOrderPnl: jest.fn(),
  summarizeBySeller: jest.fn(),
  summarizeSellerDaily: jest.fn(),
  summarizeByTeam: jest.fn(),
  summarizeDaily: jest.fn(),
  summarizeAdsBySeller: jest.fn(),
  summarizeAdsSellerDaily: jest.fn(),
  listOrderProfitability: jest.fn(),
  listFilterOptions: jest.fn(),
  findDateBounds: jest.fn(),
  upsertByOrderItem: jest.fn(),
  matchesCalculatedValues: jest.fn(),
}));

jest.mock('../../../src/modules/finance/repositories/financeImport.repository', () => ({
  listSourceReferencesByOrderItem: jest.fn(),
  sumFeesByOrderItem: jest.fn(),
  hasAllocatedFeesByOrderItem: jest.fn(),
  sumRefundsByOrderItem: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

const orderPublic = require('../../../src/modules/order/public');
const mappingPublic = require('../../../src/modules/mapping/public');
const shipmentPublic = require('../../../src/modules/shipment/public');
const authPublic = require('../../../src/modules/auth/public');
const hrPublic = require('../../../src/modules/hr/public');
const organizationPublic = require('../../../src/modules/organization/public');
const repository = require('../../../src/modules/finance/repositories/financeSnapshot.repository');
const financeImportRepository = require('../../../src/modules/finance/repositories/financeImport.repository');
const auditPublic = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/finance/services/financeSnapshot.service');

test('canonical P&L keeps internal fee separate and preserves vendor shipping', () => {
  const pnl = service.calculateOrderPnl({
    customerPaidAmount: 9240, netRevenueAmount: 9240, feeAmount: 677,
    actualVendorTotalAmount: 3564, actualVendorBaseCostAmount: 2559,
    actualVendorShippingAmount: 1005, totalCostAmount: 3814,
    costLines: [{ code: 'LNG_FULFILLMENT_FEE', amount: 100 }],
  });
  expect(pnl).toMatchObject({ totalCostAmount: 3664, baseCostAmount: 2559, profitAmount: 4899 });
});

describe('financeSnapshot.service', () => {
  const orderId = '660000000000000000140001';
  const orderItemId = '660000000000000000140002';
  const shopId = '660000000000000000140003';
  const planId = '660000000000000000140004';
  const vendorProductId = '660000000000000000140005';
  const vendorCostCenterId = '660000000000000000140006';
  const shipmentId = '660000000000000000140007';
  let transactionSession;

  test('Workbench costs require Finance read scope and return only confirmed effective totals', async () => {
    await expect(service.listActualFulfillmentTotals([orderItemId], { permissions: ['ORDERS:READ'] })).resolves.toEqual([]);
    expect(repository.listFulfillmentCostFields).not.toHaveBeenCalled();
    repository.listFulfillmentCostFields.mockResolvedValueOnce([
      { orderItemId, calculationVersion: 2, costSource: 'ACTUAL', effectiveFulfillmentCostAmount: 2479, currency: 'USD' },
      { orderItemId: 'estimated', calculationVersion: 2, costSource: 'ESTIMATED', effectiveFulfillmentCostAmount: 1169, currency: 'USD' },
      { orderItemId: 'mismatch', actualVendorTotalAmount: 100, actualVendorCurrency: 'EUR', currency: 'USD' },
    ]);
    const auth = { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:READ'] }] };
    await expect(service.listActualFulfillmentTotals([orderItemId], auth))
      .resolves.toEqual([{ orderItemId, totalAmount: 2479, currency: 'USD' }]);
    expect(repository.listFulfillmentCostFields).toHaveBeenCalledWith({ orderItemIds: [orderItemId], accessOr: [{ shopId }] });
  });
  test('operating costs use Vietnam report days rather than UTC boundary dates', async () => {
    repository.summarizeBySeller.mockResolvedValueOnce([{ sellerAccountId: 'seller', currency: 'USD', revenueAmount: 10000, grossProfitAmount: 6000 }]);
    authPublic.listOperatingCostAccounts.mockResolvedValueOnce([{ _id: 'seller', operatingCostAmount: 100,
      operatingCostStartedAt: '2026-11-21T00:00:00+07:00', deactivatedAt: '2026-11-27T23:59:59+07:00' }]);
    const [row] = await service.summarizeBySeller({ timeZone: 'Asia/Ho_Chi_Minh', dateFrom: '2026-11-21T00:00:00+07:00', dateTo: '2026-11-27T23:59:59+07:00' });
    expect(row).toMatchObject({ operatingCostAmount: 700, operatingCostDays: 7 });
  });

  test('resolves zero cost during account lifetime without inventing costs outside it', async () => {
    authPublic.listOperatingCostAccounts.mockResolvedValueOnce([{ _id: 'seller', operatingCostAmount: 0, createdAt: '2026-11-02T00:00:00-08:00', deactivatedAt: '2026-11-03T23:59:59-08:00' }]);
    const costs = await service.resolveOperatingCosts(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'].map(date => ({ sellerAccountId: 'seller', date })));
    expect([...costs.entries()]).toEqual([['seller|2026-11-02', 0], ['seller|2026-11-03', 0]]);
  });

  test('missing source snapshots invalidate totals only within the authorized seller scope', async () => {
    orderPublic.pageFinanceItems.mockResolvedValueOnce([
      { _id: orderItemId, orderId, shopId, sku: 'J2508-A', currency: 'USD', orderedAt: new Date('2026-11-24T12:00:00Z') },
      { _id: '660000000000000000140099', orderId, shopId, sku: 'OTHER-A', currency: 'EUR', orderedAt: new Date('2026-11-24T12:00:00Z') },
    ]);
    hrPublic.getEmployeeProfileByEmployeeCode.mockImplementation(async code => ({ accountId: code === 'J2508' ? '660000000000000000140008' : '660000000000000000140088' }));
    repository.summarizeBySeller.mockResolvedValue([{ sellerEmployeeCode: 'J2508', currency: 'USD', grossProfitAmount: 500, itemCount: 1 }]);
    const rows = await service.summarizeBySeller({ dateFrom: '2026-11-24', dateTo: '2026-11-25', accessOr: [{ sellerAccountId: '660000000000000000140008' }] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ missingSnapshotCount: 1, itemCount: 2, grossProfitAmount: null });
    expect(orderPublic.pageFinanceItems).toHaveBeenCalledWith(expect.any(Object), undefined, 500, { snapshotCollection: 'financesnapshots' });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test('counts distinct source orders and preserves their known revenue when snapshots are missing', async () => {
    repository.summarizeSellerDaily.mockResolvedValueOnce([{ date: '2026-11-24', sellerEmployeeCode: 'J2508', currency: 'USD', itemCount: 1, orderIds: [orderId], orderCount: 1, revenueAmount: 1000 }]);
    orderPublic.pageFinanceItems.mockResolvedValueOnce([
      { _id: orderItemId, orderId, shopId, sku: 'J2508-A', currency: 'USD', price: { itemPriceAmount: 500, shippingPriceAmount: 100 }, orderedAt: new Date('2026-11-24T12:00:00Z') },
      { _id: '660000000000000000140099', orderId: '660000000000000000140088', shopId, sku: 'J2508-B', currency: 'USD', price: { itemPriceAmount: 900 }, orderedAt: new Date('2026-11-24T12:00:00Z') },
    ]);
    authPublic.listOperatingCostAccounts.mockResolvedValue([]);
    const [row] = await service.summarizeSellerDaily({});
    expect(row).toMatchObject({ itemCount: 3, orderCount: 2, revenueAmount: 2500, missingSnapshotCount: 2 });
    expect(row.orderIds.map(String)).toEqual(expect.arrayContaining([orderId, '660000000000000000140088']));
  });

  test('order detail exposes the missing sibling instead of a complete profit', async () => {
    repository.listByOrder.mockResolvedValue([{ orderId, orderItemId, shopId, currency: 'USD', totalCostAmount: 100, grossProfitAmount: 500 }]);
    orderPublic.pageFinanceItems.mockResolvedValueOnce([{ _id: '660000000000000000140099', orderId, shopId, sku: 'J2508-X', currency: 'USD' }]);
    orderPublic.findItemsByIds.mockResolvedValue([]);
    const result = await service.getOrderSummary(orderId, { system: true });
    expect(result).toMatchObject({ itemCount: 2, missingSnapshotCount: 1, grossProfitAmount: null, totalCostAmount: null });
    expect(result.snapshots.some(row => row.missingSnapshot)).toBe(true);
  });

  test('exports item rows from every repository page even when UI groups orders', async () => {
    const row = { _id: 'snapshot', orderId, orderItemId, shopId, currency: 'USD' };
    repository.list.mockResolvedValueOnce({ items: [row], total: 2, page: 1, limit: 1 })
      .mockResolvedValueOnce({ items: [{ ...row, orderItemId: '660000000000000000140099' }], total: 2, page: 2, limit: 1 });
    repository.summarizeOrderPnl.mockResolvedValue([]);
    orderPublic.findItemsByIds.mockResolvedValue([]);
    const csv = await service.exportSnapshotsCsv({ groupBy: 'ORDER' }, { system: true });
    expect(csv).toContain('660000000000000000140099');
    expect(repository.list.mock.calls.slice(-2).map(call => call[0].groupBy)).toEqual(['ITEM', 'ITEM']);
  });

  test('does not audit finance reads', async () => {
    const auth = {
      accountId: '660000000000000000140099',
      permissions: ['FINANCE:READ'],
      auditContext: { requestId: 'finance-snapshot-read' },
    };
    repository.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    repository.summarizeOrderPnl.mockResolvedValue([]);
    orderPublic.findItemsByIds.mockResolvedValue([]);
    repository.findByOrderItem.mockResolvedValue({ _id: '660000000000000000140020', orderItemId, orderId, shopId });
    repository.listByOrder.mockResolvedValue([]);

    await service.listSnapshots({ page: 1, limit: 20 }, auth);
    await service.getSnapshotByOrderItem(orderItemId, auth);
    await service.getOrderSummary(orderId, auth);

    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('hydrates the current page while its P&L summary is still loading', async () => {
    let finishSummary;
    repository.summarizeOrderPnl.mockReturnValueOnce(new Promise(resolve => { finishSummary = resolve; }));
    repository.list.mockResolvedValueOnce({ items: [{ orderId, orderItemId, shopId }], total: 1, page: 1, limit: 10 });
    orderPublic.findItemsByIds.mockResolvedValueOnce([{
      _id: orderItemId,
      externalOrderId: 'external-order',
      title: 'Saved title',
      externalData: { etsy: { listingImageThumbnailUrl: 'https://example.test/thumbnail.png' } },
    }]);

    const page = service.listSnapshots({ page: 1, limit: 10 }, { system: true });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(orderPublic.findItemsByIds).toHaveBeenLastCalledWith([orderItemId], {
        select: expect.stringContaining('externalData.etsy.listingImageThumbnailUrl'),
      });
    } finally {
      finishSummary([]);
      await page;
    }
    expect((await page).items[0]).toMatchObject({
      externalOrderId: 'external-order',
      productTitle: 'Saved title',
      productImageUrl: 'https://example.test/thumbnail.png',
    });
  });

  test('shares overlapping page reads only within the same effective Finance scope', async () => {
    const otherShopId = '660000000000000000140009';
    const shopAuth = (scopeId) => ({ scopes: [{ scopeType: 'shop', scopeId, permissions: ['FINANCE:READ'] }] });
    const query = { groupBy: 'ORDER', page: 1, limit: 10 };
    const snapshot = { orderId, orderItemId, shopId, currency: 'USD' };
    let finish;
    repository.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 10 })
      .mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 10 });
    repository.summarizeOrderPnl.mockResolvedValue([]);
    orderPublic.findItemsByIds.mockResolvedValue([]);

    const first = service.listSnapshots(query, shopAuth(shopId));
    const second = service.listSnapshots({ ...query }, shopAuth(shopId));
    const otherShop = service.listSnapshots(query, shopAuth(otherShopId));
    finish({
      items: [snapshot],
      groupedRows: [{ orderId, currency: 'USD', revenueAmount: 1500, profitAmount: 500 }],
      total: 1,
      page: 1,
      limit: 10,
    });

    const [firstPage, secondPage, otherShopPage] = await Promise.all([first, second, otherShop]);
    expect(secondPage).toEqual(firstPage);
    expect(firstPage.items[0]).toMatchObject({
      rowType: 'ORDER',
      orderId,
      children: [expect.objectContaining({ orderItemId })],
      margin: { grossProfitAmount: 500 },
    });
    expect(otherShopPage.items).toEqual([]);
    expect(repository.list.mock.calls.map(([filter]) => filter.accessOr)).toEqual([
      [{ shopId }],
      [{ shopId: otherShopId }],
    ]);
    expect(repository.summarizeOrderPnl).toHaveBeenCalledTimes(2);

    await expect(service.listSnapshots(query, shopAuth(shopId))).resolves.toMatchObject({ items: [] });
    expect(repository.list).toHaveBeenCalledTimes(3);
  });

  test('returns readable filter options limited by finance scope', async () => {
    const auth = {
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000140009', permissions: ['FINANCE:READ'] }],
    };
    repository.listFilterOptions.mockResolvedValue({
      channels: ['AMAZON'],
      marketplaces: ['AMAZON_US'],
      sellers: [{ employeeCode: 'J2508', name: 'Seller' }],
      teams: [{ id: '660000000000000000140009', code: 'SALES_A', name: 'Sales A' }],
      departments: [],
    });

    await expect(service.listFilterOptions(auth)).resolves.toMatchObject({ channels: ['AMAZON'] });
    expect(repository.listFilterOptions).toHaveBeenCalledWith({ accessOr: [{ teamId: '660000000000000000140009' }] });
  });

  const item = {
    _id: orderItemId,
    orderId,
    shopId,
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'AMAZON_US',
    sku: 'J2508-TS1S-05032026-335',
    price: {
      itemPriceAmount: 3385,
      itemTaxAmount: 237,
      shippingPriceAmount: 595,
      shippingTaxAmount: 0,
      giftWrapPriceAmount: 0,
      giftWrapTaxAmount: 0,
      itemPromotionDiscountAmount: 100,
      shipPromotionDiscountAmount: 0,
      currency: 'USD',
    },
    externalData: { finance: { feeAmount: 300, refundAmount: 200 } },
  };

  const fulfillmentPlan = {
    id: planId,
    vendorProduct: { id: vendorProductId },
    vendorCostCenter: { id: vendorCostCenterId },
    costEstimate: {
      currency: 'USD',
      totalAmount: 1228,
      lines: [
        { code: 'BASE_COST', label: 'Base cost', amount: 1200 },
        { code: 'IMPORT_TAX', label: 'Import tax', amount: 28 },
      ],
    },
  };

  test('refund preview requires a matching finance snapshot and scoped write access', async () => {
    const auth = { scopes: [{ scopeType: 'shop', scopeId: 'shop-a', permissions: ['FINANCE:WRITE'] }] };
    repository.findByOrderItem.mockResolvedValue({ shopId: 'shop-a' });
    await expect(service.assertVendorRefundAccess(orderItemId, 'shop-a', auth)).resolves.toBeUndefined();
    await expect(service.assertVendorRefundAccess(orderItemId, 'shop-b', auth)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.assertVendorRefundAccess(orderItemId, 'shop-a', { permissions: ['FINANCE:READ'] }))
      .rejects.toMatchObject({ statusCode: 403 });
    repository.findByOrderItem.mockResolvedValueOnce(null);
    await expect(service.assertVendorRefundAccess(orderItemId, 'shop-a', auth)).rejects.toMatchObject({ statusCode: 403 });
  });

  describe('shipped vendor rematch', () => {
    const charge = { currency: 'USD', totalAmount: 770, allocation: { vendorOrderId: 'old' } };
    const input = { expectedAmount: 770, currency: 'USD', shipmentId: 'shipment' };
    const writer = { permissions: ['FINANCE:WRITE'] };
    const release = (refundAmount, actor = writer) => service.releaseVendorCostForRematch(orderItemId,
      { vendorCost: charge }, { ...input, refundAmount }, actor, transactionSession);

    beforeEach(() => {
      repository.findByOrderItem.mockResolvedValue({ orderItemId, customerPaidAmount: 2765, feeAmount: 287,
        currency: 'USD', shipmentId: 'shipment', actualVendorTotalAmount: 770, actualVendorCurrency: 'USD',
        actualVendorAllocation: charge.allocation, totalCostAmount: 745 });
      repository.updateActualVendorCost.mockImplementation(async (_, patch) => patch);
    });

    test.each([[770, 0], [200, 570], [0, 770]])('refund %i retains %i once through reprice and new charge', async (refund, retained) => {
      await release(refund);
      const [, patch, options] = repository.updateActualVendorCost.mock.calls[0];
      expect(options.session).toBe(transactionSession);
      expect(patch).toMatchObject({ retainedVendorCostAmount: retained, actualVendorTotalAmount: null,
        actualVendorAllocation: null, shipmentId: null, totalCostAmount: null });
      const { calculateSnapshotFinancials } = require('../../../src/modules/finance/services/financeCalculation.service');
      const next = { ...patch, customerPaidAmount: 2765, feeAmount: 287, costStatus: 'PRESENT', totalCostAmount: 800 };
      expect(calculateSnapshotFinancials(next).effectiveFulfillmentCostAmount).toBe(800 + retained);
      const actual = { ...next, actualVendorTotalAmount: 900 };
      expect(calculateSnapshotFinancials(actual).profitBeforeAdsAmount).toBe(1578 - retained);
      expect(calculateSnapshotFinancials({ ...actual, ...calculateSnapshotFinancials(actual) }).effectiveFulfillmentCostAmount).toBe(900 + retained);
    });

    test.each([
      [false, 0, 'current', false], [true, 100, 'current', false],
      [true, 0, 'stale', false], [true, 0, 'current', true],
    ])('reviewed refund confirmed=%s extra=%i revision=%s allows rematch=%s', async (confirmed, extra, version, allowed) => {
      const capturedAt = new Date('2026-12-20T12:00:00.000Z');
      const review = { originalAmount: 1270, refundAmount: 500, confirmed, reason: 'private', actorId: 'operator' };
      const allocation = { ...charge.allocation, cancellationRefundHistory: [review] };
      const snapshot = { actualVendorTotalAmount: 770, actualVendorCurrency: 'USD', currency: 'USD',
        actualVendorCapturedAt: capturedAt, actualVendorSource: 'MANUAL_VENDOR_REFUND', actualVendorAllocation: allocation };
      repository.findByOrderItem.mockResolvedValueOnce(snapshot);
      const { toFinanceSnapshotDto } = require('../../../src/modules/finance/dtos/financeSnapshot.dto');
      const dto = toFinanceSnapshotDto(snapshot).actualVendorCost;
      expect(dto.refundReview).toEqual({ confirmed, originalAmount: 1270, refundAmount: 500 });
      expect(dto.allocation).not.toHaveProperty('cancellationRefundHistory');
      const call = service.releaseVendorCostForRematch(orderItemId,
        { vendorCost: { ...charge, capturedAt, allocation, source: 'MANUAL_VENDOR_REFUND' } },
        { ...input, refundAmount: extra, refundRevision: version === 'current' ? capturedAt.toISOString() : 'stale' },
        writer, transactionSession);
      if (allowed) {
        await expect(call).resolves.toBe(770);
      } else {
        await expect(call).rejects.toMatchObject({ statusCode: 409 });
        expect(repository.updateActualVendorCost).not.toHaveBeenCalled();
      }
    });

    test('rejects unverified, excessive and stale refunds', async () => {
      await expect(release(770, { permissions: ['FINANCE:READ'] })).rejects.toMatchObject({ statusCode: 403 });
      await expect(release(771)).rejects.toThrow();
      repository.findByOrderItem.mockResolvedValueOnce({ actualVendorTotalAmount: 800 });
      await expect(release(770)).rejects.toThrow();
      expect(repository.updateActualVendorCost).not.toHaveBeenCalled();
    });
  });

  beforeEach(() => {
    jest.resetAllMocks();
    orderPublic.pageFinanceItems.mockResolvedValue([]);
    transactionSession = { withTransaction: jest.fn(async (callback) => callback()), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(transactionSession);
    authPublic.canAccessScope.mockReturnValue(true);
    orderPublic.findById.mockResolvedValue({ orderedAt: new Date('2026-07-01T00:00:00.000Z') });
    hrPublic.getEmployeeProfileByEmployeeCode.mockResolvedValue({
      accountId: '660000000000000000140008',
      employeeCode: 'J2508',
      fullName: 'J2508 Seller',
    });
    organizationPublic.listAccountOrganizationSummaries.mockResolvedValue([
      {
        accountId: '660000000000000000140008',
        team: { id: '660000000000000000140009', name: 'Sales Team A', code: 'SALES_A' },
        department: { id: '660000000000000000140010', name: 'Sales', code: 'SALES' },
      },
    ]);
    organizationPublic.getTeamByCode.mockResolvedValue({
      id: '660000000000000000140009',
      code: 'SALES',
      name: 'Sales Team',
    });
    organizationPublic.listTeamMembers.mockResolvedValue({
      team: { id: '660000000000000000140009', code: 'SALES', name: 'Sales Team' },
      leaders: [],
      members: [],
    });
    orderPublic.findItemById.mockResolvedValue(item);
    orderPublic.findItemsByIds.mockResolvedValue([item]);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue(fulfillmentPlan);
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue({ id: shipmentId });
    financeImportRepository.sumFeesByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValue(null);
    repository.upsertByOrderItem.mockImplementation(async (_id, payload) => ({
      _id: '660000000000000000140099',
      ...payload,
      createdAt: new Date('2026-07-06T00:00:00.000Z'),
      updatedAt: new Date('2026-07-06T00:00:00.000Z'),
    }));
  });

  describe('action grants', () => {
    const readCost = 'FINANCE_SNAPSHOTS:READ_COST';
    const readProfit = 'FINANCE_SNAPSHOTS:READ_PROFIT';
    const listing = 'FINANCE_SNAPSHOTS:LIST';
    const snapshot = {
      orderId, orderItemId, shopId, currency: 'USD', calculationVersion: 2,
      customerPaidAmount: 3000, recognizedNetRevenueAmount: 3000, feeAmount: 101,
      effectiveFulfillmentCostAmount: 1234, estimatedFulfillmentCostAmount: 1200,
      costVarianceAmount: 34, baseCostAmount: 1000, costLines: [{ amount: 1234 }],
      actualVendorTotalAmount: 1234, actualVendorShippingAmount: 234,
      actualVendorAllocation: { amount: 1234 }, costComponents: [{ amount: 1234 }],
      profitBeforeAdsAmount: 1665, grossMarginBps: 5550,
    };
    const aggregate = {
      orderId, currency: 'USD', revenueAmount: 3000, marketplaceFeeAmount: 101,
      profitAmount: 1665, marginBps: 5550, knownCostAmount: 1234,
      baseCostAmount: 1000, totalCostAmount: 1234, additionalFulfillmentCostAmount: 234,
      totalDeductionAmount: 1335, estimatedFulfillmentCostAmount: 1200, costVarianceAmount: 34,
    };
    function reader(permissions, scopes = []) {
      return authPublic.projectAction({ actionRbac: true, permissions: [listing, ...permissions], scopes }, listing, ['FINANCE:READ']);
    }

    test('shared grouped pages mask children and currency totals per caller without mutating the cached DTO', async () => {
      repository.list.mockResolvedValue({ items: [snapshot], groupedRows: [aggregate], total: 1 });
      repository.summarizeOrderPnl.mockResolvedValue([aggregate]);
      const [limited, full] = await Promise.all([
        service.listSnapshots({ groupBy: 'ORDER' }, reader([readProfit])),
        service.listSnapshots({ groupBy: 'ORDER' }, reader([readCost, readProfit])),
      ]);
      expect(repository.list).toHaveBeenCalledTimes(1);
      expect(full.items[0].children[0].actualVendorCost.totalAmount).toBe(1234);
      expect(full.summaryByCurrency[0].profitAmount).toBe(1665);
      expect(limited.items[0]).toMatchObject({
        cost: { totalCostAmount: null }, margin: { grossProfitAmount: null }, profitBeforeAdsAmount: null,
        children: [{
          costComponents: [], costVarianceAmount: null, estimatedFulfillmentCostAmount: null,
          actualVendorCost: { totalAmount: null, shippingAmount: null, allocation: null },
          orderPnl: { profitAmount: null, totalDeductionAmount: null, additionalFulfillmentCostAmount: null },
          cost: { costLines: [], totalCostAmount: null }, revenue: { customerPaidAmount: 3000 },
        }],
      });
      expect(limited.summaryByCurrency[0]).toMatchObject({
        knownCostAmount: null, baseCostAmount: null, totalCostAmount: null, totalDeductionAmount: null, profitAmount: null,
      });
    });

    test('cost permission in one shop never exposes a different shop, unfiltered totals or inferred profit', async () => {
      const scoped = reader([], [{ scopeType: 'shop', scopeId: shopId, permissions: [readCost] }]);
      repository.list.mockResolvedValue({ items: [snapshot, { ...snapshot, shopId: orderId }], total: 2 });
      repository.summarizeOrderPnl.mockResolvedValue([aggregate]);
      const page = await service.listSnapshots({}, scoped);
      expect(page.items[0]).toMatchObject({
        cost: { totalCostAmount: 1234 }, margin: { grossProfitAmount: null }, revenue: { feeAmount: null },
        orderPnl: { totalDeductionAmount: null, marketplaceFeeAmount: null, profitAmount: null },
      });
      expect(page.items[1].cost.totalCostAmount).toBeNull();
      expect(page.summaryByCurrency[0].totalCostAmount).toBeNull();
      repository.findByOrderItem.mockResolvedValue(snapshot);
      financeImportRepository.listSourceReferencesByOrderItem.mockResolvedValue([{ amount: 101 }]);
      const detail = await service.getSnapshotByOrderItem(orderItemId, scoped);
      expect(detail.evidence.sourceReferences[0].amount).toBeNull();
      expect(detail.actualVendorCost.totalAmount).toBe(1234);
    });

    test('order summary and currency groups include no sensitive totals or source amounts', async () => {
      repository.listByOrder.mockResolvedValue([snapshot]);
      const summary = await service.getOrderSummary(orderId, reader([]));
      for (const row of [summary, summary.summaryByCurrency[0]]) {
        expect(row).toMatchObject({ totalCostAmount: null, baseCostAmount: null, grossProfitAmount: null, grossMarginBps: null });
        expect(row.snapshots[0].effectiveFulfillmentCostAmount).toBeNull();
      }
    });

    test('batch search and CSV both use the caller permissions', async () => {
      orderPublic.resolveBatchSearch.mockResolvedValue([{ orderItemId, value: 'sku' }]);
      repository.listMatchingItemIds.mockResolvedValue([orderItemId]);
      repository.list.mockResolvedValue({ items: [snapshot], total: 1 });
      repository.summarizeOrderPnl.mockResolvedValue([aggregate]);
      const query = { batchSearch: { field: 'sku', values: ['sku'] } };
      const page = await service.listSnapshots(query, reader([]));
      expect(page.batchMatched).toEqual(['sku']);
      expect(page.items[0].profitBeforeAdsAmount).toBeNull();
      const csv = await service.exportSnapshotsCsv(query, reader([]));
      expect(csv.split('\r\n')[1].split(',').slice(11, 15)).toEqual(['', '', '', '']);
    });

    test('workbench cost reads reproject the exact cost grant rather than using the order permission', async () => {
      const auth = reader([], [{ scopeType: 'shop', scopeId: shopId, permissions: [readCost] }]);
      await expect(service.listActualFulfillmentTotals([orderItemId], reader([]))).resolves.toEqual([]);
      expect(repository.listFulfillmentCostFields).not.toHaveBeenCalled();
      repository.listFulfillmentCostFields.mockResolvedValue([]);
      await service.listActualFulfillmentTotals([orderItemId], auth);
      expect(repository.listFulfillmentCostFields).toHaveBeenCalledWith({
        orderItemIds: [orderItemId], accessOr: [{ shopId }],
      });
    });

    test('rejects changed order item ownership before creating a recalculation guard', async () => {
      const auth = { actionRbac: true, scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }] };
      repository.findByOrderItem.mockResolvedValue({ shopId });
      orderPublic.findItemById.mockResolvedValue({ ...item, shopId: orderId });
      await expect(service.recalculateOrderItem(orderItemId, auth)).rejects.toMatchObject({ statusCode: 403 });
      expect(require('../../../src/modules/finance/repositories/financeRecalculationRequest.repository').prepareGuard).not.toHaveBeenCalled();
      expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
    });

    test('checks every bulk order scope before any guard, snapshot write or audit', async () => {
      const second = '660000000000000000140299';
      orderPublic.listItemsByOrder.mockResolvedValueOnce([item]).mockResolvedValueOnce([{ ...item, shopId: second }]);
      repository.listByOrderItemIds.mockResolvedValue([]);
      const auth = { actionRbac: true, scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }] };
      await expect(service.recalculateOrders([orderId, second], auth)).rejects.toMatchObject({ statusCode: 403 });
      expect(require('../../../src/modules/finance/repositories/financeRecalculationRequest.repository').prepareGuard).not.toHaveBeenCalled();
      expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
      expect(auditPublic.record).not.toHaveBeenCalled();
    });

    test('recalculation permission alone exposes neither cost nor profit on item, order or bulk', async () => {
      orderPublic.listItemsByOrder.mockResolvedValue([item]);
      repository.listByOrderItemIds.mockResolvedValue([]);
      const auth = { actionRbac: true, permissions: ['FINANCE:WRITE'] };
      const result = await service.recalculateOrderItem(orderItemId, auth);
      expect(result.cost.totalCostAmount).toBeNull();
      const order = await service.recalculateOrder(orderId, auth);
      expect(order.snapshots[0].profitBeforeAdsAmount).toBeNull();
      expect(order.summary).toMatchObject({ baseCostAmount: null, grossProfitAmount: null });
      const bulk = await service.recalculateOrders([orderId], auth);
      expect(bulk.succeeded[0].summary).toMatchObject({ baseCostAmount: null, grossProfitAmount: null });
    });
  });

  test('recalculates estimated snapshot from order item and fulfillment plan', async () => {
    const result = await service.recalculateOrderItem(
      orderItemId,
      { accountId: '660000000000000000140008', permissions: ['FINANCE:WRITE'] },
      { requestId: 'req-finance-1', ipAddress: '127.0.0.1', userAgent: 'jest' },
    );

    expect(orderPublic.findItemById).toHaveBeenNthCalledWith(1, orderItemId, { select: 'orderId' });
    expect(orderPublic.findItemById.mock.calls[1][1].select.split(' ')).toEqual(expect.arrayContaining([
      'price', 'status', 'externalStatus', 'finance', 'externalData.finance',
    ]));
    expect(orderPublic.findById).toHaveBeenCalledTimes(1);
    expect(orderPublic.findById).toHaveBeenCalledWith(orderId, { select: 'orderedAt' });
    expect(mappingPublic.getFulfillmentPlanForOrderItem).toHaveBeenCalledWith(orderItemId);
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        orderId,
        orderItemId,
        shopId,
        fulfillmentPlanId: planId,
        vendorProductId,
        vendorCostCenterId,
        shipmentId,
        itemPriceAmount: 3385,
        taxAmount: 237,
        shippingAmount: 595,
        discountAmount: 100,
        feeAmount: 300,
        refundAmount: 200,
        customerPaidAmount: 3980,
        baseCostAmount: 1200,
        totalCostAmount: 1228,
        costStatus: 'PRESENT',
        snapshotStatus: 'ESTIMATED',
        grossProfitAmount: 2152,
        grossMarginBps: 5407,
        orderedAt: new Date('2026-07-01T00:00:00.000Z'),
        profitStatus: 'ESTIMATED',
        costBasis: 'RATE_CARD',
        feeConfidence: 'ACTUAL',
      }),
      { session: transactionSession },
    );
    expect(result).toMatchObject({
      orderItemId,
      orderedAt: new Date('2026-07-01T00:00:00.000Z'),
      profitStatus: 'ESTIMATED',
      snapshotStatus: 'ESTIMATED',
      revenue: {
        customerPaidAmount: 3980,
        discountAmount: 100,
        feeAmount: 300,
        feeConfidence: 'ACTUAL',
        refundAmount: 200,
      },
      cost: { baseCostAmount: 1200, totalCostAmount: 1228, costStatus: 'PRESENT', costBasis: 'RATE_CARD' },
      margin: { grossProfitAmount: 2152, grossMarginBps: 5407 },
    });
    expect(auditPublic.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: 'ACCOUNT',
        actorAccountId: '660000000000000000140008',
        action: 'FINANCE_ORDER_ITEM_RECALCULATED',
        entityType: 'ORDER_ITEM',
        entityId: orderItemId,
        scopeType: 'SHOP',
        scopeId: shopId,
        outcome: 'SUCCEEDED',
        source: 'HTTP',
        requestId: 'req-finance-1',
        metadata: { snapshotStatus: 'ESTIMATED', costStatus: 'PRESENT' },
        deduplicationKey: expect.stringMatching(
          new RegExp(`^finance-recalculation:finance_order_item_recalculated:order_item:${orderItemId}:`),
        ),
      }),
      { session: transactionSession },
    );
  });

  test('exposes order P&L using the full fulfillment cost', async () => {
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      price: { ...item.price, itemPriceAmount: 10000, shippingPriceAmount: 0, itemPromotionDiscountAmount: 300 },
      externalData: { finance: { feeAmount: 900, refundAmount: 200 } },
    });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce({
      ...fulfillmentPlan,
      costEstimate: {
        ...fulfillmentPlan.costEstimate,
        totalAmount: 4500,
        lines: [{ code: 'BASE_COST', label: 'Base cost', amount: 4000 }],
      },
    });

    const result = await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(result.orderPnl).toEqual({
      marketplaceFeeAmount: 900,
      refundAmount: 200,
      discountAmount: 300,
      baseCostAmount: 4000,
      additionalFulfillmentCostAmount: 500,
      totalCostAmount: 4500,
      totalDeductionAmount: 5900,
      profitAmount: 4100,
    });
  });

  test('uses actual vendor total for order P&L when available', () => {
    expect(service.calculateOrderPnl({
      feeAmount: 300,
      refundAmount: 200,
      discountAmount: 100,
      customerPaidAmount: 3980,
      baseCostAmount: 1200,
      totalCostAmount: 1228,
      actualVendorBaseCostAmount: 853,
      actualVendorTotalAmount: 1378,
    })).toEqual({
      marketplaceFeeAmount: 300,
      refundAmount: 200,
      discountAmount: 100,
      baseCostAmount: 853,
      additionalFulfillmentCostAmount: 525,
      totalCostAmount: 1378,
      totalDeductionAmount: 1978,
      profitAmount: 2002,
    });
  });

  test.each([
    [{ status: 'CANCELLED' }, 0, 'CANCELLED'],
    [{ status: 'REFUNDED' }, 3980, 'REFUNDED'],
    [{ status: 'SHIPPED' }, 200, 'PARTIALLY_REFUNDED'],
  ])('classifies %s financial outcome', (itemStatus, refundAmount, financialStatus) => {
    const sourceItem = itemStatus.status === 'CANCELLED'
      ? { ...item, externalStatus: 'CANCELLED' }
      : { ...item, ...itemStatus };
    expect(service.calculateRevenue(sourceItem, { refundAmount })).toMatchObject({
      refundAmount,
      netRevenueAmount: sourceItem.externalStatus === 'CANCELLED' ? 0 : Math.max(3980 - refundAmount, 0),
      financialStatus,
    });
  });

  test.each(['CANCELLED', 'CANCELED'])('does not estimate marketplace fees for %s items', (status) => {
    const revenue = service.calculateRevenue({ ...item, status, externalData: {}, price: { ...item.price, itemPromotionDiscountAmount: 0 } });
    expect(revenue).toMatchObject({ feeAmount: 0, netRevenueAmount: 0, financialStatus: 'CANCELLED', feeSource: 'ESTIMATED_5_PERCENT' });
    expect(service.calculateMargin(revenue, 0, 'PRESENT')).toMatchObject({ grossProfitAmount: 0, grossMarginBps: 0 });
    expect(service.calculateMargin(revenue, 500, 'PRESENT')).toMatchObject({ grossProfitAmount: -500 });
  });

  test('does not treat a partially cancelled order status as a fully cancelled item', () => {
    const result = service.calculateRevenue({ ...item, status: 'SHIPPED', externalStatus: 'PARTIALLY_CANCELLED' }, { refundAmount: 200 });
    expect(result).toMatchObject({ financialStatus: 'PARTIALLY_REFUNDED', netRevenueAmount: 3780 });
  });

  test('November backfill removes only estimated fees and preserves actual costs', () => {
    const { correction, scope } = require('../../../tools/scripts/maintenance/backfillCancelledEstimatedFees');
    const snapshot = { financialStatus: 'CANCELLED', feeSource: 'ESTIMATED_15_PERCENT', feeAmount: 641, netRevenueAmount: 0, customerPaidAmount: 4275, discountAmount: 0, totalCostAmount: 0, costStatus: 'PRESENT' };
    expect(correction(snapshot, service.calculateMargin)).toEqual({ feeAmount: 0, grossProfitAmount: 0, grossMarginBps: 0 });
    expect(correction({ ...snapshot, actualVendorTotalAmount: 500 }, service.calculateMargin).grossProfitAmount).toBe(-500);
    expect(() => correction({ ...snapshot, feeSource: 'SETTLEMENT' }, service.calculateMargin)).toThrow('eligible');
    expect(() => correction({ ...snapshot, feeAmount: 0 }, service.calculateMargin)).toThrow('eligible');
    expect(scope.orderedAt.$gte.toISOString()).toBe('2026-10-31T17:00:00.000Z');
    expect(scope.orderedAt.$lt.toISOString()).toBe('2026-11-30T17:00:00.000Z');
  });

  test('keeps actual cancellation fees including zero and credits', () => {
    const cancelled = { ...item, externalStatus: 'CANCELLED' };
    expect(service.calculateRevenue(cancelled)).toMatchObject({ feeAmount: 300, feeSource: 'ORDER_IMPORT' });
    for (const feeAmount of [92, 0, -92]) {
      expect(service.calculateRevenue(cancelled, { feeAmount })).toMatchObject({ feeAmount, feeSource: 'SETTLEMENT' });
    }
    expect(service.calculateRevenue({ ...cancelled, externalData: {} })).toMatchObject({ feeAmount: 0 });
  });

  test('recalculate uses linked finance fee and refund rows before externalData fallback', async () => {
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(425);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValueOnce(150);

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({ feeAmount: 425, feeSource: 'SETTLEMENT', refundAmount: 150, grossProfitAmount: 2077 }),
      { session: transactionSession },
    );
  });

  test('marks allocated fees separately from actual item fees in the persisted snapshot', async () => {
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(200);
    financeImportRepository.hasAllocatedFeesByOrderItem.mockResolvedValueOnce(true);
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId,
      expect.objectContaining({ feeAmount: 200, feeConfidence: 'ALLOCATED', feeSource: 'SETTLEMENT' }),
      { session: transactionSession });
  });

  test('recalculate estimates a 5 percent fee only when no actual fee is available', async () => {
    orderPublic.findItemById.mockResolvedValue({ ...item, externalData: {} });

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        customerPaidAmount: 3980,
        feeAmount: 199,
        feeSource: 'ESTIMATED_5_PERCENT',
        grossProfitAmount: 2453,
      }),
      { session: transactionSession },
    );
  });

  test('recalculate stores seller and current team dimensions from SKU employee code', async () => {
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(hrPublic.getEmployeeProfileByEmployeeCode).toHaveBeenCalledWith('J2508');
    expect(organizationPublic.listAccountOrganizationSummaries).toHaveBeenCalledWith(['660000000000000000140008']);
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        sellerEmployeeCode: 'J2508',
        sellerAccountId: '660000000000000000140008',
        sellerName: 'J2508 Seller',
        teamId: '660000000000000000140009',
        teamName: 'Sales Team A',
        teamCode: 'SALES_A',
        departmentId: '660000000000000000140010',
        departmentName: 'Sales',
        departmentCode: 'SALES',
      }),
      { session: transactionSession },
    );
  });

  test('recalculate keeps seller employee code when profile is missing', async () => {
    hrPublic.getEmployeeProfileByEmployeeCode.mockResolvedValueOnce(null);

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({ sellerEmployeeCode: 'J2508', sellerAccountId: null, teamId: null }),
      { session: transactionSession },
    );
    expect(organizationPublic.listAccountOrganizationSummaries).not.toHaveBeenCalled();
  });

  test('recalculates all order items and returns compact totals', async () => {
    const secondOrderItemId = '660000000000000000140222';
    const secondItem = {
      ...item,
      _id: secondOrderItemId,
      price: { ...item.price, itemPriceAmount: 2000, shippingPriceAmount: 0, itemPromotionDiscountAmount: 0 },
    };
    orderPublic.listItemsByOrder.mockResolvedValueOnce([item, secondItem]);
    orderPublic.findItemById.mockResolvedValueOnce(item).mockResolvedValueOnce(secondItem);
    mappingPublic.getFulfillmentPlanForOrderItem
      .mockResolvedValueOnce(fulfillmentPlan)
      .mockResolvedValueOnce({ id: '660000000000000000140223' });

    const result = await service.recalculateOrder(orderId, { permissions: ['FINANCE:WRITE'] });

    expect(orderPublic.listItemsByOrder).toHaveBeenCalledWith(orderId);
    expect(repository.upsertByOrderItem).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      orderId,
      itemCount: 2,
      recalculatedCount: 2,
      missingCostCount: 1,
      summary: { revenueAmount: 5980, baseCostAmount: 1200, grossProfitAmount: 2152 },
    });
    expect(auditPublic.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FINANCE_ORDER_RECALCULATED',
        entityType: 'ORDER',
        entityId: orderId,
        scopeType: 'SHOP',
        scopeId: shopId,
        metadata: { itemCount: 2, recalculatedCount: 2, missingCostCount: 1 },
        deduplicationKey: expect.stringMatching(
          new RegExp(`^finance-recalculation:finance_order_recalculated:order:${orderId}:`),
        ),
      }),
      { session: transactionSession },
    );
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
    expect(repository.upsertByOrderItem.mock.calls.every((call) => call[2]?.session === transactionSession)).toBe(true);
  });

  test('recalculateOrders recalculates multiple orders and returns bulk summary', async () => {
    const secondOrderId = '660000000000000000140299';
    orderPublic.listItemsByOrder.mockResolvedValue([item]);
    orderPublic.findItemById.mockResolvedValue(item);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue(fulfillmentPlan);

    const result = await service.recalculateOrders([orderId, secondOrderId, orderId], { permissions: ['FINANCE:WRITE'] });

    expect(result.totalRequested).toBe(2);
    expect(result.successCount).toBe(2);
    expect(result.failureCount).toBe(0);
    expect(result.recalculatedItemCount).toBe(2);
    expect(result.succeeded).toHaveLength(2);
    expect(result.failed).toEqual([]);
  });

  test('recalculateOrders handles partial failures gracefully', async () => {
    const invalidOrderId = 'invalid-order-id';
    orderPublic.listItemsByOrder.mockResolvedValueOnce([item]);
    orderPublic.findItemById.mockResolvedValue(item);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce(fulfillmentPlan);

    const result = await service.recalculateOrders([orderId, invalidOrderId], { permissions: ['FINANCE:WRITE'] });

    expect(result.totalRequested).toBe(2);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.succeeded[0].orderId).toBe(orderId);
    expect(result.failed[0]).toMatchObject({
      orderId: invalidOrderId,
    });
  });

  test('public item recalculation cannot bypass audit with internal-looking options', async () => {
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] }, null, { suppressAudit: true });

    expect(auditPublic.record).toHaveBeenCalledTimes(1);
  });

  test('snapshot and audit share one transaction and audit failure aborts the operation', async () => {
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] })).rejects.toThrow(
      'audit unavailable',
    );

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.any(Object), {
      session: transactionSession,
    });
    expect(transactionSession.withTransaction).toHaveBeenCalledTimes(1);
    expect(transactionSession.endSession).toHaveBeenCalledTimes(1);
  });

  test('order recalculation aborts before audit when a later item upsert fails', async () => {
    const secondOrderItemId = '660000000000000000140222';
    orderPublic.listItemsByOrder.mockResolvedValueOnce([item, { ...item, _id: secondOrderItemId }]);
    orderPublic.findItemById.mockResolvedValue(item).mockResolvedValueOnce({ ...item, _id: secondOrderItemId });
    repository.upsertByOrderItem
      .mockImplementationOnce(async (_id, payload) => ({ _id: '660000000000000000140099', ...payload }))
      .mockRejectedValueOnce(new Error('second snapshot failed'));

    await expect(service.recalculateOrder(orderId, { permissions: ['FINANCE:WRITE'] })).rejects.toThrow(
      'second snapshot failed',
    );

    expect(repository.upsertByOrderItem).toHaveBeenCalledTimes(2);
    expect(repository.upsertByOrderItem.mock.calls.every((call) => call[2]?.session === transactionSession)).toBe(true);
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(transactionSession.endSession).toHaveBeenCalledTimes(1);
  });

  test('transaction callback replay reuses one server-owned recalculation key', async () => {
    transactionSession.withTransaction.mockImplementationOnce(async (callback) => {
      await callback();
      await callback();
    });

    await service.recalculateOrderItem(
      orderItemId,
      { permissions: ['FINANCE:WRITE'] },
      { requestId: 'request-retry-key' },
    );

    expect(auditPublic.record).toHaveBeenCalledTimes(2);
    const keys = auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(
      new RegExp(`^finance-recalculation:finance_order_item_recalculated:order_item:${orderItemId}:`),
    );
    expect(keys[0]).not.toContain('request-retry-key');
  });

  test('separate recalculations with the same request ID get distinct server-owned keys', async () => {
    const httpContext = { requestId: 'client-reused-request-id' };

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] }, httpContext);
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] }, httpContext);

    const keys = auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys.every((key) => !key.includes(httpContext.requestId))).toBe(true);
  });

  test('scoped user cannot recalculate order items from unauthorized shop', async () => {
    authPublic.canAccessScope.mockReturnValueOnce(false);
    orderPublic.listItemsByOrder.mockResolvedValueOnce([item]);

    await expect(service.recalculateOrder(orderId, { permissions: [], scopes: [] })).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUTHORIZATION_ERROR',
    });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test('team-scoped writer can recalculate an item assigned to that team', async () => {
    authPublic.canAccessScope.mockReturnValue(false);

    await service.recalculateOrderItem(orderItemId, {
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000140009', permissions: ['FINANCE:WRITE'] }],
    });

    expect(repository.upsertByOrderItem).toHaveBeenCalledTimes(1);
  });

  test('persists missing cost snapshot when fulfillment plan has no cost estimate', async () => {
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce({ id: planId });

    const result = await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        baseCostAmount: null,
        totalCostAmount: null,
        costLines: [],
        costStatus: 'MISSING',
        snapshotStatus: 'MISSING_COST',
        missingCostReason: 'COST_ESTIMATE_NOT_AVAILABLE',
        calculationHistory: [
          expect.objectContaining({ snapshotStatus: 'MISSING_COST', missingCostReason: 'COST_ESTIMATE_NOT_AVAILABLE' }),
        ],
        grossProfitAmount: null,
        grossMarginBps: null,
      }),
      { session: transactionSession },
    );
    expect(result).toMatchObject({
      snapshotStatus: 'MISSING_COST',
      margin: { grossProfitAmount: null, grossMarginBps: null },
      orderPnl: {
        baseCostAmount: null,
        additionalFulfillmentCostAmount: null,
        totalCostAmount: null,
        totalDeductionAmount: null,
        profitAmount: null,
      },
    });
  });

  test('recalculates cancelled item with zero fulfillment cost and calculated profit', async () => {
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      externalStatus: 'CANCELLED',
      status: 'CANCELLED',
    });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce(null);
    shipmentPublic.getShipmentByOrderItem.mockResolvedValueOnce(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(92);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValueOnce(3442);

    const result = await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        baseCostAmount: 0,
        totalCostAmount: 0,
        costStatus: 'PRESENT',
        snapshotStatus: 'ESTIMATED',
        financialStatus: 'CANCELLED',
        grossProfitAmount: -92,
        profitStatus: 'ACTUAL',
      }),
      { session: transactionSession },
    );
    expect(result).toMatchObject({
      snapshotStatus: 'ESTIMATED',
      cost: { baseCostAmount: 0, totalCostAmount: 0, costStatus: 'PRESENT' },
      revenue: { financialStatus: 'CANCELLED', customerPaidAmount: 3980, refundAmount: 3442 },
      margin: { grossProfitAmount: -92 },
    });
  });

  test('uses zero cost for a cancelled item with an unmatched blocked plan and no fulfillment evidence', async () => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status: 'CANCELLED' });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({ status: 'BLOCKED', vendor: null, vendorProduct: null, costEstimate: null });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ totalCostAmount: 0, costStatus: 'PRESENT' }), expect.anything());
  });

  test.each([
    { label: 'no shipment', shipment: null, historicalTracking: false, expected: 0 },
    { label: 'shipment without tracking', shipment: { id: shipmentId, status: 'CANCELLED' }, historicalTracking: false, expected: 0 },
    { label: 'shipment with tracking', shipment: { id: shipmentId, status: 'CANCELLED', trackingNumber: 'TRACK123' }, historicalTracking: false, expected: 1228 },
    { label: 'tracking recorded before the latest shipment', shipment: { id: shipmentId, status: 'CANCELLED' }, historicalTracking: true, expected: 1228 },
  ])('uses tracking evidence to calculate cancelled item cost with $label', async ({ shipment, historicalTracking, expected }) => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status: 'CANCELLED', externalData: {} });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue(fulfillmentPlan);
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(shipment);
    shipmentPublic.hasTrackingHistoryForOrderItem.mockResolvedValueOnce(historicalTracking);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(92);

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      recognizedNetRevenueAmount: 0,
      feeAmount: 92,
      effectiveFulfillmentCostAmount: expected,
      profitBeforeAdsAmount: -92 - expected,
    }), expect.anything());
  });

  test('retains estimated profit for an active item without tracking', async () => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status: 'TRACKING_PENDING' });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      effectiveFulfillmentCostAmount: 1228,
      profitStatus: 'ESTIMATED',
    }), expect.anything());
    expect(shipmentPublic.hasTrackingHistoryForOrderItem).not.toHaveBeenCalled();
  });

  test('keeps the actual fee when dropping a foreign-currency estimate on an untracked cancelled item', async () => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status: 'CANCELLED' });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      ...fulfillmentPlan, costEstimate: { ...fulfillmentPlan.costEstimate, currency: 'EUR' },
    });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(92);

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      effectiveFulfillmentCostAmount: 0,
      feeAmount: 92,
      profitBeforeAdsAmount: -92,
    }), expect.anything());
  });

  test('preserves actual vendor cost for cancelled items even without tracking', async () => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status: 'CANCELLED' });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({ status: 'BLOCKED', vendor: null, costEstimate: null });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValue(null);
    repository.findByOrderItem.mockResolvedValue({ actualVendorTotalAmount: 500, actualVendorCurrency: 'USD' });
    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ effectiveFulfillmentCostAmount: 500 }), expect.anything());
  });

  test('a Mapping refresh records the new estimate while retaining actual vendor cost for profit', async () => {
    repository.findByOrderItem.mockResolvedValue({
      actualVendorTotalAmount: 1200,
      actualVendorCurrency: 'USD',
      estimatedFulfillmentCostAmount: 1600,
    });
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      ...fulfillmentPlan,
      costEstimate: { totalAmount: 1500, currency: 'USD', lines: [{ code: 'BASE_COST', amount: 1500 }] },
    });

    await service.recalculateOrderItem(orderItemId, { system: true, source: 'MAPPING' });

    const [, payload] = repository.upsertByOrderItem.mock.calls[0];
    expect(payload).toMatchObject({
      estimatedFulfillmentCostAmount: 1500, effectiveFulfillmentCostAmount: 1200, costSource: 'ACTUAL',
    });
    expect(payload).not.toHaveProperty('actualVendorTotalAmount');
  });

  test('recalculates unshipped refunded item without treating missing tracking as evidence of zero production cost', async () => {
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      externalStatus: 'Refunded',
      status: 'TRACKING_PENDING',
    });
    shipmentPublic.getShipmentByOrderItem.mockResolvedValueOnce(null);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce(fulfillmentPlan);
    financeImportRepository.sumFeesByOrderItem.mockResolvedValueOnce(92);
    financeImportRepository.sumRefundsByOrderItem.mockResolvedValueOnce(3980);

    const result = await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({
        baseCostAmount: 1200,
        totalCostAmount: 1228,
        costStatus: 'PRESENT',
        snapshotStatus: 'ESTIMATED',
        financialStatus: 'REFUNDED',
        grossProfitAmount: -1420,
        profitStatus: 'ESTIMATED',
      }),
      { session: transactionSession },
    );
    expect(result).toMatchObject({
      snapshotStatus: 'ESTIMATED',
      cost: { baseCostAmount: 1200, totalCostAmount: 1228, costStatus: 'PRESENT' },
      revenue: { financialStatus: 'REFUNDED', customerPaidAmount: 3980, refundAmount: 3980 },
      margin: { grossProfitAmount: -1420 },
    });
  });

  test('does not calculate profit when the base cost line is missing', async () => {
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValueOnce({
      ...fulfillmentPlan,
      costEstimate: { totalAmount: 1228, lines: [{ code: 'IMPORT_TAX', amount: 28 }] },
    });

    await service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(
      orderItemId,
      expect.objectContaining({ costStatus: 'MISSING', grossProfitAmount: null }),
      { session: transactionSession },
    );
  });

  test('missing order item returns not found', async () => {
    orderPublic.findItemById.mockResolvedValue(null);

    await expect(service.recalculateOrderItem(orderItemId, { permissions: ['FINANCE:WRITE'] })).rejects.toMatchObject({
      statusCode: 404,
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  test('scoped user cannot read snapshot from unauthorized shop', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000140099',
      orderId,
      orderItemId,
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      snapshotStatus: 'ESTIMATED',
    });

    await expect(service.getSnapshotByOrderItem(orderItemId, { permissions: [], scopes: [] })).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUTHORIZATION_ERROR',
    });
  });

  test('returns rate-card and normalized source references with item evidence', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000140099',
      orderId,
      orderItemId,
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      costRateVersion: 3,
      costRateEffectiveFrom: new Date('2026-08-01T00:00:00.000Z'),
      snapshotStatus: 'ESTIMATED',
    });
    financeImportRepository.listSourceReferencesByOrderItem.mockResolvedValueOnce([
      { sourceKind: 'FEE', sourceRef: 'transactions.csv', importBatchId: '660000000000000000140088' },
    ]);

    const result = await service.getSnapshotByOrderItem(orderItemId, { permissions: ['FINANCE:READ'] });

    expect(result.costRate).toMatchObject({ version: 3, effectiveFrom: new Date('2026-08-01T00:00:00.000Z') });
    expect(result.evidence.sourceReferences).toEqual([
      expect.objectContaining({ sourceKind: 'FEE', sourceRef: 'transactions.csv' }),
    ]);
  });

  test('order summary uses persisted gross profit instead of customer paid minus total cost', async () => {
    repository.listByOrder.mockResolvedValueOnce([
      {
        orderId,
        orderItemId,
        shopId,
        customerPaidAmount: 3980,
        baseCostAmount: 1200,
        totalCostAmount: 1228,
        grossProfitAmount: 2180,
        currency: 'USD',
        snapshotStatus: 'ESTIMATED',
      },
    ]);

    const result = await service.getOrderSummary(orderId, { permissions: ['FINANCE:READ'] });

    expect(result.grossProfitAmount).toBe(2180);
    expect(result.grossMarginBps).toBe(5477);
  });

  test('order summary exposes all item deductions and recalculation history', async () => {
    repository.listByOrder.mockResolvedValueOnce([
      {
        orderId,
        orderItemId,
        shopId,
        customerPaidAmount: 10000,
        feeAmount: 900,
        refundAmount: 200,
        discountAmount: 300,
        baseCostAmount: 4000,
        totalCostAmount: 4500,
        grossProfitAmount: 4100,
        currency: 'USD',
        snapshotStatus: 'ESTIMATED',
        calculationHistory: [
          {
            calculatedAt: new Date('2026-08-03T03:00:00.000Z'),
            snapshotStatus: 'ESTIMATED',
            costStatus: 'PRESENT',
            missingCostReason: null,
          },
        ],
      },
    ]);

    const result = await service.getOrderSummary(orderId, { permissions: ['FINANCE:READ'] });

    expect(result.snapshots[0]).toMatchObject({
      orderPnl: {
        marketplaceFeeAmount: 900,
        refundAmount: 200,
        discountAmount: 300,
        baseCostAmount: 4000,
        additionalFulfillmentCostAmount: 500,
        totalDeductionAmount: 5900,
        profitAmount: 4100,
      },
      calculationHistory: [expect.objectContaining({ snapshotStatus: 'ESTIMATED' })],
    });
  });

  test('summarizeDaily delegates daily aggregation to repository', async () => {
    repository.summarizeDaily.mockResolvedValueOnce([{ date: '2026-07-11', itemCount: 1 }]);

    await expect(service.summarizeDaily({ shopId })).resolves.toEqual([{ date: '2026-07-11', itemCount: 1, missingSnapshotCount: 0 }]);
    expect(repository.summarizeDaily).toHaveBeenCalledWith({ shopId });
  });

  test('lists snapshots with external order IDs and filters by that value', async () => {
    item.externalOrderId = '113-1234567-1234567';
    orderPublic.findItemIds.mockResolvedValueOnce([orderItemId]);
    repository.list.mockResolvedValueOnce({
      items: [
        {
          _id: '660000000000000000140099',
          orderId,
          orderItemId,
          shopId,
          salesChannelCode: 'AMAZON',
          marketplaceCode: 'AMAZON_US',
          snapshotStatus: 'ESTIMATED',
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
    });
    repository.summarizeOrderPnl.mockResolvedValueOnce([
      {
        currency: 'USD',
        revenueAmount: 3980,
        marketplaceFeeAmount: 300,
        refundAmount: 200,
        discountAmount: 100,
        baseCostAmount: 1200,
        totalCostAmount: 1228,
        additionalFulfillmentCostAmount: 28,
        totalDeductionAmount: 1828,
        profitAmount: 2152,
        missingCostCount: 0,
      },
    ]);

    const result = await service.listSnapshots(
      { externalOrderId: '113-1234567-1234567', page: 1, limit: 20 },
      { permissions: ['FINANCE:READ'] },
    );

    expect(orderPublic.findItemIds).toHaveBeenCalledWith({ externalOrderId: '113-1234567-1234567' });
    expect(orderPublic.listItems).not.toHaveBeenCalled();
    expect(repository.list).toHaveBeenCalledWith({ orderItemIds: [orderItemId], page: 1, limit: 20 });
    expect(repository.summarizeOrderPnl).toHaveBeenCalledWith({ orderItemIds: [orderItemId], page: 1, limit: 20 });
    expect(result.items[0].externalOrderId).toBe('113-1234567-1234567');
    expect(result.summaryByCurrency).toEqual([expect.objectContaining({ currency: 'USD', profitAmount: 2152 })]);
  });

  test('batch search counts matches only from scoped snapshot rows across all pages', async () => {
    const batchSearch = { field: 'sku', values: ['visible', 'hidden'] };
    orderPublic.resolveBatchSearch.mockResolvedValueOnce([
      { value: 'visible', orderId, orderItemId },
      { value: 'hidden', orderId, orderItemId: '660000000000000000140099' },
    ]);
    repository.list.mockResolvedValueOnce({ items: [], total: 1, page: 2, limit: 20 });
    repository.summarizeOrderPnl.mockResolvedValueOnce([]);
    repository.listMatchingItemIds.mockResolvedValueOnce([orderItemId]);
    const result = await service.listSnapshots({ batchSearch, page: 2 }, {
      permissions: [], scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:READ'] }],
    });
    expect(result.batchMatched).toEqual(['visible']);
    expect(repository.listMatchingItemIds).toHaveBeenCalledWith(expect.objectContaining({
      accessOr: [{ shopId }], orderItemIds: [orderItemId, '660000000000000000140099'],
    }));
  });

  test('applies the same scoped shop IDs to snapshot rows and Order P&L totals', async () => {
    const secondShopId = '660000000000000000140011';
    repository.list.mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 20 });
    repository.summarizeOrderPnl.mockResolvedValueOnce([]);

    await service.listSnapshots(
      { page: 1, limit: 20 },
      {
        permissions: [],
        scopes: [
          { scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:READ'] },
          { scopeType: 'shop', scopeId: secondShopId, permissions: ['FINANCE:WRITE'] },
          { scopeType: 'team', scopeId: '660000000000000000140012', permissions: ['FINANCE:READ'] },
        ],
      },
    );

    const expectedQuery = {
      page: 1,
      limit: 20,
      accessOr: [{ shopId }, { shopId: secondShopId }, { teamId: '660000000000000000140012' }],
    };
    expect(repository.list).toHaveBeenCalledWith(expectedQuery);
    expect(repository.summarizeOrderPnl).toHaveBeenCalledWith(expectedQuery);
  });

  test('summarizeAdsBySeller delegates seller ads aggregation to repository', async () => {
    repository.summarizeAdsBySeller.mockResolvedValueOnce([{ sellerEmployeeCode: 'J2508' }]);

    await expect(service.summarizeAdsBySeller({ shopId })).resolves.toEqual([{ sellerEmployeeCode: 'J2508' }]);
    expect(repository.summarizeAdsBySeller).toHaveBeenCalledWith({ shopId });
  });

  test('summarizeAdsSellerDaily delegates daily seller ads aggregation to repository', async () => {
    repository.summarizeAdsSellerDaily.mockResolvedValueOnce([{ date: '2026-09-05', sellerEmployeeCode: 'J2508' }]);

    await expect(service.summarizeAdsSellerDaily({ shopId })).resolves.toEqual([
      { date: '2026-09-05', sellerEmployeeCode: 'J2508' },
    ]);
    expect(repository.summarizeAdsSellerDaily).toHaveBeenCalledWith({ shopId });
  });

  test('listOrderProfitability delegates paginated order P&L to the repository', async () => {
    repository.listOrderProfitability.mockResolvedValueOnce({
      summaryByCurrency: [],
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
    });

    await expect(service.listOrderProfitability({ shopId })).resolves.toEqual({
      summaryByCurrency: [],
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
    });
    expect(repository.listOrderProfitability).toHaveBeenCalledWith({ shopId });
  });

  test('preserves repository grouping, full-filter totals and statuses after pagination', async () => {
    repository.listOrderProfitability.mockResolvedValueOnce({
      items: [
        { orderItemIds: ['item-a'], orderId: 'order-a', shopId, externalOrderId: null, currency: 'USD', itemCount: 1, revenueAmount: 1000, netRevenueAmount: 900, totalCostAmount: 500, profitAmount: 400, missingCostCount: 0 },
        { orderItemIds: ['item-b'], orderId: 'order-b', shopId, externalOrderId: null, currency: 'USD', itemCount: 1, revenueAmount: 2000, netRevenueAmount: 1800, totalCostAmount: 700, profitAmount: 1100, missingCostCount: 0 },
      ],
      pagination: { total: 40, page: 1, limit: 2 },
      summaryByCurrency: [{ currency: 'USD', refundAmount: 5185 }],
    });
    orderPublic.findItemsByIds.mockResolvedValueOnce([
      { _id: 'item-a', externalOrderId: '111-4184816-4909046' },
      { _id: 'item-b', externalOrderId: '111-4184816-4909046' },
    ]);

    const result = await service.listOrderProfitability({ shopId });

    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({ externalOrderId: '111-4184816-4909046', itemCount: 1, revenueAmount: 1000 });
    expect(result.pagination.total).toBe(40);
    expect(result.summaryByCurrency).toEqual([{ currency: 'USD', refundAmount: 5185, missingSnapshotCount: 0 }]);
  });

  test('applies the active account operating cost on the report day', async () => {
    repository.summarizeSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-09-05',
        sellerAccountId: '660000000000000000149999',
        sellerEmployeeCode: 'J2999',
        currency: 'USD',
        revenueAmount: 12000,
        grossProfitAmount: 6000,
      },
    ]);

    authPublic.listOperatingCostAccounts.mockResolvedValueOnce([
      {
        _id: '660000000000000000149999',
        operatingCostAmount: 1800,
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        deactivatedAt: null,
      },
    ]);

    await expect(
      service.summarizeSellerDaily({ shopId, dateFrom: '2026-09-05', dateTo: '2026-09-05' }),
    ).resolves.toEqual([
      expect.objectContaining({ operatingCostAmount: 1800, operatingCostDays: 1, netProfitAmount: 4200 }),
    ]);
  });

  test('allocates daily operating cost to the known-cost profit subtotal by revenue', async () => {
    repository.summarizeSellerDaily.mockResolvedValueOnce([
      {
        date: '2026-09-05',
        sellerAccountId: '660000000000000000149999',
        sellerEmployeeCode: 'J2999',
        currency: 'USD',
        revenueAmount: 12000,
        grossProfitAmount: null,
        partialRevenueAmount: 6000,
        partialGrossProfitAmount: 4000,
      },
    ]);
    authPublic.listOperatingCostAccounts.mockResolvedValueOnce([
      {
        _id: '660000000000000000149999',
        operatingCostAmount: 1800,
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        deactivatedAt: null,
      },
    ]);

    await expect(
      service.summarizeSellerDaily({ shopId, dateFrom: '2026-09-05', dateTo: '2026-09-05' }),
    ).resolves.toEqual([
      expect.objectContaining({ partialNetProfitAmount: 3100 }),
    ]);
  });

  test('stops applying account operating cost after deactivation', async () => {
    repository.summarizeBySeller.mockResolvedValueOnce([
      {
        sellerEmployeeCode: 'J2999',
        sellerAccountId: '660000000000000000149999',
        sellerName: 'External Seller',
        currency: 'USD',
        itemCount: 2,
        revenueAmount: 12000,
        baseCostAmount: 5000,
        grossProfitAmount: 6000,
        missingCostCount: 0,
      },
    ]);
    authPublic.listOperatingCostAccounts.mockResolvedValueOnce([
      {
        _id: '660000000000000000149999',
        operatingCostAmount: 1800,
        createdAt: new Date('2026-07-01T00:00:00.000Z'),
        deactivatedAt: new Date('2026-07-01T12:00:00.000Z'),
      },
    ]);
    const result = await service.summarizeBySeller({
      shopId,
      dateFrom: '2026-07-01T07:00:00.000Z',
      dateTo: '2026-07-03T06:59:59.999Z',
    });

    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sellerEmployeeCode: 'J2999', operatingCostAmount: 1800, netProfitAmount: 4200 }),
      ]),
    );
    expect(result).toHaveLength(1);
  });

  test('does not retain a hard-coded operating cost in team summaries', async () => {
    repository.summarizeByTeam.mockResolvedValueOnce([
      {
        teamId: '660000000000000000140009',
        teamCode: 'SALES',
        teamName: 'Sales Team',
        currency: 'USD',
        itemCount: 2,
        revenueAmount: 12000,
        baseCostAmount: 5000,
        grossProfitAmount: 6000,
        missingCostCount: 0,
      },
    ]);
    organizationPublic.listTeamMembers.mockResolvedValueOnce({
      team: { id: '660000000000000000140009', code: 'SALES', name: 'Sales Team' },
      leaders: [],
      members: [{ accountId: '660000000000000000140008' }, { accountId: '660000000000000000140011' }],
    });

    const result = await service.summarizeByTeam({
      shopId,
      dateFrom: '2026-07-01T00:00:00.000Z',
      dateTo: '2026-07-02T00:00:00.000Z',
    });

    expect(result).toEqual([
      expect.objectContaining({ teamCode: 'SALES', operatingCostAmount: 0, netProfitAmount: 6000 }),
    ]);
  });

  test('uses the snapshot date bounds when the report range is omitted', async () => {
    repository.summarizeBySeller.mockResolvedValueOnce([]);
    repository.findDateBounds.mockResolvedValueOnce({
      dateFrom: new Date('2026-07-01T00:00:00.000Z'),
      dateTo: new Date('2026-07-03T00:00:00.000Z'),
    });
    const result = await service.summarizeBySeller({ shopId });

    expect(repository.findDateBounds).toHaveBeenCalledWith({ shopId });
    expect(result).toEqual([]);
  });
});
const mongoose = require('mongoose');


test('import adapters feed canonical revenue without double discounts or tax/gift-wrap inclusion', () => {
  const { mapAmazonOrderReportRowsToExternalOrderDtos: amazon } = require('../../../src/modules/integration/externalOrderImport/sources/manualExcel/amazonOrderReport.mapper');
  const { mapEtsySoldOrderItemRowsToExternalOrderDtos: etsy } = require('../../../src/modules/integration/externalOrderImport/sources/manualExcel/etsySoldOrderItems.mapper');
  const { calculateSnapshotFinancials } = require('../../../src/modules/finance/services/financeCalculation.service');
  const [amazonOrder] = amazon([{ 'order-id': 'order', 'order-item-id': 'item', currency: 'USD', 'item-price': '100', 'shipping-price': '5', 'item-tax': '7', 'gift-wrap-price': '3', 'item-promotion-discount': '10' }]);
  const [etsyOrder] = etsy([{ 'Order ID': 'order', 'Transaction ID': 'item', Currency: 'USD', 'Item Total': '90', Price: '100', 'LNG Order Discount': '10', 'Order Sales Tax': '7' }]);
  const amazonRevenue = service.calculateRevenue(amazonOrder.items[0], { feeAmount: 0 });
  expect(amazonRevenue).toMatchObject({ customerPaidAmount: 10500, taxAmount: 700, giftWrapAmount: 300, discountAmount: 1000 });
  expect(calculateSnapshotFinancials(amazonRevenue).recognizedNetRevenueAmount).toBe(9500);
  expect(calculateSnapshotFinancials(service.calculateRevenue(etsyOrder.items[0], { feeAmount: 0 })).recognizedNetRevenueAmount).toBe(9000);
});
