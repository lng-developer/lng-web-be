const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../../src/modules/order/public', () => ({
  findItemById: jest.fn(), findByExternalIdentity: jest.fn(), listItemsByOrder: jest.fn(), transitionItemStatus: jest.fn(),
  resolveImportedRefundCase: jest.fn(), ensureOpenOrderCase: jest.fn(), findItemByFinanceIdentity: jest.fn(),
}));
jest.mock('../../src/modules/finance/services/financeForecastSource.service', () => ({ listForecastSources: jest.fn() }));
jest.mock('../../src/modules/finance/services/financeSnapshotQueue.service', () => ({
  enqueueSnapshotRecalculation: jest.fn(async () => ({ queued: true })),
}));

const orders = require('../../src/modules/order/public');
const { enqueueSnapshotRecalculation } = require('../../src/modules/finance/services/financeSnapshotQueue.service');
const { listForecastSources } = require('../../src/modules/finance/services/financeForecastSource.service');
const { parseTransactionCsv, splitRefundKey } = require('../../src/modules/finance/services/financeImport.parser');
const { importTransactions, importSettlements, listRefundReviews } = require('../../src/modules/finance/services/financeImport.service');
const { getForecast } = require('../../src/modules/finance/services/financeForecast.service');
const { resolve, preview, history } = require('../../src/modules/finance/services/financeRefundConflict.service');
const repo = require('../../src/modules/finance/repositories/financeImport.repository');
const Ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const Fee = require('../../src/modules/finance/models/marketplaceFeeLine.model');
const Refund = require('../../src/modules/finance/models/refundRecord.model');
const Conflict = require('../../src/modules/finance/models/financeRefundConflict.model');

const id = () => String(new mongoose.Types.ObjectId());
const auth = { accountId: id(), permissions: ['FINANCE:WRITE'] };
const csv = [
  'Date,Transaction Status,Transaction type,Order ID,Product Details,Total product charges,Total promotional rebates,Amazon fees,Other,Total (USD),Est. Transaction Release Date,Deferral Reason',
  ...Array(2).fill('12/21/2026,Deferred,Refund,ORDER-X,Product,-23.80,0,2.34,-5.45,-26.91,12/23/2026,Policy'),
].join('\n');
const { rows } = parseTransactionCsv(csv);
const itemIds = [id(), id()];
const orderId = id();
const scope = { shopId: id(), salesChannelCode: 'AMAZON', marketplaceCode: 'US', currency: 'USD' };
const source = { ...scope, batchId: id(), status: 'CURRENT', sourceRef: 'orders.csv',
  rows: rows.map(row => ({ ...row, splitKey: splitRefundKey(row), amount: row.totalAmount, refundRow: row })) };
const ctx = { ...scope, importBatchId: source.batchId, sourceRef: source.sourceRef, dryRun: false };
const forecast = () => getForecast({ bucket: 'CONFLICT', groupBy: 'ORDER' }, auth);
let db;
let input;

beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
  await Promise.all([Ledger.init(), Refund.init(), Fee.init(), Conflict.init()]);
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await db.stop();
});
beforeEach(async () => {
  jest.clearAllMocks();
  await Promise.all([Ledger, Refund, Fee, Conflict].map(model => model.deleteMany({})));
  orders.findByExternalIdentity.mockResolvedValue({ _id: orderId });
  orders.listItemsByOrder.mockResolvedValue(itemIds.map((_id, index) => ({
    _id, orderId, externalItemId: 'ITEM-' + index, status: 'SHIPPED',
    price: { currency: 'USD', itemPriceAmount: 2380, shippingPriceAmount: 545, itemTaxAmount: 244, shippingTaxAmount: 56 },
  })));
  listForecastSources.mockResolvedValue([source]);
  const [row] = (await forecast()).items;
  expect(row.canResolveRefund).toBe(true);
  input = { shopId: scope.shopId, marketplaceCode: 'US', batchId: source.batchId, conflictId: row.refundConflictId,
    revision: 0, decision: 'SEPARATE', note: 'Verified on marketplace', itemIds };
});

test('preview is scoped, rejects stale evidence and never stores a dry run', async () => {
  expect(await preview(input, auth)).toMatchObject({ gross: 2925, net: -2691, feeCredit: 234, items: [{ id: itemIds[0] }, { id: itemIds[1] }] });
  await expect(resolve(input, { permissions: ['FINANCE:READ'] })).rejects.toMatchObject({ statusCode: 403 });
  await expect(resolve({ ...input, batchId: id() }, auth)).rejects.toMatchObject({ statusCode: 409 });
  await expect(resolve({ ...input, itemIds: [itemIds[0], itemIds[0]] }, auth)).rejects.toMatchObject({ statusCode: 409 });
  await importTransactions(csv, { ...ctx, dryRun: true }, auth);
  expect(await Conflict.countDocuments()).toBe(0);
});

test.each(['SEPARATE', 'DUPLICATE'])('posts %s once, replaces legacy lines, preserves history on replay', async decision => {
  const one = csv.split('\n').slice(0, 2).join('\n');
  await importTransactions(one, ctx, auth);
  expect(await Refund.countDocuments()).toBe(1);
  await resolve({ ...input, decision: 'PENDING', itemIds: [] }, auth);
  expect(await orders.transitionItemStatus).not.toHaveBeenCalled();
  await expect(resolve(input, auth)).rejects.toMatchObject({ statusCode: 409 });
  const selected = decision === 'SEPARATE' ? itemIds : itemIds.slice(1);
  const request = { ...input, decision, itemIds: selected, revision: 1 };
  const results = await Promise.allSettled([resolve(request, auth), resolve(request, auth)]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(r => r.status === 'rejected').reason.statusCode).toBe(409);
  expect(await history({}, auth)).toMatchObject([{ decision, revision: 2, history: [{ decision: 'PENDING' }, { decision, itemIds: selected }] }]);
  expect(await history({}, { scopes: [] })).toEqual([]);
  expect((await importTransactions(csv, ctx, auth)).upserted.refundRecords).toBe(0);
  expect((await importTransactions(one, ctx, auth)).upserted.refundRecords).toBe(0);
  for (const model of [Ledger, Refund, Fee]) expect(await model.countDocuments()).toBe(selected.length);
  for (const itemId of itemIds) {
    expect(await repo.sumRefundsByOrderItem(itemId)).toBe(selected.includes(itemId) ? 2925 : null);
    expect(await repo.sumFeesByOrderItem(itemId)).toBe(selected.includes(itemId) ? -234 : null);
  }
  orders.findItemById.mockResolvedValue({ orderId, status: 'REFUNDED',
    price: { itemPriceAmount: 2380, shippingPriceAmount: 545, itemTaxAmount: 244, shippingTaxAmount: 56 } });
  const reviews = await listRefundReviews({}, auth);
  expect(reviews).toHaveLength(selected.length);
  expect(reviews.every(entry => entry.reviewStatus === 'EXACT_FULL' && !entry.canConfirmRefund)).toBe(true);
  expect(enqueueSnapshotRecalculation).toHaveBeenCalledTimes(2);
  expect(orders.resolveImportedRefundCase).toHaveBeenCalledTimes(1);
  expect(orders.transitionItemStatus).toHaveBeenCalledWith(selected[0], 'REFUNDED',
    expect.objectContaining({ financeSchedulesSnapshots: true, session: expect.anything() }));
  expect((await forecast()).summaryByCurrency[0]).toMatchObject({
    conflict: { count: 0 }, deferred: { count: selected.length, amount: -2691 * selected.length },
  });
  if (decision === 'DUPLICATE') {
    const [single] = parseTransactionCsv(one).rows;
    listForecastSources.mockResolvedValueOnce([{ ...source, rows: [
      { ...single, splitKey: splitRefundKey(single), amount: single.totalAmount, refundRow: single },
    ] }]);
    expect((await forecast()).summaryByCurrency[0]).toMatchObject({ conflict: { count: 0 }, deferred: { count: 1 } });
  }
  const released = (decision === 'DUPLICATE' ? one : csv).replaceAll('Deferred', 'Released');
  await importTransactions(released, ctx, auth);
  await importTransactions(csv, ctx, auth);
  expect(await Ledger.countDocuments({ transactionStatus: 'Released' })).toBe(selected.length);
  expect((await forecast()).summaryByCurrency[0]).toMatchObject({ conflict: { count: 0 }, deferred: { count: 0 } });
});

test('manual review and resolution require a human account', async () => {
  const machine = { tokenType: 'EXTENSION', accountId: null, scopes: [
    { scopeType: 'shop', scopeId: scope.shopId, permissions: ['FINANCE:WRITE'] },
  ] };
  await expect(preview(input, machine)).rejects.toMatchObject({ statusCode: 403 });
  await expect(resolve(input, machine)).rejects.toMatchObject({ statusCode: 403 });
  const result = await getForecast({ bucket: 'CONFLICT' }, machine);
  expect(result.items.some(row => row.canResolveRefund)).toBe(false);
  expect(await Conflict.countDocuments()).toBe(0);
});

test.each([true, false])('a replay never suppresses a different refund on the same order (original first: %s)', async originalFirst => {
  await resolve({ ...input, decision: 'DUPLICATE', itemIds: [itemIds[0]] }, auth);
  const [header, original] = csv.split('\n');
  const other = original.replace('-23.80', '-22.80').replace('-26.91', '-25.91');
  const data = [header, ...(originalFirst ? [original, other] : [other, original])].join('\n');
  const result = await importTransactions(data, ctx, auth);
  expect(result.refundReviewRows).toEqual([originalFirst ? 'transaction:3' : 'transaction:2']);
  expect(await Refund.countDocuments()).toBe(1);
});

test('a conflict remains reviewable when the current report moves it to Released', async () => {
  listForecastSources.mockResolvedValue([{ ...source, rows: source.rows.map(row => ({
    ...row, transactionStatus: 'Released', refundRow: { ...row.refundRow, transactionStatus: 'Released' },
  })) }]);
  const review = await forecast();
  expect(review.items).toMatchObject([{ canResolveRefund: true, refundConflictId: input.conflictId }]);
  expect((await getForecast({ bucket: 'DEFERRED' }, auth)).items).toEqual([]);
});

test('a failed order operation rolls back the entire decision and all postings', async () => {
  orders.resolveImportedRefundCase.mockRejectedValueOnce(new Error('case changed'));
  await expect(resolve(input, auth)).rejects.toThrow('case changed');
  for (const model of [Ledger, Refund, Fee, Conflict]) expect(await model.countDocuments()).toBe(0);
  expect(enqueueSnapshotRecalculation).not.toHaveBeenCalled();
});

test('settlement requires both distinct items with matching signed components and removes settled holds', async () => {
  await importTransactions(csv, ctx, auth);
  const lines = ['settlement-id,settlement-start-date,settlement-end-date,transaction-type,order-id,order-item-code,amount-type,amount-description,amount,posted-date'];
  const add = index => {
    for (const part of ['ItemPrice,Principal,-23.80', 'ItemPrice,Shipping,-5.45', 'ItemFees,Commission,2.34']) {
      lines.push('S1,,,Refund,ORDER-X,ITEM-' + index + ',' + part + ',12/22/2026');
    }
  };
  const run = () => {
    const text = lines.join('\n').replaceAll(',', '\t');
    const contentHash = require('node:crypto').createHash('sha256').update(text).digest('hex');
    return importSettlements(text, { ...ctx, importBatchId: id() }, auth, undefined, { contentHash });
  };
  add(0);
  await run();
  expect((await history({}, auth))[0].decision).toBe('PENDING');
  add(1);
  const last = lines.pop();
  lines.push(last.replace('2.34', '2.33'));
  await run();
  expect((await history({}, auth))[0].decision).toBe('PENDING');
  lines[lines.length - 1] = last;
  expect((await run()).errors).toEqual([]);
  expect(await history({}, auth)).toMatchObject([{ decision: 'SEPARATE', history: [{ source: 'SETTLEMENT', settlementId: 'S1' }] }]);
  expect((await forecast()).summaryByCurrency[0]).toMatchObject({ conflict: { count: 0 }, deferred: { count: 0 } });
  await run();
  expect(await Refund.countDocuments()).toBe(2);
});
