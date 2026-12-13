const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Settlement = require('../../src/modules/finance/models/marketplaceSettlement.model');
const Ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const Fee = require('../../src/modules/finance/models/marketplaceFeeLine.model');
const Refund = require('../../src/modules/finance/models/refundRecord.model');
const service = require('../../src/modules/finance/services/financeSettlement.service');
const { summarizeSettlementOrders } = require('../../src/modules/finance/services/settlementOrderReconciliation.service');
const { sumFeesByOrderItem, sumRefundsByOrderItem } = require('../../src/modules/finance/repositories/financeImport.repository');
const { getCashFlow } = require('../../src/modules/finance/repositories/financeCashFlow.repository');

let database;
beforeAll(async () => {
  database = await MongoMemoryServer.create();
  await mongoose.connect(database.getUri('settlement_order_reconciliation_test'));
  await Promise.all([Settlement.init(), Ledger.init(), Fee.init(), Refund.init()]);
});

test('distinguishes missing and ambiguous Transaction coverage from explicitly matched periods', () => {
  const order = { externalOrderId: 'ORDER', currency: 'USD' };
  const activity = { ...order, transactionType: 'Order', amountType: 'ItemFees', amount: -125 };
  const sale = { ...order, transactionType: 'Order Payment', rawReference: { dedupKey: 'sale' }, transactionStatus: 'Released', settlementId: 'S1' };
  const settlement = { settlementId: 'S1', periodEndAt: new Date('2026-11-25') };
  const evidence = {
    activities: [activity],
    memberships: [{ _id: order, activities: [
      { settlementId: 'S1', transactionType: 'Order' }, { settlementId: 'S2', transactionType: 'Order' },
    ] }],
    transactions: [
      sale,
      { ...sale, transactionStatus: 'Deferred', rawReference: { dedupKey: 'deferred' }, settlementId: null },
      { ...sale, settlementId: 'S2', rawReference: { dedupKey: 'other-period' } },
    ],
    fees: [{
      ...order, totalFeeAmount: 125, feeType: 'SELLING_FEES', rawReference: { dedupKey: 'sale:SELLING_FEES' },
    }],
    refunds: [],
  };
  expect(summarizeSettlementOrders(evidence, settlement).items[0]).toMatchObject({ status: 'MATCHED', feeDelta: 0 });
  expect(summarizeSettlementOrders({ ...evidence, transactions: [evidence.transactions[1]] }, settlement).items[0])
    .toMatchObject({ status: 'WAITING_TRANSACTION', transactionFee: null });
  const unassigned = { ...sale, settlementId: null };
  expect(summarizeSettlementOrders({ ...evidence, transactions: [unassigned] }, settlement).items[0])
    .toMatchObject({ status: 'NEEDS_REVIEW', reasons: ['AMBIGUOUS_SETTLEMENT'], feeDelta: null });
  const later = { ...unassigned, postedAt: new Date('2026-12-01') };
  expect(summarizeSettlementOrders({ ...evidence, transactions: [sale, later] }, settlement).items[0])
    .toMatchObject({ status: 'MATCHED' });
  const split = [{ _id: order, activities: [
    { settlementId: 'S1', transactionType: 'Order' }, { settlementId: 'S2', transactionType: 'Refund' },
  ] }];
  expect(summarizeSettlementOrders({ ...evidence, memberships: split, transactions: [
    unassigned, { ...unassigned, transactionType: 'Refund', rawReference: { dedupKey: 'refund' } },
  ] }, settlement).items[0]).toMatchObject({ status: 'MATCHED', feeDelta: 0 });
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

test('compares Evermood fee and refund evidence once, routes differences for review and keeps payout independent', async () => {
  const shopId = new mongoose.Types.ObjectId();
  const orderItemId = new mongoose.Types.ObjectId();
  const externalOrderId = '111-4188416-4909046';
  const postedAt = new Date('2026-11-21');
  const settlementId = '27995764251';
  const auth = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['FINANCE:READ'] }] };
  const scope = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US' };
  const batch = await Settlement.create({ ...scope, settlementId, depositAt: postedAt, totalAmount: -2644, importBatchId: new mongoose.Types.ObjectId() });
  const activity = { ...scope, externalOrderId, settlementId, postedAt, ledgerCategory: 'SETTLEMENT_ACTIVITY' };
  const tx = { ...scope, externalOrderId, postedAt, ledgerCategory: 'TRANSACTION' };
  await Ledger.create([
    { ...activity, transactionType: 'Order', amountType: 'ItemFees', amount: -150 },
    { ...activity, transactionType: 'Refund', amountType: 'ItemFees', amount: 104 },
    { ...activity, transactionType: 'Refund', amountType: 'ItemPrice', amountDescription: 'Principal', amount: -1998 },
    { ...activity, transactionType: 'Refund', amountType: 'ItemPrice', amountDescription: 'Shipping', amount: -700 },
    { ...activity, transactionType: 'Refund', amountType: 'Promotion', amountDescription: 'Principal', amount: 100 },
    { ...activity, transactionType: 'Refund', amountType: 'ItemPrice', amountDescription: 'Tax', amount: -124 },
    { ...activity, transactionType: 'Refund', amountType: 'ItemWithheldTax', amount: 124 },
    { ...tx, transactionType: 'Order Payment', transactionStatus: 'Released', settlementId, amount: 2448, rawReference: { dedupKey: 'sale' } },
    { ...tx, transactionType: 'Refund', transactionStatus: 'Released', amount: -2494, rawReference: { dedupKey: 'refund' } },
    { ...tx, transactionType: 'Refund', transactionStatus: 'Deferred', amount: -2494, rawReference: { dedupKey: 'deferred' } },
  ]);
  await Fee.create([
    { ...scope, externalOrderId, orderItemId, feeType: 'SELLING_FEES', totalFeeAmount: 150, rawReference: { dedupKey: 'sale:SELLING_FEES' } },
    { ...scope, externalOrderId, orderItemId, feeType: 'SELLING_FEES', totalFeeAmount: -104, rawReference: { dedupKey: 'refund:SELLING_FEES' } },
    { ...scope, externalOrderId, feeType: 'SELLING_FEES', totalFeeAmount: -104, rawReference: { dedupKey: 'deferred:SELLING_FEES' } },
  ]);
  const refund = await Refund.create({ ...scope, externalOrderId, orderItemId, refundedAt: postedAt, externalRefundId: 'refund:REFUND', totalRefundAmount: 2598 });
  await Refund.create({ ...scope, externalOrderId, refundedAt: postedAt, externalRefundId: 'deferred:REFUND', refundType: 'SUPERSEDED', totalRefundAmount: 2494 });
  const compare = (query = {}) => service.getSettlementOrderReconciliation(String(batch._id), query, auth);
  await expect(compare()).resolves.toMatchObject({
    counts: { MATCHED: 1, NEEDS_REVIEW: 0, WAITING_TRANSACTION: 0 },
    items: [{ externalOrderId, status: 'MATCHED', transactionFee: 46, settlementFee: 46, transactionRefund: 2598, settlementRefund: 2598 }],
  });
  expect(await sumFeesByOrderItem(orderItemId)).toBe(46);
  expect(await sumRefundsByOrderItem(orderItemId)).toBe(2598);
  expect(await Fee.countDocuments(scope)).toBe(3);
  expect(await Refund.countDocuments(scope)).toBe(2);

  const detail = await service.getSettlement(String(batch._id), {}, auth);
  expect(detail.ledger.summary).toMatchObject({ lineCount: 7, netAmount: -2644 });
  expect((await getCashFlow(scope)).summaryByCurrency[0]).toMatchObject({ payoutVarianceCount: 0 });

  await Fee.updateOne({ 'rawReference.dedupKey': 'sale:SELLING_FEES' }, { $set: { totalFeeAmount: 155 } });
  await Refund.updateOne({ _id: refund._id }, { $set: { totalRefundAmount: 2698 } });
  await expect(compare({ status: 'NEEDS_REVIEW' })).resolves.toMatchObject({
    items: [{ status: 'NEEDS_REVIEW', reasons: ['FEE_MISMATCH', 'REFUND_MISMATCH'], feeDelta: 5, refundDelta: 100 }],
    pagination: { total: 1 },
    counts: { MATCHED: 0, NEEDS_REVIEW: 1, WAITING_TRANSACTION: 0 },
  });
  await expect(compare({ status: 'MATCHED' })).resolves.toMatchObject({ items: [], pagination: { total: 0 } });

  await Ledger.create({ ...activity, settlementId: 'another-payout', transactionType: 'Refund', amountType: 'ItemPrice', amountDescription: 'Principal', amount: -200 });
  await expect(compare()).resolves.toMatchObject({
    items: [{ status: 'NEEDS_REVIEW', reasons: ['AMBIGUOUS_SETTLEMENT'], transactionRefund: null }],
  });
  await expect(service.getSettlementOrderReconciliation(String(batch._id), {}, {
    scopes: [{ scopeType: 'shop', scopeId: String(new mongoose.Types.ObjectId()), permissions: ['FINANCE:READ'] }],
  })).rejects.toMatchObject({ statusCode: 404 });
});
