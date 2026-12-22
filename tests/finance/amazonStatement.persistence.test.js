const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const service = require('../../src/modules/finance/services/financeSettlement.service');
const Settlement = require('../../src/modules/finance/models/marketplaceSettlement.model');
const Ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const { openStatementSchema } = require('../../src/modules/finance/validators/financeSnapshot.validator');

const shopId = new mongoose.Types.ObjectId();
const scope = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', currency: 'USD' };
const writer = { tokenType: 'EXTENSION', scopes: [{ scopeId: String(shopId), scopeType: 'shop', permissions: ['FINANCE:WRITE'] }] };
const reader = { permissions: ['FINANCE:READ'] };
const list = (query = {}, auth = reader) => service.listSettlements({ includeOpen: true, ...query }, auth);
const snapshot = { startDate: '2026-12-20', currency: 'USD', beginningBalance: 0, sales: 204370,
  refunds: -1618, expenses: -71352, others: 0, payout: 131400, observedAt: new Date('2026-12-21T22:00Z') };
let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('amazon_statements'));
}, 30000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

test('only accepts valid calendar dates and signed integer cents from a scoped extension', async () => {
  const valid = { ...snapshot, startDate: '2024-12-20', observedAt: new Date('2024-12-21T22:00Z') };
  expect(openStatementSchema.validate(valid).error).toBeUndefined();
  for (const invalid of [{ startDate: '2024-02-31' }, { sales: 10.05 }, { payout: 1 }, { currency: 'EUR' }]) {
    expect(openStatementSchema.validate({ ...valid, ...invalid }).error).toBeDefined();
  }
  await expect(service.reconcileSettlement(String(shopId), { status: 'RECONCILED' }, writer)).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.saveOpenStatement(snapshot, reader)).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.saveOpenStatement(snapshot, { ...writer, scopes: [] })).rejects.toMatchObject({ statusCode: 403 });
});

test('Present is scoped, monotonic and excluded from payouts, then disappears when V2 closes it', async () => {
  await Settlement.collection.insertOne({ ...scope, settlementId: 'prior', totalAmount: 253461, netSettlementAmount: 253461,
    periodStartAt: new Date('2026-12-19T08:57:27Z'), periodEndAt: new Date('2026-12-20T12:45:22Z') });
  await service.saveOpenStatement(snapshot, writer);
  await service.saveOpenStatement({ ...snapshot, observedAt: new Date('2026-12-21T21:00Z'), sales: 204371, payout: 131401 }, writer);
  const result = await list();
  expect(result.openStatements).toMatchObject([{ shopId: String(shopId), payout: 131400, startDate: '2026-12-20' }]);
  expect(result.summaryByCurrency).toMatchObject([{ settlementCount: 1, netSettlementAmount: 253461 }]);
  expect(result.items[0].statement).toBeNull();
  const other = String(new mongoose.Types.ObjectId());
  expect((await list({ shopId: other })).openStatements).toEqual([]);
  expect((await list({}, { scopes: [{ scopeType: 'shop', scopeId: other, permissions: ['FINANCE:READ'] }] })).openStatements).toEqual([]);
  await expect(list({ shopId: other }, writer)).rejects.toMatchObject({ statusCode: 403 });
  await Settlement.collection.insertOne({ ...scope, settlementId: 'next', totalAmount: 131410,
    periodStartAt: new Date('2026-12-20T12:45:22Z'), periodEndAt: new Date('2026-12-22T10:00Z') });
  expect((await list()).openStatements).toEqual([]);
  await service.saveOpenStatement({ ...snapshot, startDate: '2026-12-22', observedAt: new Date('2026-12-22T11:00Z') }, writer);
  expect((await list()).openStatements).toMatchObject([{ startDate: '2026-12-22' }]);
});

test('restores the Amazon day and separates chargeback credits, expenses, refunds and ads from V2', async () => {
  const settlementId = 'test-chargeback';
  await Settlement.collection.insertOne({ ...scope, settlementId, totalAmount: 63423, netSettlementAmount: 63423,
    periodStartAt: new Date('2026-12-12T07:15:38Z'), periodEndAt: new Date('2026-12-17T07:15:38Z'),
    rawReference: { raw: { 'settlement-start-date': '2026-12-12 07:15:38 UTC', 'settlement-end-date': '2026-12-17 07:15:38 UTC' } } });
  const entries = [
    ['Order', 'ItemPrice', 957325], ['Order', 'ItemWithheldTax', -62338], ['Order', 'ItemFees', -69127],
    ['Refund', 'ItemPrice', -64638], ['Refund', 'ItemWithheldTax', 3933], ['Refund', 'ItemFees', 3341],
    ['ServiceFee', 'Cost of Advertising', -703010], ['Chargeback Refund', 'ItemPrice', -2393],
    ['Chargeback Refund', 'ItemWithheldTax', 208], ['Chargeback Refund', 'ItemFees', 122],
  ];
  await Ledger.collection.insertMany(entries.map(([transactionType, amountType, amount]) => ({
    ...scope, settlementId, ledgerCategory: 'SETTLEMENT_ACTIVITY', transactionType, amountType, amount,
  })));
  const result = await list({ dateBasis: 'PERIOD_END', dateFrom: new Date('2026-12-17T08:00Z'),
    dateTo: new Date('2026-12-18T07:59:59.999Z'), timeZone: 'America/Los_Angeles' });
  expect(result.items).toMatchObject([{ periodStartDate: '2026-12-12', periodEndDate: '2026-12-17',
    statement: { sales: 895109, refunds: -57364, expenses: -774322, others: 0, beginningBalance: 0, payout: 63423 } }]);
});
