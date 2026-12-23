const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');

jest.mock('../../../src/modules/finance/repositories/financeRefundConflict.repository', () => ({
  list: async () => [], remember: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  findOrderByFinanceIdentity: jest.fn(),
  findItemByFinanceIdentity: jest.fn(),
  findItemById: jest.fn(),
  findByExternalIdentity: jest.fn(),
  listItemsByOrder: jest.fn(),
  transitionItemStatus: jest.fn(),
  ensureOpenOrderCase: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  ...jest.requireActual('../../../src/modules/auth/services/actionAccess.service'),
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/public', () => ({
  normalizeAmazonAdsSellerRows: async (rows) => rows,
}));

jest.mock('../../../src/modules/finance/repositories/financeImport.repository', () => ({
  completeImportBatch: jest.fn(),
  updateImportProgress: jest.fn(),
  createImportBatch: jest.fn(),
  initializeImportBatchRecalculation: jest.fn(),
  findCompletedImportBatchBySourceRef: jest.fn(),
  findCompletedSettlementImport: jest.fn(),
  findImportBatchByContentHash: jest.fn(),
  findImportBatchById: jest.fn(),
  listImportBatches: jest.fn(),
  listImportedData: jest.fn(),
  linkLedgerRowToOrder: jest.fn(),
  listUnlinkedLedgerRows: jest.fn(),
  linkLedgerRowToOrderItem: jest.fn(),
  upsertAdsSpend: jest.fn(),
  upsertFeeLine: jest.fn(),
  findTransactionLedgerLineByDedupKey: jest.fn(),
  upsertLedgerLine: jest.fn(),
  upsertRefundRecord: jest.fn(),
  findRefundByExternalId: jest.fn(),
  setRefundAllocations: jest.fn(),
  setRefundAllocationsIfUnallocated: jest.fn(),
  listUnallocatedOrderRefunds: jest.fn(),
  upsertSettlement: jest.fn(),
  listRefundReviewRecords: jest.fn(),
  listUnassignedSellerAdsRows: jest.fn(),
}));

jest.mock('../../../src/modules/finance/services/financeSnapshotQueue.service', () => ({
  enqueueSnapshotRecalculation: jest.fn(),
}));

jest.mock('../../../src/modules/media/public', () => ({
  discardUnattachedAsset: jest.fn(),
  getAsset: jest.fn(),
  storeAsset: jest.fn(),
  withAssetLocalReadFile: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn(),
}));

jest.mock('../../../src/modules/finance/services/adsShopMapping.service', () => ({
  normalizeExternalId: jest.fn((value) => value),
  resolveShopForAdsRow: jest.fn(),
}));

jest.mock('../../../src/modules/finance/repositories/adsUnassignedRow.repository', () => ({
  list: jest.fn(),
  markResolved: jest.fn(),
  upsertPending: jest.fn(),
}));

jest.mock('../../../src/shared/utils/logger', () => ({
  warn: jest.fn(),
}));

const authPublic = require('../../../src/modules/auth/public');
const orderPublic = require('../../../src/modules/order/public');
const repository = require('../../../src/modules/finance/repositories/financeImport.repository');
const mediaPublic = require('../../../src/modules/media/public');
const auditPublic = require('../../../src/modules/audit/public');
const logger = require('../../../src/shared/utils/logger');
const adsShopMappingService = require('../../../src/modules/finance/services/adsShopMapping.service');
const adsUnassignedRowRepository = require('../../../src/modules/finance/repositories/adsUnassignedRow.repository');
const { enqueueSnapshotRecalculation } = require('../../../src/modules/finance/services/financeSnapshotQueue.service');
const service = require('../../../src/modules/finance/services/financeImport.service');

describe('financeImport.service', () => {
  test('reports settlement row progress before the batch completes', async () => {
    const updates = [];
    await service.importSettlements([
      'settlement-id\tsettlement-start-date\tsettlement-end-date\ttotal-amount\tcurrency\ttransaction-type\torder-id\tamount-type\tamount-description\tamount',
      '123\t2026-09-05\t2026-09-06\t20\tUSD\t\t\t\t\t',
      '123\t\t\t\tUSD\tOrder\t114-1\tItemPrice\tPrincipal\t20',
    ].join('\n'), { shopId: '660000000000000000140003', salesChannelCode: 'AMAZON', marketplaceCode: 'US', sourceRef: '123.txt', dryRun: true },
    { permissions: ['FINANCE:WRITE'] }, async progress => updates.push(progress));
    expect(updates.map(p => p.processedRows)).toEqual([0, 1, 2]);
    expect(updates[2].validRows).toBe(2);
  });
  test('reports completed rows while a transaction import is still running', async () => {
    const updates = [];
    await service.importTransactions([
      '"date/time","type","order id","sku","quantity","product sales","total"',
      '"2026-09-15","Order","114-1","SKU-1","1","10","10"',
      '"2026-09-15","Order","114-2","SKU-2","1","20","20"',
    ].join('\n'), { shopId: '660000000000000000140003', salesChannelCode: 'AMAZON', marketplaceCode: 'US', sourceRef: 'test.csv', dryRun: true },
    { permissions: ['FINANCE:WRITE'] }, async (progress) => updates.push(progress));
    expect(updates.map(p => p.processedRows)).toEqual([0, 1, 2]);
    expect(updates[2].validRows).toBe(2);
  });
  const shopId = '660000000000000000140003';
  const orderId = '660000000000000000140001';
  const orderItemId = '660000000000000000140002';
  const context = {
    shopId,
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'AMAZON_US',
    sourceRef: 'transaction.csv',
  };

  test.each(['ADS', 'TRANSACTIONS', 'SETTLEMENTS'])('reprocessing %s requires both grants on the batch shop before reading the asset', async sourceType => {
    const batchId = '660000000000000000140011';
    const reprocess = 'FINANCE_IMPORTS:REPROCESS';
    const source = `FINANCE_IMPORTS:IMPORT_${sourceType}`;
    repository.findImportBatchById.mockResolvedValue({ shopId, sourceType, sourceAssetId: orderId });
    const actor = (target, permission) => authPublic.projectAction({
      actionRbac: true,
      scopes: [
        { scopeType: 'shop', scopeId: shopId, permissions: [reprocess] },
        { scopeType: 'shop', scopeId: target, permissions: [permission] },
      ],
    }, reprocess, ['FINANCE:WRITE']);
    await expect(service.retryImportBatch(batchId, actor(orderId, source))).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.retryImportBatch(batchId, actor(shopId, reprocess))).rejects.toMatchObject({ statusCode: 403 });
    expect(mediaPublic.withAssetLocalReadFile).not.toHaveBeenCalled();
    await service.retryImportBatch(batchId, actor(shopId, source));
    expect(mediaPublic.withAssetLocalReadFile).toHaveBeenCalledWith(orderId, expect.any(Function));
  });

  test('checks settlement completion only in the actor shop and pins extension calls to the token shop', async () => {
    const action = 'FINANCE_IMPORTS:CHECK_SETTLEMENT';
    const actor = authPublic.projectAction({
      actionRbac: true, scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: [action] }],
    }, action, ['FINANCE:WRITE']);
    await expect(service.hasCompletedSettlementImport('1234', actor, orderId)).rejects.toMatchObject({ statusCode: 403 });
    expect(repository.findCompletedSettlementImport).not.toHaveBeenCalled();
    await service.hasCompletedSettlementImport('1234', actor);
    await service.hasCompletedSettlementImport('1234', { ...actor, tokenType: 'EXTENSION' }, orderId);
    expect(repository.findCompletedSettlementImport.mock.calls).toEqual([
      [{ shopId, referenceId: '1234' }], [{ shopId, referenceId: '1234' }],
    ]);
  });

  test('import reads enforce scoped shops for lists, search and individual batches', async () => {
    const actor = { actionRbac: true, scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:READ'] }] };
    repository.listImportBatches.mockResolvedValue({ items: [] });
    await service.listImportBatches({}, actor);
    expect(repository.listImportBatches).toHaveBeenCalledWith({ shopIds: [shopId] });
    await expect(service.listImportedData('transactions', { shopId: orderId }, actor)).rejects.toMatchObject({ statusCode: 403 });
    repository.findImportBatchById.mockResolvedValue({ shopId: orderId });
    await expect(service.getImportBatch(orderItemId, actor)).rejects.toMatchObject({ statusCode: 403 });
    expect(repository.listImportedData).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mongoose.startSession = jest.fn().mockResolvedValue({
      withTransaction: async (work) => work(),
      endSession: jest.fn(),
    });
    authPublic.canAccessScope.mockReturnValue(true);
    orderPublic.findItemByFinanceIdentity.mockResolvedValue({ _id: orderItemId, orderId });
    orderPublic.findByExternalIdentity.mockResolvedValue(null);
    orderPublic.listItemsByOrder.mockResolvedValue([]);
    orderPublic.findItemById.mockResolvedValue({
      _id: orderItemId,
      orderId,
      shopId,
      status: 'CUSTOMIZATION_PARSED',
      price: {
        itemPriceAmount: 1000,
        shippingPriceAmount: 200,
        itemTaxAmount: 100,
        giftWrapPriceAmount: 100,
        itemPromotionDiscountAmount: 0,
      },
    });
    mediaPublic.storeAsset.mockResolvedValue({ _id: '660000000000000000140010' });
    repository.createImportBatch.mockResolvedValue({ _id: '660000000000000000140011' });
    repository.completeImportBatch.mockResolvedValue({ _id: '660000000000000000140011' });
    repository.initializeImportBatchRecalculation.mockResolvedValue({});
    enqueueSnapshotRecalculation.mockResolvedValue({ queued: true });
    adsShopMappingService.normalizeExternalId.mockImplementation((value) => value);
    adsShopMappingService.resolveShopForAdsRow.mockResolvedValue({ shopId, matchedBy: 'CAMPAIGN' });
    adsUnassignedRowRepository.upsertPending.mockResolvedValue({});
    adsUnassignedRowRepository.markResolved.mockResolvedValue({});
  });

  test('does not audit routine finance-import reads', async () => {
    const batchId = '660000000000000000140011';
    const auth = {
      accountId: '660000000000000000140099',
      permissions: ['FINANCE:READ'],
      auditContext: { requestId: 'finance-import-read' },
    };
    repository.listImportBatches.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    repository.findImportBatchById.mockResolvedValue({ _id: batchId, shopId, sourceType: 'TRANSACTIONS' });
    repository.listImportedData.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });

    await service.listImportBatches({ page: 1, limit: 20 }, auth);
    await service.getImportBatch(batchId, auth);
    await service.listImportedData('TRANSACTIONS', { page: 1, limit: 20 }, auth);

    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('lists imported Ads rows whose seller could not be attributed with an explanation', async () => {
    adsUnassignedRowRepository.list.mockResolvedValue({
      items: [],
      total: 0, page: 1, limit: 100,
    });
    repository.listUnassignedSellerAdsRows.mockResolvedValue({
      items: [{
        _id: '660000000000000000140012',
        reportDate: new Date('2026-11-01T00:00:00.000Z'),
        advertiserAccountId: null,
        campaignId: null,
        campaignName: 'Evermood campaign',
        portfolioId: null,
        portfolioName: null,
        sellerEmployeeCode: 'J2605',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'US',
      }],
      total: 1, page: 1, limit: 100,
    });

    const result = await service.listAdsUnassignedRows(
      { status: 'PENDING', page: 1, limit: 100 },
      { permissions: ['FINANCE:READ'] },
    );

    expect(result.items).toEqual([expect.objectContaining({
      _id: 'ads-spend:660000000000000000140012',
      sourceType: 'SELLER_ATTRIBUTION',
      canMap: false,
      reason: 'Seller is assigned manually; campaign or portfolio name has no recognized employee code.',
    })]);
    expect(result.pagination).toEqual({ total: 1, page: 1, limit: 100 });
  });

  test('continues with seller rows after the last shop mapping and skips them for resolved queries', async () => {
    adsUnassignedRowRepository.list.mockResolvedValue({ items: [{ _id: 'shop' }], total: 3, page: 2, limit: 2 });
    repository.listUnassignedSellerAdsRows.mockResolvedValue({ items: [{ _id: 'first' }, { _id: 'next' }], total: 2 });
    const auth = { permissions: ['FINANCE:READ'] };
    const query = { page: 2, limit: 2 };
    const result = await service.listAdsUnassignedRows(query, auth);
    expect(repository.listUnassignedSellerAdsRows).toHaveBeenCalledWith(query, 0);
    expect(result.items.map(row => row._id)).toEqual(['shop', 'ads-spend:first']);
    expect(result.pagination.total).toBe(5);
    const resolved = await service.listAdsUnassignedRows({ ...query, status: 'RESOLVED' }, auth);
    expect(resolved.pagination.total).toBe(3);
    expect(repository.listUnassignedSellerAdsRows).toHaveBeenCalledTimes(1);
  });

  test('resolved rows only use the shop repository and preserve its normalized pagination', async () => {
    adsUnassignedRowRepository.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 50 });
    await expect(service.listAdsUnassignedRows({ status: 'RESOLVED' }, { permissions: ['FINANCE:READ'] }))
      .resolves.toEqual({ items: [], pagination: { total: 0, page: 1, limit: 50 } });
    expect(repository.listUnassignedSellerAdsRows).not.toHaveBeenCalled();
  });

  test('checks completed Ads imports by their source reference', async () => {
    repository.findCompletedImportBatchBySourceRef.mockResolvedValue({ _id: '660000000000000000140011' });

    await expect(service.hasCompletedAdsImportSource('gmail:<amazon-report@example>', { system: true }))
      .resolves.toBe(true);
    expect(repository.findCompletedImportBatchBySourceRef).toHaveBeenCalledWith('ADS', 'gmail:<amazon-report@example>');
  });

  test('transaction dry-run parses and links rows without writes', async () => {
    const result = await service.importTransactions([
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-1","SKU-1","-3.25","-1.00","48.03"',
    ].join('\n'), { ...context, dryRun: true }, { permissions: ['FINANCE:WRITE'] });

    expect(orderPublic.findItemByFinanceIdentity).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      externalOrderId: '114-1',
      sku: 'SKU-1',
    }));
    expect(repository.upsertLedgerLine).not.toHaveBeenCalled();
    expect(repository.upsertFeeLine).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      dryRun: true,
      processedRows: 1,
      validRows: 1,
      upserted: { ledgerLines: 0, feeLines: 0, refundRecords: 0 },
      unlinkedRows: 0,
    });
  });

  test('reconciles only uniquely resolved unlinked ledger rows', async () => {
    repository.listUnlinkedLedgerRows.mockResolvedValue([
      {
        _id: '660000000000000000140101',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        externalOrderId: '114-1',
        externalItemId: 'ITEM-1',
        sku: 'SKU-1',
      },
      {
        _id: '660000000000000000140102',
        shopId,
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        externalOrderId: '114-2',
        sku: 'SKU-2',
      },
    ]);
    orderPublic.findItemByFinanceIdentity
      .mockResolvedValueOnce({ _id: orderItemId, orderId, listingId: '660000000000000000140004' })
      .mockResolvedValueOnce(null);
    repository.linkLedgerRowToOrderItem.mockResolvedValue({ linked: true });

    await expect(service.reconcileUnlinkedLedgerRows({
      dateFrom: new Date('2026-08-15T00:00:00.000Z'),
      dateTo: new Date('2026-09-17T23:59:59.999Z'),
      ledgerCategory: 'TRANSACTION',
      dryRun: false,
    })).resolves.toEqual({ checked: 2, linked: 1, unresolved: 1, dryRun: false });

    expect(repository.linkLedgerRowToOrderItem).toHaveBeenCalledWith({
      ledgerLineId: '660000000000000000140101',
      orderId,
      orderItemId,
      listingId: '660000000000000000140004',
    });
    expect(repository.listUnlinkedLedgerRows).toHaveBeenCalledWith(expect.objectContaining({
      ledgerCategory: 'TRANSACTION',
    }));
  });

  test('leaves order-only ledger rows unresolved without assigning an order item', async () => {
    repository.listUnlinkedLedgerRows.mockResolvedValue([{
      _id: '660000000000000000140103',
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      externalOrderId: '114-3',
    }]);
    await expect(service.reconcileUnlinkedLedgerRows({ dryRun: false }))
      .resolves.toEqual({ checked: 1, linked: 0, unresolved: 1, dryRun: false });

    expect(orderPublic.findOrderByFinanceIdentity).not.toHaveBeenCalled();
    expect(repository.linkLedgerRowToOrder).not.toHaveBeenCalled();
    expect(repository.linkLedgerRowToOrderItem).not.toHaveBeenCalled();
  });

  test('does not turn a fee-only refund transaction into a customer refund', async () => {
    const result = await service.importTransactions([
      '"date/time","type","order id","sku","product sales","shipping credits","selling fees","total"',
      '"2026-11-27","Refund","114-1","SKU-1","0","0","-3.25","-3.25"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.errors).toEqual([]);
    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({ feeAmount: 325 }));
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
  });

  test('flags a refund with unaccounted transaction components before writing', async () => {
    const result = await service.importTransactions([
      '"date/time","type","order id","sku","product sales","selling fees","total"',
      '"2026-11-27","Refund","114-1","SKU-1","0","-3.25","-10.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.errors).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('Refund amount is ambiguous') })]));
    expect(repository.upsertLedgerLine).not.toHaveBeenCalled();
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
  });

  const equalRefunds = [
    'date/time,transaction status,type,order id,product sales,selling fees,other,total',
    '2026-12-21,Deferred,Refund,114-1,-23.80,2.34,-5.45,-26.91',
    '2026-12-21,Deferred,Refund,114-1,-23.80,2.34,-5.45,-26.91',
    '2026-12-07,Deferred,Order Payment,114-1,47.60,-6.06,10.90,52.44',
  ].join('\n');

  test('quarantines both equal refunds before posting and imports the payment', async () => {
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId });
    const result = await service.importTransactions(equalRefunds, { ...context, dryRun: false },
      { permissions: ['FINANCE:WRITE'] });
    expect(result).toMatchObject({
      processedRows: 3, validRows: 3, skippedRows: 0, errors: [],
      refundReviewRows: ['transaction:2', 'transaction:3'],
      upserted: { ledgerLines: 1, feeLines: 1, refundRecords: 0 },
    });
    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({ amount: 5244 }));
    expect(repository.findRefundByExternalId).not.toHaveBeenCalled();
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
    expect(repository.setRefundAllocationsIfUnallocated).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledTimes(1);
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(
      expect.objectContaining({ orderId, caseType: 'REFUND' }), expect.anything(),
    );
  });

  test('checks the whole file before retrying one ambiguous row and keeps dry runs read-only', async () => {
    for (const dryRun of [true, false]) {
      const result = await service.importTransactions(equalRefunds, { ...context, dryRun },
        { permissions: ['FINANCE:WRITE'] }, undefined, { retryRows: new Set(['transaction:3']) });
      expect(result.refundReviewRows).toEqual(['transaction:3']);
    }
    expect(repository.upsertLedgerLine).not.toHaveBeenCalled();
    expect(repository.upsertFeeLine).not.toHaveBeenCalled();
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
  });

  test('does not auto-confirm the order from a different refund while equal refunds need review', async () => {
    const file = equalRefunds + '\n2026-12-20,Deferred,Refund,114-1,-10,0,0,-10';
    const result = await service.importTransactions(file, { ...context, dryRun: false },
      { permissions: ['FINANCE:WRITE'] });
    expect(result.refundReviewRows).toEqual(['transaction:2', 'transaction:3']);
    expect(repository.upsertRefundRecord).toHaveBeenCalledTimes(1);
    expect(repository.upsertRefundRecord).toHaveBeenCalledWith(expect.objectContaining({ totalRefundAmount: 1000 }));
    expect(repository.listUnallocatedOrderRefunds).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
  });

  test.each([null, 3785, 1790])('keeps two refunds across overlapping reports with prior amount %s', async prior => {
    const refunds = new Map();
    const ledger = new Map();
    const fees = new Map();
    repository.findRefundByExternalId.mockImplementation(async ({ externalRefundId }) => refunds.get(externalRefundId));
    repository.upsertRefundRecord.mockImplementation(async row => refunds.set(row.externalRefundId, row));
    repository.upsertLedgerLine.mockImplementation(async row => ledger.set(row.rawReference.dedupKey, row));
    repository.upsertFeeLine.mockImplementation(async row => fees.set(row.rawReference.dedupKey, row));
    repository.listUnallocatedOrderRefunds.mockResolvedValue([]);
    const run = async (...rows) => {
      const result = await service.importTransactions([
        'date/time,transaction status,type,order id,product sales,selling fees,total', ...rows,
      ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
      expect(result.errors).toEqual([]);
    };
    const first = '2026-12-10,Deferred,Refund,114-1,-37.85,1.51,-36.34';
    const second = '2026-12-11,Deferred,Refund,114-1,-17.90,0.72,-17.18';
    const released = line => line.replace(/^.*?,Deferred/, '2026-12-16,Released');
    if (prior) await run(prior === 3785 ? first : second);
    const [original] = refunds.keys();
    await run(second, first);
    await run(released(first), released(second));
    await run(released(second));
    await run(second, first);
    if (prior) expect(refunds.get(original).totalRefundAmount).toBe(prior);
    expect([...refunds.values()].map(row => row.totalRefundAmount).sort()).toEqual([1790, 3785]);
    expect([...ledger.values()].map(row => row.transactionStatus)).toEqual(['Released', 'Released']);
    expect([...fees.values()].map(row => row.totalFeeAmount).sort()).toEqual([-151, -72]);
    for (const [key, row] of ledger) {
      expect(refunds.get(key + ':REFUND').totalRefundAmount + fees.get(key + ':SELLING_FEES').totalFeeAmount)
        .toBe(-row.amount);
    }
  });

  test.each(['SKU-1', ''])('rejects a changed amount alone before writing financial rows (sku=%s)', async sku => {
    repository.findRefundByExternalId.mockResolvedValueOnce({ totalRefundAmount: 1000, refundedAt: new Date('2026-11-26'), rawReference: { raw: { 'transaction status': 'Released' } } });
    const result = await service.importTransactions([
      '"date/time","transaction status","type","order id","sku","product sales","total"',
      `"2026-11-27","Released","Refund","114-1","${sku}","-20.00","-20.00"`,
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.errors).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('Ambiguous refund identity') })]));
    expect(repository.upsertLedgerLine).not.toHaveBeenCalled();
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
  });

  test('permits a deferred refund to be released without duplicating its identity', async () => {
    repository.findRefundByExternalId.mockResolvedValueOnce({ totalRefundAmount: 2000, refundedAt: new Date('2026-11-26'), rawReference: { raw: { 'transaction status': 'Deferred' } } });
    const result = await service.importTransactions([
      '"date/time","transaction status","type","order id","sku","product sales","total"',
      '"2026-11-27","Released","Refund","114-1","SKU-1","-20.00","-20.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.errors).toEqual([]);
    expect(repository.upsertRefundRecord).toHaveBeenCalledTimes(1);
  });

  test('transaction import writes ledger and positive fee lines', async () => {
    const result = await service.importTransactions([
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-1","SKU-1","-3.25","-1.00","48.03"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertLedgerLine).toHaveBeenCalledTimes(1);
    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({
      orderItemId,
      feeType: 'SELLING_FEES',
      feeAmount: 325,
      totalFeeAmount: 325,
    }));
    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({
      feeType: 'OTHER_TRANSACTION_FEES',
      feeAmount: 100,
      totalFeeAmount: 100,
    }));
    expect(result.upserted.feeLines).toBe(2);
  });

  test('links an order-level transaction and allocates fees without duplicating the original fee row', async () => {
    orderPublic.findItemByFinanceIdentity.mockResolvedValue(null);
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId });
    orderPublic.listItemsByOrder.mockResolvedValue([
      { _id: orderItemId, price: { itemPriceAmount: 2000, currency: 'USD' } },
      { _id: '660000000000000000140004', price: { itemPriceAmount: 3000, currency: 'USD' } },
    ]);
    const result = await service.importTransactions([
      '"date/time","type","order id","selling fees","total"',
      '"2026-11-26","Order Payment","114-1","-5.01","44.99"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.errors).toEqual([]);
    expect(result.unlinkedRows).toBe(0);
    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({ orderId, orderItemId: null }));
    expect(repository.upsertFeeLine).toHaveBeenCalledTimes(1);
    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({
      totalFeeAmount: 501, orderId, orderItemId: null, allocationMethod: 'ITEM_VALUE',
      allocations: [{ orderItemId, amount: 200 }, { orderItemId: '660000000000000000140004', amount: 301 }],
    }));
    expect([...result.affectedOrderItemIds]).toEqual([orderItemId, '660000000000000000140004']);
  });

  test('keeps invalid order-level fee allocation in the Unlinked queue', async () => {
    orderPublic.findItemByFinanceIdentity.mockResolvedValue(null);
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId });
    orderPublic.listItemsByOrder.mockResolvedValue([
      { _id: orderItemId, price: { itemPriceAmount: 2000, currency: 'EUR' } },
      { _id: '660000000000000000140004', price: { itemPriceAmount: 3000, currency: 'EUR' } },
    ]);
    const result = await service.importTransactions([
      '"date/time","type","order id","selling fees","total"',
      '"2026-11-26","Order Payment","114-1","-5.01","44.99"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
    expect(result.unlinkedRows).toBe(1);
    expect(result.affectedOrderItemIds.size).toBe(0);
    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({ orderId: null, orderItemId: null }));
    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({ orderId: null, allocations: [] }));
  });

  test.each([
    ['-26.98', true],
    ['-25.98', false],
    ['-27.98', false],
  ])('keeps the settlement refund when replaying source amount %s', async (gross, acceptsReplay) => {
    repository.findRefundByExternalId.mockResolvedValueOnce({
      refundedAt: new Date('2026-11-21'),
      totalRefundAmount: 2598,
      allocations: [{ orderItemId, amount: 2598 }],
      rawReference: {
        raw: { 'transaction status': 'Released' },
        reconciliation: {
          reason: 'SETTLEMENT_PROMOTION_REFUND',
          originalTotalRefundAmount: 2698,
          adjustmentAmount: 100,
        },
      },
    });
    const result = await service.importTransactions([
      'date/time,type,order id,transaction status,total',
      `2026-11-21,Refund,114-1,Released,${gross}`,
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.skippedRows).toBe(acceptsReplay ? 0 : 1);
    expect(repository.upsertLedgerLine).toHaveBeenCalledTimes(acceptsReplay ? 1 : 0);
    expect(repository.upsertRefundRecord).not.toHaveBeenCalled();
    expect(repository.setRefundAllocationsIfUnallocated).not.toHaveBeenCalled();
  });

  test('records a refund selling-fee reversal as a negative marketplace-fee adjustment', async () => {
    const result = await service.importTransactions([
      '"date/time","settlement id","type","order id","sku","product sales","selling fees","total"',
      '"Apr 16, 2026 3:48:00 AM PDT","262","Refund","114-1","SKU-1","-48.53","0.50","-48.03"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.errors).toEqual([]);

    expect(repository.upsertFeeLine).toHaveBeenCalledWith(expect.objectContaining({
      feeType: 'SELLING_FEES',
      feeAmount: -50,
      totalFeeAmount: -50,
    }));
  });

  test('auto-allocates and refunds every item only for an exact order-level transaction refund', async () => {
    const secondItemId = '660000000000000000140004';
    orderPublic.findItemByFinanceIdentity.mockResolvedValueOnce(null);
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId, shopId });
    orderPublic.listItemsByOrder.mockResolvedValue([
      { _id: orderItemId, orderId, shopId, status: 'CUSTOMIZATION_PARSED', price: { itemPriceAmount: 1000, currency: 'USD' } },
      { _id: secondItemId, orderId, shopId, status: 'CUSTOMIZATION_PARSED', price: { itemPriceAmount: 400, currency: 'USD' } },
    ]);
    repository.upsertRefundRecord.mockResolvedValueOnce({ _id: '660000000000000000140050', totalRefundAmount: 1400 });
    repository.listUnallocatedOrderRefunds.mockResolvedValueOnce([{ _id: '660000000000000000140050', totalRefundAmount: 1400, currency: 'USD' }]);
    repository.setRefundAllocationsIfUnallocated.mockResolvedValue({ _id: '660000000000000000140050' });
    orderPublic.transitionItemStatus.mockResolvedValue({ status: 'REFUNDED' });
    orderPublic.ensureOpenOrderCase.mockResolvedValue({ id: '660000000000000000140060' });

    const result = await service.importTransactions([
      '"date/time","settlement id","type","order id","total"',
      '"Apr 16, 2026 3:48:00 AM PDT","262","Refund","114-1","-14.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.errors).toEqual([]);

    expect(repository.setRefundAllocationsIfUnallocated).toHaveBeenCalledWith('660000000000000000140050', 1400, [
      { orderItemId, amount: 1000 },
      { orderItemId: secondItemId, amount: 400 },
    ], expect.anything());
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledTimes(2);
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({ orderId, caseType: 'REFUND' }), expect.any(Object));
  });

  test('keeps a partial order-level refund unallocated for review', async () => {
    orderPublic.findItemByFinanceIdentity.mockResolvedValueOnce(null);
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId, shopId });
    orderPublic.listItemsByOrder.mockResolvedValue([
      { _id: orderItemId, orderId, shopId, price: { itemPriceAmount: 1000, currency: 'USD' } },
      { _id: '660000000000000000140004', orderId, shopId, price: { itemPriceAmount: 400, currency: 'USD' } },
    ]);
    repository.upsertRefundRecord.mockResolvedValueOnce({ _id: '660000000000000000140050', totalRefundAmount: 1300 });
    repository.listUnallocatedOrderRefunds.mockResolvedValueOnce([{ _id: '660000000000000000140050', totalRefundAmount: 1300, currency: 'USD' }]);

    await service.importTransactions([
      '"date/time","settlement id","type","order id","total"',
      '"Apr 16, 2026 3:48:00 AM PDT","262","Refund","114-1","-13.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.setRefundAllocationsIfUnallocated).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(
      expect.objectContaining({ orderId, caseType: 'REFUND' }),
      expect.any(Object),
    );
  });

  test('groups multiple order-level refunds before confirming the whole order', async () => {
    const secondItemId = '660000000000000000140004';
    orderPublic.findItemByFinanceIdentity.mockResolvedValue(null);
    orderPublic.findByExternalIdentity.mockResolvedValue({ _id: orderId, shopId });
    orderPublic.listItemsByOrder.mockResolvedValue([
      { _id: orderItemId, orderId, shopId, price: { itemPriceAmount: 1000, currency: 'USD' } },
      { _id: secondItemId, orderId, shopId, price: { itemPriceAmount: 400, currency: 'USD' } },
    ]);
    repository.upsertRefundRecord
      .mockResolvedValueOnce({ _id: '660000000000000000140050', totalRefundAmount: 900 })
      .mockResolvedValueOnce({ _id: '660000000000000000140051', totalRefundAmount: 500 });
    repository.listUnallocatedOrderRefunds.mockResolvedValueOnce([
      { _id: '660000000000000000140050', totalRefundAmount: 900, currency: 'USD' },
      { _id: '660000000000000000140051', totalRefundAmount: 500, currency: 'USD' },
    ]);
    repository.setRefundAllocationsIfUnallocated.mockResolvedValue({});
    orderPublic.transitionItemStatus.mockResolvedValue({ status: 'REFUNDED' });
    orderPublic.ensureOpenOrderCase.mockResolvedValue({ id: '660000000000000000140060' });

    await service.importTransactions([
      '"date/time","settlement id","type","order id","total"',
      '"Apr 16, 2026 3:48:00 AM PDT","262","Refund","114-1","-9.00"',
      '"Apr 17, 2026 3:48:00 AM PDT","262","Refund","114-1","-5.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.setRefundAllocationsIfUnallocated).toHaveBeenNthCalledWith(1, '660000000000000000140050', 900, [{ orderItemId, amount: 900 }], expect.anything());
    expect(repository.setRefundAllocationsIfUnallocated).toHaveBeenNthCalledWith(2, '660000000000000000140051', 500, [{ orderItemId, amount: 100 }, { orderItemId: secondItemId, amount: 400 }], expect.anything());
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledTimes(2);
  });

  test('multi-line transaction header preserves order and SKU from file import', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-'));
    const filePath = path.join(directory, 'transaction.csv');
    fs.writeFileSync(filePath, [
      '"date/time","settlement\nid","type","order id","sku","selling fees","other transaction fees","total"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-5923330-5214637","J2528-NK-050126-609","-3.25","-1.00","48.03"',
    ].join('\n'));

    try {
      await service.importTransactionsFromFile(filePath, { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

      expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({
        externalOrderId: '114-5923330-5214637',
        sku: 'J2528-NK-050126-609',
      }));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('settlement import writes settlement header and ledger rows', async () => {
    const result = await service.importSettlements([
      'settlement-id\tsettlement-start-date\tsettlement-end-date\tdeposit-date\ttotal-amount\tcurrency\ttransaction-type\torder-id\tamount-type\tamount-description\tamount\tsku\torder-item-code',
      '263\t2026-04-17 02:37:57 UTC\t2026-05-01 02:37:58 UTC\t2026-05-03 02:37:58 UTC\t-12988.06\tUSD\t\t\t\t\t\t\t',
      '263\t\t\t\t\t\tOrder\t113-1\tItemPrice\tPrincipal\t51.80\tSKU-1\t158',
    ].join('\n'), { ...context, sourceRef: 'settlement.txt', dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertSettlement).toHaveBeenCalledTimes(1);
    expect(repository.upsertLedgerLine).toHaveBeenCalledTimes(1);
    expect(result.upserted).toMatchObject({ settlements: 1, ledgerLines: 1 });
    expect(enqueueSnapshotRecalculation).not.toHaveBeenCalled();
  });

  test('reuses a completed batch for the same source file content', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-duplicate-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, [
      'Date,Campaign Name,Spend',
      '2026-04-15,J2522-AT,3.93',
    ].join('\n'));
    repository.findImportBatchByContentHash.mockResolvedValue({
      _id: '660000000000000000140099',
      sourceType: 'ADS',
      sourceRef: 'ads.csv',
      dryRun: false,
      status: 'COMPLETED',
      processedRows: 1,
      validRows: 1,
      skippedRows: 0,
      unlinkedRows: 0,
      upserted: { adsRows: 1 },
      errors: [],
    });

    try {
      const result = await service.importAdsFromFile(filePath, { ...context, sourceRef: 'ads.csv', dryRun: false }, {
        permissions: ['FINANCE:WRITE'],
      });

      expect(repository.findImportBatchByContentHash).toHaveBeenCalledWith(expect.objectContaining({
        shopId,
        sourceType: 'ADS',
        contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }));
      expect(mediaPublic.storeAsset).not.toHaveBeenCalled();
      expect(repository.createImportBatch).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        importBatchId: '660000000000000000140099',
        status: 'COMPLETED',
        duplicate: true,
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('ads import writes daily campaign rows', async () => {
    const result = await service.importAds([
      'Date,Campaign Name,Currency,Budget Amount,Impressions,Clicks,Spend,7 Day Total Orders (#),7 Day Total Sales ',
      '"Apr 15, 2026",J2522-AT,USD,$50.0,278,12,$3.93,0,$9.99',
    ].join('\n'), { ...context, sourceRef: 'ads.csv', dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.upsertAdsSpend).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      campaignName: 'J2522-AT',
      spendAmount: 393,
    }));
    expect(result.upserted.adsRows).toBe(1);
  });

  test('routes scheduled Ads CSV rows only to explicitly mapped shops', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mapped-ads-import-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, [
      'Date range,Advertiser account ID,Campaign ID,Campaign name,Portfolio ID,Total cost',
      '"Aug 24, 2026 - Aug 24, 2026",account-1,campaign-1,Campaign 1,portfolio-1,4.25',
      '"Aug 24, 2026 - Aug 24, 2026",account-1,campaign-2,Campaign 2,portfolio-2,6.00',
    ].join('\n'));
    adsShopMappingService.resolveShopForAdsRow
      .mockResolvedValueOnce({ shopId, matchedBy: 'CAMPAIGN' })
      .mockResolvedValueOnce({ shopId: null, matchedBy: 'UNASSIGNED' });

    try {
      const result = await service.importMappedAdsFromFile(
        { path: filePath, originalname: 'ads.csv', mimetype: 'text/csv' },
        { salesChannelCode: 'AMAZON', marketplaceCode: 'US', sourceRef: 'gmail:message-1' },
        { system: true },
      );

      expect(result).toMatchObject({ importedShops: 1, unassignedRows: 1, complete: false });
      expect(adsUnassignedRowRepository.upsertPending).toHaveBeenCalledWith(expect.objectContaining({
        sourceRef: 'gmail:message-1', campaignId: 'campaign-2',
      }));
      expect(repository.upsertAdsSpend).toHaveBeenCalledTimes(1);
      expect(repository.upsertAdsSpend).toHaveBeenCalledWith(expect.objectContaining({ shopId, campaignId: 'campaign-1' }));
      expect(repository.createImportBatch).toHaveBeenCalledWith(expect.objectContaining({ sourceRef: `gmail:message-1:${shopId}` }));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('ads import accepts shop-scoped FINANCE:WRITE for the matching shop', async () => {
    const result = await service.importAds([
      'Date,Campaign Name,Spend',
      '2026-04-15,J2522-AT,3.93',
    ].join('\n'), { ...context, sourceRef: 'ads.csv', dryRun: false }, {
      scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }],
    });

    expect(repository.upsertAdsSpend).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      campaignName: 'J2522-AT',
      spendAmount: 393,
    }));
    expect(result.upserted.adsRows).toBe(1);
  });

  test('ads import uses the extension token shop without a submitted shop', async () => {
    const { shopId: _submittedShopId, ...extensionContext } = context;
    await service.importAds([
      'Date,Campaign Name,Spend',
      '2026-04-15,J2522-AT,3.93',
    ].join('\n'), { ...extensionContext, sourceRef: 'ads.csv', dryRun: false }, {
      tokenType: 'EXTENSION',
      scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }],
    });

    expect(repository.upsertAdsSpend).toHaveBeenCalledWith(expect.objectContaining({ shopId }));
  });

  test('ads import reconciles missing campaigns to zero using reportDate when CSV has header only', async () => {
    repository.reconcileMissingAdsSpendToZero = jest.fn().mockResolvedValue(2);
    const result = await service.importAds(
      'Date,Campaign ID,Campaign Name,Status,Spend',
      { ...context, sourceRef: 'ads-report-2026-12-01', dryRun: false, reconcileMissingToZero: true, reportDate: '2026-12-01' },
      { permissions: ['FINANCE:WRITE'] },
    );

    expect(result.processedRows).toBe(0);
    expect(repository.reconcileMissingAdsSpendToZero).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      reportDate: new Date('2026-12-01'),
      presentCampaignIds: [],
      presentCampaignNames: [],
      sourceRef: 'ads-report-2026-12-01',
    }));
  });

  test('ads import rejects shop-scoped FINANCE:WRITE for another shop', async () => {
    await expect(service.importAds([
      'Date,Campaign Name,Spend',
      '2026-04-15,J2522-AT,3.93',
    ].join('\n'), { ...context, sourceRef: 'ads.csv', dryRun: false }, {
      scopes: [{
        scopeType: 'shop',
        scopeId: '660000000000000000149999',
        permissions: ['FINANCE:WRITE'],
      }],
    })).rejects.toThrow('Forbidden');
  });

  test('transaction import accepts shop-scoped FINANCE:WRITE for the matching shop', async () => {
    const result = await service.importTransactions([
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"2026-08-12T00:00:00Z","262","Order","114-1","SKU-1","-3.25","-1.00","12.34"',
    ].join('\n'), { ...context, sourceRef: 'transactions.csv', dryRun: false }, {
      scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }],
    });

    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      externalOrderId: '114-1',
      sku: 'SKU-1',
    }));
    expect(result.processedRows).toBe(1);
  });

  test('transaction import rejects shop-scoped FINANCE:WRITE for another shop', async () => {
    await expect(service.importTransactions([
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"2026-08-12T00:00:00Z","262","Order","114-1","SKU-1","-3.25","-1.00","12.34"',
    ].join('\n'), { ...context, sourceRef: 'transactions.csv', dryRun: false }, {
      scopes: [{
        scopeType: 'shop',
        scopeId: '660000000000000000149999',
        permissions: ['FINANCE:WRITE'],
      }],
    })).rejects.toThrow('Forbidden');
  });

  test('uploaded transaction imports create and complete a replayable batch', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-batch-'));
    const filePath = path.join(directory, 'transactions.csv');
    fs.writeFileSync(filePath, [
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-1","SKU-1","-3.25","-1.00","48.03"',
    ].join('\n'));

    try {
      const result = await service.importTransactionsFromFile({
        path: filePath,
        originalname: 'transactions.csv',
        mimetype: 'text/csv',
      }, { ...context, dryRun: false }, {
        accountId: '660000000000000000140012',
        permissions: ['FINANCE:WRITE'],
      });

      expect(mediaPublic.storeAsset).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'transactions.csv',
        mimeType: 'text/csv',
      }));
      expect(repository.createImportBatch).toHaveBeenCalledWith(expect.objectContaining({
        sourceType: 'TRANSACTIONS',
        sourceAssetId: '660000000000000000140010',
        originalFilename: 'transactions.csv',
        shopId,
        status: 'PROCESSING',
        importedBy: '660000000000000000140012',
      }));
      expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({
        importBatchId: '660000000000000000140011',
      }));
      expect(repository.completeImportBatch).toHaveBeenCalledWith(
        '660000000000000000140011',
        expect.objectContaining({ status: 'COMPLETED', processedRows: 1 }),
      );
      expect(repository.initializeImportBatchRecalculation).toHaveBeenCalledWith(
        '660000000000000000140011', 1,
      );
      expect(enqueueSnapshotRecalculation).toHaveBeenCalledWith({
        orderItemId,
        reason: 'FINANCE_IMPORT',
        importBatchId: '660000000000000000140011',
      });
      expect(result).toMatchObject({
        importBatchId: '660000000000000000140011',
        status: 'COMPLETED',
      });
      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        actorType: 'ACCOUNT',
        actorAccountId: '660000000000000000140012',
        action: 'FINANCE_TRANSACTIONS_IMPORTED',
        entityType: 'FINANCE_IMPORT_BATCH',
        entityId: '660000000000000000140011',
        scopeType: 'SHOP',
        scopeId: shopId,
        outcome: 'SUCCEEDED',
        source: 'IMPORT',
        metadata: {
          sourceType: 'TRANSACTIONS',
          preview: false,
          processedRows: 1,
          acceptedRows: 1,
          rejectedRows: 0,
          unlinkedRows: 0,
        },
        deduplicationKey: 'finance-import:660000000000000000140011:completed',
      }), {});
      expect(JSON.stringify(auditPublic.record.mock.calls[0])).not.toMatch(/raw|fileBytes|settlementId|totalAmount/i);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('a failed-row retry verifies the report and uses its other refunds only as identity evidence', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-retry-'));
    const filePath = path.join(directory, 'transactions.csv');
    const text = [
      'date/time,transaction status,type,order id,product sales,selling fees,total',
      '2026-12-16,Released,Refund,114-1,-37.85,1.51,-36.34',
      '2026-12-16,Released,Refund,114-1,-17.90,0.72,-17.18',
    ].join('\n');
    fs.writeFileSync(filePath, text);
    const batchId = '660000000000000000140013';
    const batch = {
      ...context, _id: batchId, dryRun: false, sourceType: 'TRANSACTIONS', status: 'PARTIAL_FAILED',
      sourceAssetId: '660000000000000000140010', originalFilename: 'transactions.csv',
      contentHash: require('crypto').createHash('sha256').update(text).digest('hex'),
      errorCount: 1, skippedRows: 1, errors: [{ row: 'transaction:3', message: 'Ambiguous refund identity' }],
    };
    repository.findImportBatchById.mockResolvedValue(batch);
    repository.findRefundByExternalId.mockResolvedValueOnce({ totalRefundAmount: 3785, refundedAt: new Date('2026-12-16') });
    repository.listUnallocatedOrderRefunds.mockResolvedValue([]);
    mediaPublic.withAssetLocalReadFile.mockImplementation((id, read) => read({ localPath: filePath }));
    const retry = () => service.retryImportBatch(batchId, { system: true }, null, { failedRowsOnly: true });
    try {
      await expect(retry()).resolves.toMatchObject({ status: 'COMPLETED', processedRows: 1, validRows: 1 });
      expect(repository.upsertRefundRecord).toHaveBeenCalledTimes(1);
      expect(repository.upsertRefundRecord).toHaveBeenCalledWith(expect.objectContaining({ totalRefundAmount: 1790 }));
      expect(repository.upsertLedgerLine).toHaveBeenCalledTimes(1);
      fs.appendFileSync(filePath, '\nchanged');
      await expect(retry()).rejects.toThrow(/checksum/i);
      expect(repository.upsertRefundRecord).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('retry creates a new batch from the source asset without replacing the source batch', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-retry-'));
    const filePath = path.join(directory, 'transactions.csv');
    fs.writeFileSync(filePath, [
      '"date/time","settlement id","type","order id","sku","selling fees","other transaction fees","total"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-1","SKU-1","-3.25","-1.00","48.03"',
    ].join('\n'));
    repository.findImportBatchById.mockResolvedValue({
      _id: '660000000000000000140013',
      sourceType: 'TRANSACTIONS',
      sourceAssetId: '660000000000000000140010',
      originalFilename: 'transactions.csv',
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      sourceRef: 'transactions.csv',
      dryRun: false,
    });
    repository.createImportBatch.mockResolvedValue({ _id: '660000000000000000140014' });
    repository.completeImportBatch.mockResolvedValue({ _id: '660000000000000000140014' });
    mediaPublic.withAssetLocalReadFile.mockImplementation(async (assetId, callback) => callback({
      localPath: filePath,
      mediaAsset: { _id: assetId },
    }));

    try {
      const result = await service.retryImportBatch(
        '660000000000000000140013',
        { accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'] },
      );

      expect(mediaPublic.withAssetLocalReadFile).toHaveBeenCalledWith(
        '660000000000000000140010',
        expect.any(Function),
      );
      expect(mediaPublic.storeAsset).not.toHaveBeenCalled();
      expect(repository.createImportBatch).toHaveBeenCalledWith(expect.objectContaining({
        sourceAssetId: '660000000000000000140010',
        status: 'PROCESSING',
      }));
      expect(repository.completeImportBatch).toHaveBeenCalledWith(
        '660000000000000000140014',
        expect.objectContaining({ status: 'COMPLETED' }),
      );
      expect(result).toMatchObject({
        importBatchId: '660000000000000000140014',
        status: 'COMPLETED',
      });
      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'FINANCE_IMPORT_REPROCESSED',
        entityId: '660000000000000000140014',
        metadata: expect.objectContaining({
          sourceType: 'TRANSACTIONS',
          sourceImportBatchId: '660000000000000000140013',
        }),
        deduplicationKey: 'finance-import:660000000000000000140014:completed',
      }), {});
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('dry-run import is audited as an explicit preview', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-preview-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, [
      'Date,Campaign Name,Currency,Spend',
      '"Apr 15, 2026",J2522-AT,USD,$3.93',
    ].join('\n'));

    try {
      await service.importAdsFromFile(filePath, { ...context, dryRun: true }, {
        accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'],
      });

      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'FINANCE_ADS_IMPORTED',
        outcome: 'SUCCEEDED',
        metadata: expect.objectContaining({ preview: true, acceptedRows: 1, rejectedRows: 0 }),
      }), {});
      expect(repository.upsertAdsSpend).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(['matching', 'changed', 'unavailable'])('references ledger raw only after read-back of the %s report', async (source) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-ledger-evidence-'));
    const filePath = path.join(directory, 'transactions.csv');
    const remotePath = path.join(directory, 'stored.csv');
    const report = 'date/time,type,order id,sku,total,selling fees\n2026-11-29,Order,114-1,SKU,12.34,-1.25';
    fs.writeFileSync(filePath, report);
    fs.writeFileSync(remotePath, source === 'changed' ? report.replace('12.34', '32.34') : report);
    const previous = process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE;
    process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE = 'true';
    mediaPublic.withAssetLocalReadFile.mockImplementation(async (id, callback) => {
      if (source === 'unavailable') throw new Error('Source file unavailable');
      return callback({ mediaAsset: { _id: id, provider: 'wasabi', uploadStatus: 'READY' }, localPath: remotePath });
    });
    try {
      await service.importTransactionsFromFile(filePath, { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
      expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({ amount: 1234, currency: 'USD',
        importBatchId: '660000000000000000140011' }));
      const ledger = repository.upsertLedgerLine.mock.calls[0][0];
      const fee = repository.upsertFeeLine.mock.calls[0][0];
      expect(ledger.rawReference).toMatchObject({ importKey: 'transaction:2', dedupKey: expect.any(String) });
      if (source === 'matching') {
        expect(ledger.rawReference).toHaveProperty('sourceRowHash', expect.stringMatching(/^[\w-]{43}$/));
        expect(ledger.rawReference).not.toHaveProperty('raw');
      } else {
        expect(ledger.rawReference).toHaveProperty('raw.total', '12.34');
        expect(ledger.rawReference).not.toHaveProperty('sourceRowHash');
      }
      expect(fee.rawReference).toHaveProperty('raw.total', '12.34');
      expect(fee.totalFeeAmount).toBe(125);
    } finally {
      if (previous === undefined) delete process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE;
      else process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE = previous;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    [{ provider: 'wasabi', uploadStatus: 'READY' }, false],
    [{ provider: 'cloudinary', uploadStatus: 'READY' }, false],
    [{ provider: 'wasabi', uploadStatus: 'READY', metadata: { expiresAt: '2027-01-01' } }, true],
    [null, true],
  ])('keeps raw Ads evidence inline only when the uploaded report is not durable (%j)', async (asset, keepsRaw) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-ads-evidence-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, 'Date,Campaign Name,Currency,Spend\n"Apr 15, 2026",Campaign,USD,3.93');
    mediaPublic.getAsset.mockResolvedValue(asset);
    try {
      await service.importAdsFromFile(filePath, { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });
      expect(repository.createImportBatch).toHaveBeenCalledWith(expect.objectContaining({ sourceAssetId: '660000000000000000140010' }));
      expect(repository.upsertAdsSpend).toHaveBeenCalledWith(expect.objectContaining({
        importBatchId: '660000000000000000140011', spendAmount: 393,
        rawReference: expect.objectContaining({ importKey: expect.any(String) }),
      }));
      expect(Object.hasOwn(repository.upsertAdsSpend.mock.calls[0][0].rawReference, 'raw')).toBe(keepsRaw);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('mixed Ads import reports every valid row as accepted and structural skips as rejected', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-mixed-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, [
      'Date,Campaign Name,Currency,Spend',
      '"Apr 15, 2026",J2522-AT,USD,$3.93',
      '"Apr 16, 2026",,USD,$1.00',
    ].join('\n'));

    try {
      await service.importAdsFromFile(filePath, { ...context, dryRun: false }, {
        accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'],
      });

      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ processedRows: 2, acceptedRows: 1, rejectedRows: 1 }),
      }), {});
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('completed import still succeeds when audit storage is unavailable', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-audit-outage-'));
    const filePath = path.join(directory, 'ads.csv');
    fs.writeFileSync(filePath, [
      'Date,Campaign Name,Currency,Spend',
      '"Apr 15, 2026",J2522-AT,USD,$3.93',
    ].join('\n'));
    auditPublic.record.mockRejectedValueOnce(new Error('audit database unavailable'));

    try {
      await expect(service.importAdsFromFile(filePath, { ...context, dryRun: false }, {
        accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'],
      }, { requestId: 'req-import-outage' })).resolves.toMatchObject({ status: 'COMPLETED' });

      expect(logger.warn).toHaveBeenCalledWith('finance_import_audit_failed', {
        importBatchId: '660000000000000000140011',
        requestId: 'req-import-outage',
        sourceType: 'ADS',
        status: 'COMPLETED',
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('failed row import records a failed event with counts but no raw finance data', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-failed-'));
    const filePath = path.join(directory, 'settlements.txt');
    fs.writeFileSync(filePath, [
      'settlement-id\tsettlement-start-date\tsettlement-end-date\tdeposit-date\ttotal-amount\tcurrency',
      '263\t2026-04-17 02:37:57 UTC\t2026-05-01 02:37:58 UTC\t2026-05-03 02:37:58 UTC\t-12988.06\tUSD',
    ].join('\n'));
    repository.upsertSettlement.mockRejectedValueOnce(new Error('write failed'));

    try {
      await expect(service.importSettlementsFromFile(filePath, {
        ...context, sourceRef: 'settlements.txt', dryRun: false,
      }, {
        accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'],
      })).resolves.toMatchObject({ status: 'FAILED', skippedRows: 1 });

      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'FINANCE_SETTLEMENTS_IMPORTED',
        outcome: 'FAILED',
        metadata: expect.objectContaining({ processedRows: 1, acceptedRows: 0, rejectedRows: 1 }),
      }), {});
      expect(JSON.stringify(auditPublic.record.mock.calls[0])).not.toContain('-12988.06');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('read failure records a failed import event and preserves the original error', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-read-failed-'));
    const filePath = path.join(directory, 'transactions.csv');
    fs.writeFileSync(filePath, 'unused');
    const readError = new Error('cannot read source asset');
    const readSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(readError);
    mediaPublic.storeAsset.mockImplementationOnce(({ stream }) => new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.once('open', () => {
        stream.destroy();
        resolve({ _id: '660000000000000000140010' });
      });
    }));

    try {
      await expect(service.importTransactionsFromFile(filePath, {
        ...context, dryRun: false,
      }, {
        accountId: '660000000000000000140012', permissions: ['FINANCE:WRITE'],
      })).rejects.toBe(readError);

      expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'FINANCE_TRANSACTIONS_IMPORTED',
        outcome: 'FAILED',
        metadata: expect.objectContaining({ processedRows: 0, acceptedRows: 0, rejectedRows: 0 }),
      }), {});
    } finally {
      readSpy.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('import history requires global finance access while shop scope can import its shop', async () => {
    const scopedAuth = {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['FINANCE:WRITE'],
      }],
    };
    await expect(service.listImportBatches({}, scopedAuth))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
    await expect(service.listImportedData('ads', {}, scopedAuth))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });

    const result = await service.importTransactions('"date/time"\n', context, scopedAuth);

    expect(repository.listImportBatches).not.toHaveBeenCalled();
    expect(repository.listImportedData).not.toHaveBeenCalled();
    expect(result).toMatchObject({ processedRows: 1, validRows: 0, skippedRows: 1 });
  });

  test('extension token can read its own shop import batch but not another shop batch', async () => {
    const batchId = '660000000000000000140011';
    const extensionAuth = {
      tokenType: 'EXTENSION',
      scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['FINANCE:WRITE'] }],
    };
    repository.findImportBatchById.mockResolvedValue({ _id: batchId, shopId, sourceType: 'TRANSACTIONS' });

    await expect(service.getImportBatch(batchId, extensionAuth))
      .resolves.toMatchObject({ id: batchId, shopId, sourceType: 'TRANSACTIONS' });

    repository.findImportBatchById.mockResolvedValue({
      _id: batchId,
      shopId: '660000000000000000149999',
      sourceType: 'TRANSACTIONS',
    });

    await expect(service.getImportBatch(batchId, extensionAuth)).rejects.toThrow('Forbidden');
  });

  test('global finance write can read import history without a shop rewrite', async () => {
    repository.listImportBatches.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });

    await service.listImportBatches({ status: 'FAILED' }, { permissions: ['FINANCE:WRITE'] });

    expect(repository.listImportBatches).toHaveBeenCalledWith({ status: 'FAILED' });
  });

  test('classifies an allocated refund as exact only when it matches the original customer charge', async () => {
    repository.listRefundReviewRecords.mockResolvedValue([{
      _id: '660000000000000000140050',
      orderItemId,
      totalRefundAmount: 1400,
      allocations: [],
      refundedAt: new Date('2026-09-01T00:00:00.000Z'),
      currency: 'USD',
    }]);

    await expect(service.listRefundReviews({}, { permissions: ['FINANCE:READ'] })).resolves.toEqual([
      expect.objectContaining({
        orderItemId,
        allocatedAmount: 1400,
        expectedCustomerChargeAmount: 1400,
        reviewStatus: 'EXACT_FULL',
        canConfirmRefund: true,
      }),
    ]);
  });

  test('deducts promotions when calculating the original customer charge for refund review', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      _id: orderItemId,
      orderId,
      shopId,
      status: 'CUSTOMIZATION_PARSED',
      price: { itemPriceAmount: 1000, shippingPriceAmount: 200, itemTaxAmount: 100, giftWrapPriceAmount: 100, itemPromotionDiscountAmount: 100 },
    });
    repository.listRefundReviewRecords.mockResolvedValue([{
      _id: '660000000000000000140051', orderItemId, totalRefundAmount: 1300, allocations: [], currency: 'USD',
    }]);

    const [review] = await service.listRefundReviews({}, { permissions: ['FINANCE:READ'] });

    expect(review).toMatchObject({ expectedCustomerChargeAmount: 1300, reviewStatus: 'EXACT_FULL' });
  });

  test('confirms only an exact full refund, opens a refund case, and does not cancel fulfillment', async () => {
    repository.listRefundReviewRecords.mockResolvedValue([{
      _id: '660000000000000000140050',
      orderItemId,
      totalRefundAmount: 1400,
      allocations: [],
      refundedAt: new Date('2026-09-01T00:00:00.000Z'),
      currency: 'USD',
    }]);
    orderPublic.transitionItemStatus.mockResolvedValue({ _id: orderItemId, status: 'REFUNDED' });
    orderPublic.ensureOpenOrderCase.mockResolvedValue({ id: '660000000000000000140060' });

    await expect(service.confirmRefund(orderItemId, { accountId: '660000000000000000140099', permissions: ['FINANCE:WRITE'] }, { requestId: 'refund-confirmation' }))
      .resolves.toMatchObject({ orderItemId, status: 'REFUNDED' });

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'FINANCE_REFUND_CONFIRMED', entityId: orderItemId, source: 'HTTP',
    }), {});
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'REFUNDED', expect.objectContaining({
      source: 'FINANCE_REFUND_CONFIRMATION',
    }));
    expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      orderItemId,
      caseType: 'REFUND',
    }), expect.any(Object));
  });

  test('cleans up the stored asset when batch creation fails', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-import-cleanup-'));
    const filePath = path.join(directory, 'transactions.csv');
    fs.writeFileSync(filePath, '"date/time"\n');
    mediaPublic.storeAsset.mockImplementationOnce(({ stream }) => new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.once('open', () => {
        stream.destroy();
        resolve({ _id: '660000000000000000140010' });
      });
    }));
    repository.createImportBatch.mockRejectedValueOnce(new Error('database unavailable'));

    try {
      await expect(service.importTransactionsFromFile({
        path: filePath,
        originalname: 'transactions.csv',
        mimetype: 'text/csv',
      }, context, { permissions: ['FINANCE:WRITE'] })).rejects.toThrow('database unavailable');

      expect(mediaPublic.discardUnattachedAsset).toHaveBeenCalledWith(
        '660000000000000000140010',
        { source: 'FINANCE_IMPORT', sourceType: 'TRANSACTIONS' },
        'FINANCE_IMPORT_BATCH_CREATION_FAILED',
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('skips stale deferred order payment when existing transaction ledger line is already released', async () => {
    repository.findTransactionLedgerLineByDedupKey.mockResolvedValueOnce({
      transactionStatus: 'Released',
      postedAt: new Date('2026-12-18T00:00:00.000Z'),
      expectedReleaseAt: null,
      deferralReason: null,
    });

    const result = await service.importTransactions([
      '"Date","Transaction Status","Transaction type","Order ID","Product Details","Total product charges","Total promotional rebates","Amazon fees","Other","Total (USD)","Est. Transaction Release Date","Deferral Reason"',
      '"12/10/2026","Deferred","Order Payment","111-2222222-3333333","Sweatshirt","50.00","0.00","-6.00","0.00","44.00","2026-12-20T07:59:59.000Z","Delivery Date Policy"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.validRows).toBe(1);
    expect(result.upserted.ledgerLines).toBe(0);
    expect(result.upserted.feeLines).toBe(0);
    expect(repository.upsertLedgerLine).not.toHaveBeenCalled();
    expect(repository.upsertFeeLine).not.toHaveBeenCalled();
  });

  test('preserves expectedReleaseAt and deferralReason when legacy deferred CSV omits release date', async () => {
    const existingRelease = new Date('2026-12-30T07:59:59.000Z');
    repository.findTransactionLedgerLineByDedupKey.mockResolvedValueOnce({
      transactionStatus: 'Deferred',
      postedAt: new Date('2026-12-16T00:00:00.000Z'),
      expectedReleaseAt: existingRelease,
      deferralReason: 'Delivery Date Policy',
    });

    const result = await service.importTransactions([
      '"Date","Transaction Status","Transaction type","Order ID","Product Details","Total product charges","Total promotional rebates","Amazon fees","Other","Total (USD)"',
      '"12/16/2026","Deferred","Order Payment","111-2222222-4444444","Sweatshirt","50.00","0.00","-6.00","0.00","44.00"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.upserted.ledgerLines).toBe(1);
    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({
      transactionStatus: 'Deferred',
      expectedReleaseAt: existingRelease,
      deferralReason: 'Delivery Date Policy',
    }));
  });

  test('clears expectedReleaseAt and deferralReason when order payment transitions to released', async () => {
    const result = await service.importTransactions([
      '"Date","Transaction Status","Transaction type","Order ID","Product Details","Total product charges","Total promotional rebates","Amazon fees","Other","Total (USD)","Est. Transaction Release Date","Deferral Reason"',
      '"12/18/2026","Released","Order Payment","111-2222222-5555555","Sweatshirt","50.00","0.00","-6.00","0.00","44.00","",""',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.upserted.ledgerLines).toBe(1);
    expect(repository.findTransactionLedgerLineByDedupKey).not.toHaveBeenCalled();
    expect(repository.upsertLedgerLine).toHaveBeenCalledWith(expect.objectContaining({
      transactionStatus: 'Released',
      expectedReleaseAt: null,
      deferralReason: null,
    }));
  });

  test('skips snapshot recalculation when re-imported transaction fee line is unchanged', async () => {
    orderPublic.findItemByFinanceIdentity.mockResolvedValueOnce(null);
    orderPublic.findByExternalIdentity.mockResolvedValueOnce({ _id: orderId });
    orderPublic.listItemsByOrder.mockResolvedValueOnce([
      { _id: orderItemId, price: { currency: 'USD', itemPriceAmount: 5000, itemPromotionDiscountAmount: 0 } },
    ]);
    repository.upsertFeeLine.mockResolvedValueOnce({ changed: false });

    const result = await service.importTransactions([
      '"Date","Transaction Status","Transaction type","Order ID","Product Details","Total product charges","Total promotional rebates","Amazon fees","Other","Total (USD)","Est. Transaction Release Date","Deferral Reason"',
      '"12/16/2026","Deferred","Order Payment","111-2222222-6666666","Sweatshirt","50.00","0.00","-6.00","0.00","44.00","2026-12-30T07:59:59.000Z","Delivery Date Policy"',
    ].join('\n'), { ...context, dryRun: false }, { permissions: ['FINANCE:WRITE'] });

    expect(result.upserted.feeLines).toBe(1);
    expect(result.affectedOrderItemIds.size).toBe(0);
  });
});
