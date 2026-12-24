jest.mock('../../../src/modules/finance/models/adsSpendDaily.model', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../../../src/modules/finance/models/financeImportBatch.model', () => ({ findOne: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../../../src/modules/finance/models/marketplaceFeeLine.model', () => ({ find: jest.fn(), findOneAndUpdate: jest.fn(), aggregate: jest.fn(), updateMany: jest.fn() }));
jest.mock('../../../src/modules/finance/models/marketplaceSettlement.model', () => ({ find: jest.fn(), findOneAndUpdate: jest.fn(), countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../../src/modules/finance/models/marketplaceSettlementLedgerLine.model', () => ({ find: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(), countDocuments: jest.fn(), aggregate: jest.fn(), updateMany: jest.fn() }));
jest.mock('../../../src/modules/finance/models/refundRecord.model', () => ({ find: jest.fn(), findOneAndUpdate: jest.fn(), aggregate: jest.fn(), updateMany: jest.fn() }));

const FinanceImportBatch = require('../../../src/modules/finance/models/financeImportBatch.model');
const AdsSpendDaily = require('../../../src/modules/finance/models/adsSpendDaily.model');
const MarketplaceFeeLine = require('../../../src/modules/finance/models/marketplaceFeeLine.model');
const MarketplaceSettlement = require('../../../src/modules/finance/models/marketplaceSettlement.model');
const MarketplaceSettlementLedgerLine = require('../../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const RefundRecord = require('../../../src/modules/finance/models/refundRecord.model');
const repository = require('../../../src/modules/finance/repositories/financeImport.repository');

function query() {
  return { lean: jest.fn().mockResolvedValue({}) };
}

describe('financeImport.repository', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('excludes superseded refunds from item totals', async () => {
    RefundRecord.aggregate.mockResolvedValueOnce([]);
    await repository.sumRefundsByOrderItem('660000000000000000140002');
    const pipeline = RefundRecord.aggregate.mock.calls.at(-1)[0];
    expect(pipeline[0].$match.refundType).toEqual({ $ne: 'SUPERSEDED' });
  });

  test('replay keeps the original normalized source row unchanged', async () => {
    MarketplaceSettlementLedgerLine.findOneAndUpdate.mockReturnValue(query());

    await repository.upsertLedgerLine({
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sourceRef: 'transactions.csv',
      importBatchId: '660000000000000000140011',
      rawReference: { importKey: 'transaction:2' },
      amount: 4803,
    });

    expect(MarketplaceSettlementLedgerLine.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceRef: 'transactions.csv',
        'rawReference.importKey': 'transaction:2',
      }),
      expect.objectContaining({
        $setOnInsert: expect.objectContaining({
          importBatchId: '660000000000000000140011',
          amount: 4803,
          sourceRef: 'transactions.csv',
        }),
      }),
      expect.any(Object),
    );
    expect(MarketplaceSettlementLedgerLine.findOneAndUpdate.mock.calls[0][1]).not.toHaveProperty('$set');
    expect(MarketplaceSettlementLedgerLine.findOneAndUpdate.mock.calls[0][2]).toMatchObject({
      timestamps: false,
    });
  });

  test('ads imports replace corrected spend for the same campaign day', async () => {
    AdsSpendDaily.findOneAndUpdate.mockReturnValue(query());
    const payload = {
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      reportDate: new Date('2026-11-09T00:00:00.000Z'),
      campaignName: 'Campaign 1',
      spendAmount: 1250,
    };

    await repository.upsertAdsSpend(payload);

    expect(AdsSpendDaily.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ campaignName: 'Campaign 1' }),
      { $set: payload },
      expect.objectContaining({ upsert: true }),
    );
  });

  test('transaction rows use their dedup key and accept the later import payload', async () => {
    MarketplaceSettlementLedgerLine.findOneAndUpdate.mockReturnValue(query());
    MarketplaceFeeLine.findOneAndUpdate.mockReturnValue(query());
    RefundRecord.findOneAndUpdate.mockReturnValue(query());
    const base = {
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sourceRef: 'transactions-2026-09-13-2026-09-14.csv',
      importBatchId: '660000000000000000140012',
    };

    await repository.upsertLedgerLine({
      ...base,
      ledgerCategory: 'TRANSACTION',
      rawReference: { importKey: 'transaction:2', dedupKey: 'txn-1' },
      amount: 5003,
    });
    await repository.upsertFeeLine({
      ...base,
      feeType: 'SELLING_FEES',
      rawReference: { importKey: 'transaction:2:SELLING_FEES', dedupKey: 'txn-1:SELLING_FEES' },
      totalFeeAmount: 400,
    });
    await repository.upsertRefundRecord({
      ...base,
      externalRefundId: 'txn-1:REFUND',
      rawReference: { importKey: 'transaction:3', dedupKey: 'txn-2' },
      totalRefundAmount: 1000,
    });

    expect(MarketplaceSettlementLedgerLine.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ 'rawReference.dedupKey': 'txn-1' }),
      expect.objectContaining({ $set: expect.objectContaining({ amount: 5003, sourceRef: base.sourceRef }) }),
      expect.any(Object),
    );
    expect(MarketplaceFeeLine.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ feeType: 'SELLING_FEES', 'rawReference.dedupKey': 'txn-1:SELLING_FEES' }),
      expect.objectContaining({ $set: expect.objectContaining({ totalFeeAmount: 400 }) }),
      expect.any(Object),
    );
    expect(RefundRecord.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ externalRefundId: 'txn-1:REFUND' }),
      expect.objectContaining({ $set: expect.objectContaining({ totalRefundAmount: 1000 }) }),
      expect.any(Object),
    );
  });

  test('settlement headers and activities accept the later import payload by stable identity', async () => {
    MarketplaceSettlement.findOneAndUpdate.mockReturnValue(query());
    MarketplaceSettlementLedgerLine.findOneAndUpdate.mockReturnValue(query());
    const base = {
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sourceRef: 'settlements-263-corrected.txt',
      importBatchId: '660000000000000000140012',
    };

    await repository.upsertSettlement({ ...base, settlementId: '263', totalAmount: 5380 });
    await repository.upsertLedgerLine({
      ...base,
      ledgerCategory: 'SETTLEMENT_ACTIVITY',
      rawReference: { importKey: 'settlement:2', dedupKey: 'settlement-activity-1' },
      amount: 5380,
    });

    expect(MarketplaceSettlement.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ settlementId: '263' }),
      expect.objectContaining({ $set: expect.objectContaining({ totalAmount: 5380 }) }),
      expect.any(Object),
    );
    expect(MarketplaceSettlementLedgerLine.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ ledgerCategory: 'SETTLEMENT_ACTIVITY', 'rawReference.dedupKey': 'settlement-activity-1' }),
      expect.objectContaining({ $set: expect.objectContaining({ amount: 5380, sourceRef: base.sourceRef }) }),
      expect.any(Object),
    );
  });

  test('complete import batch only transitions a processing batch once', async () => {
    FinanceImportBatch.findOneAndUpdate.mockReturnValue(query());

    await repository.completeImportBatch('660000000000000000140011', {
      status: 'COMPLETED',
      processedRows: 1,
      validRows: 1,
      skippedRows: 0,
      unlinkedRows: 0,
      upserted: { ledgerLines: 1 },
      errors: [],
    });

    expect(FinanceImportBatch.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: '660000000000000000140011', status: 'PROCESSING' },
      expect.any(Object),
      expect.any(Object),
    );
  });

  test('finds the latest import batch for the same source content', async () => {
    const lean = jest.fn().mockResolvedValue({});
    FinanceImportBatch.findOne.mockReturnValue({ sort: jest.fn().mockReturnValue({ lean }) });

    await repository.findImportBatchByContentHash({
      shopId: '660000000000000000140003',
      sourceType: 'ADS',
      contentHash: 'a'.repeat(64),
    });

    expect(FinanceImportBatch.findOne).toHaveBeenCalledWith(expect.objectContaining({
      sourceType: 'ADS',
      contentHash: 'a'.repeat(64),
    }));
  });

  test('returns only normalized provenance for an order item', async () => {
    const queryWith = (rows) => ({ select: () => ({ sort: () => ({ lean: jest.fn().mockResolvedValue(rows) }) }) });
    MarketplaceSettlementLedgerLine.find.mockReturnValue(queryWith([{ sourceRef: 'settlement.txt', importBatchId: 'batch-ledger', amount: -100 }]));
    MarketplaceFeeLine.find.mockReturnValue(queryWith([{ sourceRef: 'transactions.csv', importBatchId: 'batch-fee', feeType: 'SELLING_FEE', totalFeeAmount: -50 }]));
    RefundRecord.find.mockReturnValue(queryWith([{ sourceRef: 'transactions.csv', importBatchId: 'batch-refund', externalRefundId: 'refund-1', totalRefundAmount: 1000 }]));

    const result = await repository.listSourceReferencesByOrderItem('660000000000000000140003');

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: 'FEE', sourceRef: 'transactions.csv', importBatchId: 'batch-fee', amount: -50 }),
      expect.objectContaining({ sourceKind: 'REFUND', externalReference: 'refund-1', amount: 1000 }),
    ]));
    expect(JSON.stringify(result)).not.toContain('rawReference');
  });

  test('does not attach all order-level refund rows to one item without item identity', async () => {
    const result = await repository.linkUnlinkedFinanceRowsForOrderItem({
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      externalOrderId: '114-1',
      orderId: '660000000000000000140001',
      orderItemId: '660000000000000000140002',
    });

    expect(result).toEqual({ linkedCount: 0 });
    expect(RefundRecord.updateMany).not.toHaveBeenCalled();
  });

  test('sums explicit allocations instead of the whole refund record', async () => {
    RefundRecord.aggregate.mockResolvedValue([{ total: 600 }]);

    await expect(repository.sumRefundsByOrderItem('660000000000000000140002')).resolves.toBe(600);
    expect(RefundRecord.aggregate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ $match: expect.objectContaining({ $or: expect.any(Array) }) }),
      expect.objectContaining({ $project: expect.objectContaining({ allocatedAmount: expect.any(Object) }) }),
    ]));
  });

  test('returns each transaction with its imported fee breakdown', async () => {
    MarketplaceSettlementLedgerLine.find.mockReturnValue({
      sort: () => ({ skip: () => ({ limit: () => ({ lean: jest.fn().mockResolvedValue([
        {
          _id: 'transaction-1', amount: 4803, shopId: '660000000000000000140003', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', rawReference: { dedupKey: 'txn-1' },
        },
      ]) }) }) }),
    });
    MarketplaceSettlementLedgerLine.countDocuments.mockResolvedValue(1);
    MarketplaceFeeLine.find.mockReturnValue({
      select: () => ({ lean: jest.fn().mockResolvedValue([
        { feeType: 'SELLING_FEES', totalFeeAmount: 325, shopId: '660000000000000000140003', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', rawReference: { dedupKey: 'txn-1:SELLING_FEES' } },
        { feeType: 'OTHER_TRANSACTION_FEES', totalFeeAmount: 100, shopId: '660000000000000000140003', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', rawReference: { dedupKey: 'txn-1:OTHER_TRANSACTION_FEES' } },
        { feeType: 'SELLING_FEES', totalFeeAmount: 999, shopId: '660000000000000000140004', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', rawReference: { dedupKey: 'txn-1:SELLING_FEES' } },
      ]) }),
    });

    const result = await repository.listImportedData('transactions', { page: 1, limit: 10 });

    expect(result.items[0]).toMatchObject({
      feeSummary: {
        totalAmount: 425,
        items: [
          { type: 'SELLING_FEES', amount: 325 },
          { type: 'OTHER_TRANSACTION_FEES', amount: 100 },
        ],
      },
    });
    expect(MarketplaceFeeLine.find).toHaveBeenCalledWith({
      $or: [{
        shopId: '660000000000000000140003',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        'rawReference.dedupKey': { $in: ['txn-1:SELLING_FEES', 'txn-1:FBA_FEES', 'txn-1:OTHER_TRANSACTION_FEES'] },
      }],
    });
  });

  test('filters settlement rows by settlement id', async () => {
    MarketplaceSettlement.find.mockReturnValue({
      sort: () => ({ skip: () => ({ limit: () => ({ lean: jest.fn().mockResolvedValue([]) }) }) }),
    });
    MarketplaceSettlement.countDocuments.mockResolvedValue(0);

    await repository.listImportedData('settlements', { settlementId: '55493020701', page: 1, limit: 10 });

    expect(MarketplaceSettlement.find).toHaveBeenCalledWith(expect.objectContaining({
      settlementId: '55493020701',
    }));
  });

  test('summarizes a zero net settlement with its imported total payout', async () => {
    MarketplaceSettlement.find.mockReturnValue({
      sort: () => ({ skip: () => ({ limit: () => ({ lean: jest.fn().mockResolvedValue([]) }) }) }),
    });
    MarketplaceSettlement.countDocuments.mockResolvedValue(0);
    MarketplaceSettlement.aggregate
      .mockResolvedValueOnce([{ _id: 'USD', settlementCount: 1, totalAmount: 96215, netSettlementAmount: 96215 }])
      .mockResolvedValueOnce([]);

    const result = await repository.listSettlements({});

    const group = MarketplaceSettlement.aggregate.mock.calls[0][0].find((stage) => stage.$group).$group;
    expect(group.netSettlementAmount.$sum).toEqual({
      $cond: [{ $ne: ['$netSettlementAmount', 0] }, '$netSettlementAmount', '$totalAmount'],
    });
    expect(result.summaryByCurrency).toEqual([{
      currency: 'USD', settlementCount: 1, totalAmount: 96215, netSettlementAmount: 96215, bankConfirmedAmount: 0,
    }]);
  });

  test('looks up existing transaction ledger line by dedup key for downgrade protection', async () => {
    const existing = { transactionStatus: 'Released', postedAt: new Date('2026-12-18T00:00:00Z') };
    MarketplaceSettlementLedgerLine.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(existing) }),
    });

    const result = await repository.findTransactionLedgerLineByDedupKey({
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'US',
      dedupKey: 'dedup-1',
    });

    expect(MarketplaceSettlementLedgerLine.findOne).toHaveBeenCalledWith(expect.objectContaining({
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'US',
      ledgerCategory: 'TRANSACTION',
      'rawReference.dedupKey': 'dedup-1',
    }));
    expect(result).toEqual(existing);
  });

  test('reports changed=false when upsertFeeLine matches existing amount and allocations', async () => {
    const existingFee = {
      feeAmount: 400,
      totalFeeAmount: 400,
      orderId: '660000000000000000140001',
      orderItemId: null,
      allocationMethod: 'ITEM_VALUE',
      allocations: [{ orderItemId: '660000000000000000140002', amount: 400 }],
    };
    MarketplaceFeeLine.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(existingFee) });

    const unchanged = await repository.upsertFeeLine({
      shopId: '660000000000000000140003',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'US',
      sourceRef: 'transactions.csv',
      orderId: '660000000000000000140001',
      orderItemId: null,
      allocationMethod: 'ITEM_VALUE',
      allocations: [{ orderItemId: '660000000000000000140002', amount: 400 }],
      feeType: 'SELLING_FEES',
      feeAmount: 400,
      totalFeeAmount: 400,
      rawReference: { importKey: 'transaction:2:SELLING_FEES', dedupKey: 'txn-1:SELLING_FEES' },
    });

    expect(unchanged.changed).toBe(false);
    expect(MarketplaceFeeLine.findOneAndUpdate.mock.calls[0][2]).toMatchObject({ returnDocument: 'before' });
  });
});
