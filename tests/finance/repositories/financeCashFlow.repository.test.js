jest.mock('../../../src/modules/finance/models/marketplaceFeeLine.model', () => ({
  collection: { name: 'marketplacefeelines' },
  aggregate: jest.fn(),
}));
jest.mock('../../../src/modules/finance/models/marketplaceSettlement.model', () => ({
  aggregate: jest.fn(),
}));
jest.mock('../../../src/modules/finance/models/marketplaceSettlementLedgerLine.model', () => ({
  collection: { name: 'marketplacesettlementledgerlines' },
  aggregate: jest.fn(),
}));
jest.mock('../../../src/modules/finance/models/financeImportBatch.model', () => ({ aggregate: jest.fn() }));

const MarketplaceSettlementLedgerLine = require('../../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const MarketplaceSettlement = require('../../../src/modules/finance/models/marketplaceSettlement.model');
const FinanceImportBatch = require('../../../src/modules/finance/models/financeImportBatch.model');
const repository = require('../../../src/modules/finance/repositories/financeCashFlow.repository');

describe('financeCashFlow.repository', () => {
  beforeEach(() => jest.clearAllMocks());

  test('uses the scoped shop ids in the movement aggregate', async () => {
    MarketplaceSettlementLedgerLine.aggregate.mockResolvedValue([{ items: [], total: [] }]);
    MarketplaceSettlement.aggregate.mockResolvedValue([]);
    FinanceImportBatch.aggregate.mockResolvedValue([]);

    await repository.getCashFlow({
      shopIds: ['660000000000000000140003'],
      status: 'UNLINKED',
      page: 1,
      limit: 20,
    });

    expect(MarketplaceSettlementLedgerLine.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({
        $match: expect.objectContaining({ shopId: { $in: expect.any(Array) } }),
      }),
      expect.objectContaining({ $match: { reconciliationStatus: 'UNLINKED' } }),
    ]));
  });

  test('does not classify an Order-only row as item-linked', () => {
    expect(repository.reconciliationStatus({ orderId: 'order-1', orderItemId: null })).toBe('NEEDS_REVIEW');
  });

  test('intersects a requested shop with the authorized shop scope', () => {
    const filter = repository.scopeFilter({
      shopId: '660000000000000000140003',
      shopIds: ['660000000000000000140003', '660000000000000000140004'],
    });
    expect(String(filter.shopId)).toBe('660000000000000000140003');
    expect(filter.shopId.$in).toBeUndefined();
  });

  test('returns no rows when the requested shop is outside the authorized scope', () => {
    const filter = repository.scopeFilter({
      shopId: '660000000000000000140003',
      shopIds: ['660000000000000000140004'],
    });

    expect(filter.shopId.$in).toEqual([]);
  });

  test('filters items by sourceKind and transactionStatus without wiping summary or daily rollups', async () => {
    MarketplaceSettlementLedgerLine.aggregate.mockResolvedValue([{
      items: [],
      total: [{ count: 1 }],
      summaryByCurrency: [{
        _id: 'USD',
        transactionNetAmount: 2348897,
        deferredOrderAmount: 2122924,
        deferredRefundAmount: -18964,
        deferredNetAmount: 2103960,
        deferredCount: 450,
        releasedOrderAmount: 554748,
        releasedRefundAmount: -33818,
        releasedAdsAmount: -275993,
        releasedNetAmount: 244937,
        releasedCount: 163,
        settlementOrderNetAmount: 825860,
        settlementRefundAmount: -57364,
        settlementChargebackAmount: -2063,
        settlementAdsAmount: -703010,
        unlinkedCount: 13,
      }],
      dailyTransactions: [{
        _id: { currency: 'USD', date: '2026-12-17' },
        deferredNetAmount: 375185,
        releasedNetAmount: 113882,
        deferredCount: 81,
        releasedCount: 29,
      }],
      dailySettlementActivity: [{
        _id: { currency: 'USD', date: '2026-12-12' },
        orderNetAmount: 170157,
        refundAmount: -11711,
        chargebackAmount: 0,
        adsAmount: -50375,
        netAmount: 108071,
        lineCount: 100,
      }],
    }]);
    MarketplaceSettlement.aggregate.mockResolvedValue([{
      summaryByCurrency: [{ _id: 'USD', settlementPayoutAmount: 63423, settlementCount: 1, payoutVarianceCount: 0 }],
      payoutByDepositDate: [{
        _id: { currency: 'USD', date: '2026-12-19' },
        settlementCount: 1,
        payoutAmount: 63423,
        reconciledAmount: 0,
        openAmount: 63423,
        varianceCount: 0,
      }],
    }]);
    FinanceImportBatch.aggregate.mockResolvedValue([]);

    const result = await repository.getCashFlow({
      sourceKind: 'TRANSACTION',
      transactionStatus: 'DEFERRED',
      page: 1,
      limit: 20,
    });

    const pipeline = MarketplaceSettlementLedgerLine.aggregate.mock.calls[0][0];
    const facetStage = pipeline.find((stage) => stage.$facet);
    expect(facetStage.$facet.items[0]).toEqual({
      $match: { sourceKind: 'TRANSACTION', txStatusUpper: 'DEFERRED' },
    });
    expect(facetStage.$facet.total[0]).toEqual({
      $match: { sourceKind: 'TRANSACTION', txStatusUpper: 'DEFERRED' },
    });
    expect(result.summaryByCurrency[0]).toMatchObject({
      currency: 'USD',
      deferredNetAmount: 2103960,
      releasedNetAmount: 244937,
      settlementPayoutAmount: 63423,
      settlementAdsAmount: -703010,
    });
    expect(result.dailyTransactions).toEqual([expect.objectContaining({
      currency: 'USD',
      date: '2026-12-17',
      deferredNetAmount: 375185,
      releasedNetAmount: 113882,
    })]);
    expect(result.dailySettlementActivity).toEqual([expect.objectContaining({
      currency: 'USD',
      date: '2026-12-12',
      adsAmount: -50375,
    })]);
    expect(result.payoutByDepositDate).toEqual([expect.objectContaining({
      currency: 'USD',
      date: '2026-12-19',
      payoutAmount: 63423,
    })]);
  });

  test('groups movements by order when groupBy=ORDER and filters by externalOrderId', async () => {
    MarketplaceSettlementLedgerLine.aggregate.mockResolvedValue([{
      items: [{
        _id: 'order:SETTLEMENT_ACTIVITY:USD:114-3058749-5629016',
        occurredAt: new Date('2026-12-12T08:38:34.000Z'),
        sourceKind: 'SETTLEMENT_ACTIVITY',
        externalOrderId: '114-3058749-5629016',
        currency: 'USD',
        amount: 2892,
        lineCount: 9,
        reconciliationStatus: 'LINKED',
        children: [
          { _id: 'line-1', sourceKind: 'SETTLEMENT_ACTIVITY', amount: 2630, currency: 'USD', orderItemId: 'oi-1' },
          { _id: 'line-2', sourceKind: 'SETTLEMENT_ACTIVITY', amount: 262, currency: 'USD', orderItemId: 'oi-1' },
        ],
      }],
      total: [{ count: 1 }],
      summaryByCurrency: [],
      dailyTransactions: [],
      dailySettlementActivity: [],
    }]);
    MarketplaceSettlement.aggregate.mockResolvedValue([]);
    FinanceImportBatch.aggregate.mockResolvedValue([]);

    const result = await repository.getCashFlow({
      groupBy: 'ORDER',
      externalOrderId: '114-3058749',
      page: 1,
      limit: 20,
    });

    const pipeline = MarketplaceSettlementLedgerLine.aggregate.mock.calls[0][0];
    const facetStage = pipeline.find((stage) => stage.$facet);
    expect(facetStage.$facet.items[0]).toEqual({
      $match: { externalOrderId: { $regex: '114-3058749', $options: 'i' } },
    });
    expect(facetStage.$facet.items.some((s) => s.$group)).toBe(true);
    expect(result.items[0]).toMatchObject({
      externalOrderId: '114-3058749-5629016',
      amount: 2892,
      lineCount: 9,
      reconciliationStatus: 'LINKED',
    });
    expect(result.items[0].children).toHaveLength(2);
  });
})
