jest.mock('../../../src/modules/finance/models/financeSnapshot.model', () => ({ aggregate: jest.fn() }));
jest.mock('../../../src/modules/finance/models/adsSpendDaily.model', () => ({ aggregate: jest.fn() }));

const FinanceSnapshot = require('../../../src/modules/finance/models/financeSnapshot.model');
const AdsSpendDaily = require('../../../src/modules/finance/models/adsSpendDaily.model');
const repository = require('../../../src/modules/finance/repositories/financeSnapshot.repository');

describe('financeSnapshot.repository', () => {
  test('seller ranking applies scope once and splits both periods at the selected start', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);
    const rankingCompareFrom = new Date('2026-11-16T08:00:00Z');
    const dateFrom = new Date('2026-12-01T08:00:00Z');
    const dateTo = new Date('2026-12-16T07:59:59.999Z');
    await repository.summarizeSellerRanking({ rankingCompareFrom, dateFrom, dateTo, currency: 'USD', sellerEmployeeCode: 'J2' });
    const [match, group] = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    expect(match.$match).toMatchObject({ orderedAt: { $gte: rankingCompareFrom, $lte: dateTo }, currency: 'USD', sellerEmployeeCode: 'J2' });
    const current = { $gte: ['$orderedAt', dateFrom] };
    expect(group.$group.revenueAmount.$sum.$cond).toEqual([current, '$customerPaidAmount', 0]);
    expect(group.$group.previousRevenueAmount.$sum.$cond).toEqual([current, 0, '$customerPaidAmount']);
    expect(group.$group.itemCount.$sum.$cond).toEqual([current, 1, 0]);
  });

  test('includes a provisional seller-day profit for snapshots missing cost', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);
    await repository.summarizeSellerDaily({});
    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find(stage => stage.$group).$group;
    const projection = pipeline.find(stage => stage.$project).$project;
    expect(group.provisionalProfitBeforeAdsAmount.$sum.$ifNull[0]).toBe('$grossProfitAmount');
    expect(group.provisionalProfitBeforeAdsAmount.$sum.$ifNull[1].$subtract[1]).toEqual({ $ifNull: ['$totalCostAmount', 0] });
    expect(projection.provisionalProfitBeforeAdsAmount).toBe(1);
    expect(group.cancelledRevenueAdjustmentAmount.$sum.$cond[0]).toEqual({ $eq: ['$financialStatus', 'CANCELLED'] });
    expect(projection.cancelledRevenueAdjustmentAmount).toBe(1);
  });
  test('forwards the owning transaction session to snapshot upserts', async () => {
    const lean = jest.fn().mockResolvedValue({});
    FinanceSnapshot.findOneAndUpdate = jest.fn(() => ({ lean }));
    const session = { id: 'finance-session' };

    await repository.upsertByOrderItem('660000000000000000000201', { snapshotStatus: 'ESTIMATED' }, { session });

    expect(FinanceSnapshot.findOneAndUpdate).toHaveBeenCalledWith(
      { orderItemId: '660000000000000000000201' },
      { $set: { snapshotStatus: 'ESTIMATED' } },
      expect.objectContaining({ session }),
    );
  });
  test('keeps an empty scoped shop list as an empty database filter', () => {
    expect(repository.buildFilter({ shopIds: [] })).toEqual({ shopId: { $in: [] } });
  });

  test('intersects a selected shop with authorized shops', () => {
    const selected = '660000000000000000000201';
    const other = '660000000000000000000202';
    expect(repository.buildFilter({ shopId: selected, shopIds: [selected, other] }).shopId.$in.map(String)).toEqual([selected]);
    expect(repository.buildFilter({ shopId: selected, shopIds: [other] }).shopId.$in).toEqual([]);
  });

  test('uses order date rather than calculation time for ORDERED_AT profitability filters', () => {
    const dateFrom = new Date('2026-07-01T00:00:00.000Z');
    const dateTo = new Date('2026-07-31T23:59:59.999Z');

    expect(repository.buildFilter({ dateBasis: 'ORDERED_AT', dateFrom, dateTo })).toEqual({
      orderedAt: { $gte: dateFrom, $lte: dateTo },
    });
  });

  test('returns a cost-complete Order P&L summary for every currency', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([{ items: [], total: [], summaryByCurrency: [] }]);

    const result = await repository.listOrderProfitability({ salesChannelCode: 'AMAZON' });

    expect(result).toEqual({
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
      summaryByCurrency: [],
    });

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const summary = pipeline.find((stage) => stage.$facet).$facet.summaryByCurrency;
    const group = summary.find((stage) => stage.$group).$group;
    const hasCompleteCost = { $eq: ['$missingCostCount', 0] };

    expect(group).toEqual(
      expect.objectContaining({
        _id: '$currency',
        orderCount: { $sum: 1 },
        costedOrderCount: expect.any(Object),
        missingCostOrderCount: expect.any(Object),
        profitableOrderCount: { $sum: { $cond: [{ $and: [hasCompleteCost, { $gt: ['$profitAmount', 0] }] }, 1, 0] } },
        lossOrderCount: { $sum: { $cond: [{ $and: [hasCompleteCost, { $lt: ['$profitAmount', 0] }] }, 1, 0] } },
      }),
    );
  });

  test('groups ORDERED_AT profitability by order date', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeDaily({ dateBasis: 'ORDERED_AT' });

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    expect(pipeline.find((stage) => stage.$group).$group._id.date).toEqual({
      $dateToString: { format: '%Y-%m-%d', date: '$orderedAt', timezone: 'America/Los_Angeles' },
    });
    const group = pipeline.find(stage => stage.$group).$group;
    const project = pipeline.find(stage => stage.$project).$project;
    expect(group.recognizedNetRevenueAmount.$sum.$ifNull[0]).toBe('$recognizedNetRevenueAmount');
    expect(group.shippingCostAmount).toEqual({ $sum: '$shippingCostBreakdown' });
    expect(project.knownCostAmount).toBe('$totalCostAmount');
    expect(project.shippingCostAmount.$cond).toEqual([
      { $eq: ['$shippingCostCount', '$itemCount'] }, '$shippingCostAmount', null,
    ]);
  });

  test('counts distinct orders in each seller-day profitability row', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeSellerDaily({ dateBasis: 'ORDERED_AT' });

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find((stage) => stage.$group).$group;
    const project = pipeline.find((stage) => stage.$project).$project;

    expect(group._id.date).toEqual({
      $dateToString: { format: '%Y-%m-%d', date: '$orderedAt', timezone: 'America/Los_Angeles' },
    });

    expect(group.orderIds).toEqual({ $addToSet: '$orderId' });
    expect(project.orderCount).toEqual({ $size: '$orderIds' });
  });

  test('retains the known-cost subtotal for incomplete seller-day profit', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeSellerDaily();

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find((stage) => stage.$group).$group;
    const project = pipeline.find((stage) => stage.$project).$project;

    const hasCost = { $ne: [{ $ifNull: ['$totalCostAmount', null] }, null] };

    expect(group.costedItemCount).toEqual({ $sum: { $cond: [hasCost, 1, 0] } });
    expect(group.partialRevenueAmount).toEqual({
      $sum: { $cond: [hasCost, { $ifNull: ['$customerPaidAmount', 0] }, 0] },
    });
    expect(group.partialGrossProfitAmount).toEqual({
      $sum: { $cond: [hasCost, { $ifNull: ['$grossProfitAmount', 0] }, 0] },
    });
    expect(project.costedItemCount).toBe(1);
    expect(project.partialRevenueAmount).toBe(1);
    expect(project.partialGrossProfitAmount).toBe(1);
  });

  test('keeps missing selected dates outside the period coverage aggregate', async () => {
    FinanceSnapshot.aggregate
      .mockResolvedValueOnce([
        { currency: 'USD', itemCount: 4, actualCount: 2, estimatedCount: 1, incompleteCostCount: 1 },
      ])
      .mockResolvedValueOnce([{ currency: 'USD', missingDateCount: 3 }]);

    const result = await repository.summarizeQuality({
      dateBasis: 'ORDERED_AT',
      dateFrom: new Date('2026-09-01T00:00:00.000Z'),
      dateTo: new Date('2026-09-07T00:00:00.000Z'),
    });

    expect(result).toEqual([expect.objectContaining({ currency: 'USD', itemCount: 4, missingDateCount: 3 })]);
    expect(FinanceSnapshot.aggregate.mock.calls.at(-1)[0][0].$match).toEqual({ orderedAt: null });
  });

  test('summarizes filtered Order P&L by currency', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeOrderPnl({ salesChannelCode: 'AMAZON', costStatus: 'PRESENT' });

    expect(FinanceSnapshot.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        { $match: { salesChannelCode: 'AMAZON', costStatus: 'PRESENT' } },
        expect.objectContaining({
          $group: expect.objectContaining({
            _id: '$currency',
            revenueAmount: { $sum: '$customerPaidAmount' },
            marketplaceFeeAmount: { $sum: { $ifNull: ['$feeAmount', 0] } },
            refundAmount: { $sum: { $ifNull: ['$refundAmount', 0] } },
            discountAmount: { $sum: { $ifNull: ['$discountAmount', 0] } },
            baseCostAmount: { $sum: { $ifNull: ['$baseCostAmount', 0] } },
            totalCostAmount: { $sum: { $ifNull: ['$totalCostAmount', 0] } },
            orderIds: { $addToSet: '$orderId' },
            missingCostCount: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$totalCostAmount', null] }, null] }, 1, 0] } },
          }),
        }),
        expect.objectContaining({
          $project: expect.objectContaining({
            _id: 0,
            currency: '$_id',
            orderCount: { $size: '$orderIds' },
            knownCostAmount: '$totalCostAmount',
            additionalFulfillmentCostAmount: expect.any(Object),
            totalDeductionAmount: expect.any(Object),
            profitAmount: expect.any(Object),
          }),
        }),
        { $sort: { currency: 1 } },
      ]),
    );
  });

  test('ESTIMATED snapshot with null total cost makes fulfillment totals and profit unavailable', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeOrderPnl();

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find((stage) => stage.$group).$group;
    const project = pipeline.find((stage) => stage.$project).$project;

    expect(JSON.stringify(pipeline)).not.toContain('$snapshotStatus');
    expect(group.missingCostCount).toEqual({
      $sum: { $cond: [{ $eq: [{ $ifNull: ['$totalCostAmount', null] }, null] }, 1, 0] },
    });
    expect(project.totalCostAmount).toEqual({ $cond: [{ $eq: ['$missingCostCount', 0] }, '$totalCostAmount', null] });
    expect(project.additionalFulfillmentCostAmount.$cond[2]).toBeNull();
    expect(project.totalDeductionAmount.$cond[2]).toBeNull();
    expect(project.profitAmount.$cond[2]).toBeNull();
  });

  test('daily profit aggregate keeps gross profit unavailable when any item lacks cost', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeDaily();

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find((stage) => stage.$group).$group;
    const project = pipeline.find((stage) => stage.$project).$project;

    expect(group.orderIds).toEqual({ $addToSet: '$orderId' });
    expect(project.orderCount).toEqual({ $size: '$orderIds' });
    expect(project.grossProfitAmount).toEqual({
      $cond: [{ $and: [{ $eq: ['$missingCostCount', 0] }, { $eq: ['$missingProfitCount', 0] }] }, '$grossProfitAmount', null],
    });
    expect(project.grossMarginBps.$cond[0]).toEqual({
      $and: [{ $eq: ['$missingCostCount', 0] }, { $eq: ['$missingProfitCount', 0] }, { $gt: ['$revenueAmount', 0] }],
    });
  });

  test('keeps the known-cost subtotal when a seller summary is incomplete', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeBySeller();

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const group = pipeline.find((stage) => stage.$group).$group;
    const project = pipeline.find((stage) => stage.$project).$project;

    expect(group.partialGrossProfitAmount).toEqual({ $sum: { $ifNull: ['$grossProfitAmount', 0] } });
    expect(group.costedItemCount).toEqual({
      $sum: { $cond: [{ $ne: [{ $ifNull: ['$totalCostAmount', null] }, null] }, 1, 0] },
    });
    expect(project.partialGrossProfitAmount).toBe(1);
    expect(project.costedItemCount).toBe(1);
  });

  test('matches whole Ads source days and buckets orders by the selected reporting calendar', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([]);
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeDailyProfit({
      dateBasis: 'ORDERED_AT',
      timeZone: 'America/Los_Angeles',
      dateFrom: new Date('2026-11-01T07:00:00.000Z'),
      dateTo: new Date('2026-11-02T07:59:59.999Z'),
    });

    const orders = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    const ads = AdsSpendDaily.aggregate.mock.calls.at(-1)[0];
    expect(orders.find(stage => stage.$group).$group._id.date.$dateToString.timezone).toBe('America/Los_Angeles');
    expect(ads[0].$match.reportDate).toEqual({
      $gte: new Date('2026-11-01T00:00:00.000Z'),
      $lte: new Date('2026-11-01T23:59:59.999Z'),
    });
    expect(ads[1].$group._id.date.$dateToString).toEqual({ format: '%Y-%m-%d', date: '$reportDate' });
  });

  test('summarizes ads daily by date, channel, marketplace, and currency', async () => {
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeAdsDaily({
      shopIds: ['660000000000000000000201'],
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      dateFrom: new Date('2026-07-01T00:00:00.000Z'),
      dateTo: new Date('2026-07-11T00:00:00.000Z'),
    });

    expect(AdsSpendDaily.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $group: expect.objectContaining({
            _id: {
              reportDate: { $dateToString: { format: '%Y-%m-%d', date: '$reportDate' } },
              salesChannelCode: '$salesChannelCode',
              marketplaceCode: '$marketplaceCode',
              currency: '$currency',
            },
            spendAmount: { $sum: '$spendAmount' },
            attributedSalesAmount: { $sum: '$attributedSalesAmount' },
            impressions: { $sum: '$impressions' },
            clicks: { $sum: '$clicks' },
            attributedOrdersCount: { $sum: '$orders7d' },
          }),
        }),
        expect.objectContaining({ $sort: { reportDate: 1, salesChannelCode: 1, marketplaceCode: 1, currency: 1 } }),
      ]),
    );
  });

  test('summarizes ads by seller and currency with an unassigned seller bucket', async () => {
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeAdsBySeller({
      shopId: '660000000000000000000201',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      dateFrom: new Date('2026-07-01T00:00:00.000Z'),
      dateTo: new Date('2026-07-11T00:00:00.000Z'),
    });

    expect(AdsSpendDaily.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $group: expect.objectContaining({
            _id: { sellerEmployeeCode: { $ifNull: ['$sellerEmployeeCode', 'UNASSIGNED'] }, currency: '$currency' },
            spendAmount: { $sum: '$spendAmount' },
            attributedSalesAmount: { $sum: '$attributedSalesAmount' },
            impressions: { $sum: '$impressions' },
            clicks: { $sum: '$clicks' },
            attributedOrdersCount: { $sum: '$orders7d' },
          }),
        }),
        expect.objectContaining({ $sort: { sellerEmployeeCode: 1, currency: 1 } }),
      ]),
    );
  });

  test('limits ads aggregates to permitted seller employee codes', async () => {
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeAdsBySeller({ sellerEmployeeCodes: ['J2501', 'J2502'] });

    expect(AdsSpendDaily.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([{ $match: { sellerEmployeeCode: { $in: ['J2501', 'J2502'] } } }]),
    );
  });

  test('applies team seller scope as an OR branch beside any permitted shop scope', async () => {
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeAdsBySeller({
      adsAccessOr: [{ shopId: '660000000000000000000201' }, { sellerEmployeeCodes: ['J2501'] }],
    });

    const pipeline = AdsSpendDaily.aggregate.mock.calls.at(-1)[0];
    expect(pipeline[0].$match.$or[0].shopId.toString()).toBe('660000000000000000000201');
    expect(pipeline[0].$match.$or[1]).toEqual({ sellerEmployeeCode: { $in: ['J2501'] } });
  });

  test('summarizes seller ads by date, seller, and currency', async () => {
    AdsSpendDaily.aggregate.mockResolvedValueOnce([]);

    await repository.summarizeAdsSellerDaily({ shopId: '660000000000000000000201' });

    expect(AdsSpendDaily.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $group: expect.objectContaining({
            _id: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$reportDate' } },
              sellerEmployeeCode: { $ifNull: ['$sellerEmployeeCode', 'UNASSIGNED'] },
              currency: '$currency',
            },
            spendAmount: { $sum: '$spendAmount' },
            attributedSalesAmount: { $sum: '$attributedSalesAmount' },
            impressions: { $sum: '$impressions' },
            clicks: { $sum: '$clicks' },
            attributedOrdersCount: { $sum: '$orders7d' },
          }),
        }),
        expect.objectContaining({ $sort: { date: 1, sellerEmployeeCode: 1, currency: 1 } }),
      ]),
    );
  });

  test('paginates direct profitability per order instead of per order item', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([{ items: [], total: [{ count: 0 }] }]);

    await repository.listOrderProfitability({
      shopId: '660000000000000000000201',
      salesChannelCode: 'AMAZON',
      page: 2,
      limit: 20,
    });

    const pipeline = FinanceSnapshot.aggregate.mock.calls.at(-1)[0];
    expect(pipeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          $group: expect.objectContaining({
            _id: expect.objectContaining({ orderId: '$orderId', currency: '$currency' }),
            orderItemIds: { $addToSet: '$orderItemId' },
              feeConfidences: { $addToSet: { $ifNull: ['$feeConfidence', 'UNKNOWN'] } },
            totalCostAmount: { $sum: { $ifNull: ['$totalCostAmount', 0] } },
            lngFulfillmentFeeAmount: expect.objectContaining({ $sum: expect.any(Object) }),
            shippingCostAmount: expect.objectContaining({ $sum: expect.any(Object) }),
          }),
        }),
        expect.objectContaining({
          $facet: expect.objectContaining({ items: expect.arrayContaining([{ $skip: 20 }, { $limit: 20 }]) }),
        }),
      ]),
    );
  });

  test('filters both paginated rows and summary by the same cost coverage', async () => {
    FinanceSnapshot.aggregate.mockResolvedValueOnce([{ items: [], total: [], summaryByCurrency: [] }]);

    await repository.listOrderProfitability({ costCoverage: 'COMPLETE' });

    const facet = FinanceSnapshot.aggregate.mock.calls.at(-1)[0].find((stage) => stage.$facet).$facet;
    expect(facet.items).toEqual(expect.arrayContaining([{ $match: { missingCostCount: 0 } }]));
    expect(facet.total).toEqual(expect.arrayContaining([{ $match: { missingCostCount: 0 } }]));
    expect(facet.summaryByCurrency).toEqual(expect.arrayContaining([{ $match: { missingCostCount: 0 } }]));
  });
});
