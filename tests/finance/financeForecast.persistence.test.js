const mongoose = require('mongoose');
const { createHash } = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Command = require('../../src/modules/integration/extensionCommand/models/extensionCommand.model');
const Batch = require('../../src/modules/finance/models/financeImportBatch.model');
const Ledger = require('../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const { parseTransactionCsv } = require('../../src/modules/finance/services/financeImport.parser');
const { listForecastSources } = require('../../src/modules/finance/services/financeForecastSource.service');
const { getForecast } = require('../../src/modules/finance/services/financeForecast.service');
const { readVerifiedLedgerSource } = require('../../src/modules/finance/services/ledgerSourceEvidence');

jest.mock('../../src/modules/finance/services/ledgerSourceEvidence', () => ({
  ...jest.requireActual('../../src/modules/finance/services/ledgerSourceEvidence'),
  readVerifiedLedgerSource: jest.fn(),
}));

const id = () => new mongoose.Types.ObjectId();
const scope = { shopId: id(), marketplaceCode: 'US', salesChannelCode: 'AMAZON' };
const now = new Date('2026-12-21T02:40:00Z');
const auth = { scopes: [{ scopeType: 'shop', scopeId: String(scope.shopId), permissions: ['FINANCE:READ'] }] };
const header = ['Date', 'Transaction Status', 'Transaction type', 'Order ID', 'Product Details', 'Total product charges',
  'Total promotional rebates', 'Amazon fees', 'Other', 'Total (USD)', 'Est. Transaction Release Date', 'Deferral Reason'];

function csv(rows) {
  return [header, ...rows].map(row => row.map(cell => `"${cell}"`).join(',')).join('\n');
}

function payment(index, amount, date, status = 'Deferred') {
  return [status === 'Deferred' ? '12/1/2026' : '12/19/2026', status, amount < 0 ? 'Refund' : 'Order Payment',
    `ORDER-${index}`, 'Test', amount / 100, 0, 0, 0, (amount / 100).toFixed(2), date, date ? 'Delivery Date Policy' : ''];
}

async function addRun(shopId, text, overrides = {}) {
  const { rows } = parseTransactionCsv(text);
  const batch = await Batch.create({
    ...scope, shopId, sourceType: 'TRANSACTIONS', sourceAssetId: id(), status: 'COMPLETED', dryRun: false,
    originalFilename: 'same.csv', sourceRef: 'same.csv', contentHash: createHash('sha256').update(text).digest('hex'),
    validRows: rows.length, processedRows: rows.length, finishedAt: now,
  });
  await Command.create({
    shopId, agentId: id(), type: 'IMPORT_TRANSACTIONS', origin: 'SCHEDULE', status: 'SUCCEEDED',
    dateFrom: '2026-12-18', dateTo: '2026-12-20', deferredDateFrom: '2026-11-21',
    completedAt: now, importJobId: batch._id, result: { importedCount: rows.length }, ...overrides,
  });
  return batch;
}

let db;
beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri('release_forecast_test'));
  await Promise.all([Ledger.init(), Batch.init(), Command.init()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await db.stop();
});

test('replays a signed 1,620-line scheduled report with 43 unresolved holds, independent of history dates', async () => {
  const rows = [];
  function add(count, cents, date) {
    const base = Math.trunc(cents / count);
    for (let i = 0; i < count; i += 1) rows.push(payment(rows.length, i ? base : cents - base * (count - 1), date));
  }
  add(780, 3080370 + 100627, '2026-12-21T20:00:00Z');
  add(25, -100627, '2026-12-22T20:00:00Z');
  add(4, 18859, '2026-12-27T12:00:00Z');
  add(584, 2567255 - 18859, '2026-12-30T12:00:00Z');
  add(87, 414980, '2027-01-10T12:00:00Z');
  const released = [...Array(130).fill(4000), 13379, ...Array(8).fill(-4000), -6617];
  released.forEach((amount, i) => rows.push(payment(i + 2000, amount, '', 'Released')));
  const text = csv(rows);
  const batch = await addRun(scope.shopId, text);
  const ledger = parseTransactionCsv(text).rows.map(row => ({
    ...scope, ledgerCategory: 'TRANSACTION', transactionStatus: row.transactionStatus,
    externalOrderId: row.externalOrderId, transactionType: row.transactionType, postedAt: row.postedAt,
    amount: row.totalAmount, expectedReleaseAt: row.expectedReleaseAt, importBatchId: batch._id,
    rawReference: { sourceRowKey: row.importKey, dedupKey: row.dedupKey, raw: row.raw },
  }));
  const oldAmounts = [...Array(11).fill(-3800), -4269, ...Array(27).fill(3700), 4813, 5368, 2848, 3383];
  for (const [i, amount] of oldAmounts.entries()) {
    const old = {
      ...scope, ledgerCategory: 'TRANSACTION', transactionStatus: 'Deferred', externalOrderId: `OLD-${i}`,
      postedAt: new Date(i < 40 ? '2026-10-25' : '2026-12-03'), transactionType: i < 12 ? 'Refund' : 'Order Payment',
      amount,
      expectedReleaseAt: i < 40 ? null : new Date('2026-12-19T20:00:00Z'),
      rawReference: { dedupKey: `legacy-${i}` },
    };
    ledger.push(old);
    if (i < 40) {
      for (let j = 0; j < (i < 6 ? 2 : 1); j += 1) {
        ledger.push({ ...old, transactionStatus: 'Released', postedAt: new Date('2026-11-10'),
          rawReference: { dedupKey: `other-${i}-${j}` } });
      }
      ledger.push({ ...scope, ledgerCategory: 'SETTLEMENT_ACTIVITY', externalOrderId: old.externalOrderId, settlementId: 'S1' });
    }
  }
  await Ledger.insertMany(ledger);
  await addRun(id(), text);
  const forecast = query => getForecast(query, auth, now);
  const page = await forecast({ bucket: 'REVIEW', limit: 100 });
  expect(page.shops).toHaveLength(1);
  expect(page.shops[0]).toMatchObject({
    status: 'CURRENT', batchId: String(batch._id), deferred: { count: 1480, amount: 6062605 },
    days7: { count: 805, amount: 3080370 }, days14: { count: 1393, amount: 5647625 },
    days30: { count: 1480, amount: 6062605 }, review: { count: 43, amount: 70243 },
  });
  expect(page.items).toHaveLength(43);
  expect(page.items.filter(r => r.reason === 'AMBIGUOUS_RELEASE')).toHaveLength(6);
  expect(page.items.filter(r => r.reason === 'POSSIBLE_RELEASE')).toHaveLength(34);
  expect(page.items.filter(r => r.reason === 'MISSING_IN_WINDOW')).toHaveLength(3);
  expect(page.items.filter(r => r.settlementIds.includes('S1'))).toHaveLength(40);
  expect((await forecast({ timeZone: 'Asia/Ho_Chi_Minh' })).summaryByCurrency[0].days7)
    .toEqual({ count: 809, amount: 3099229 });
  expect((await forecast({ releaseDate: '2026-12-22' })).pagination.total).toBe(25);
  expect(await Ledger.countDocuments({ transactionStatus: 'Deferred' })).toBe(1523);
  expect(readVerifiedLedgerSource).not.toHaveBeenCalled();
}, 30000);

test('same filename, manual upload and short backfill do not supersede a complete scheduled file', async () => {
  const shopId = id();
  const text = csv([payment(1, 4500, ''), payment(2, -1000, '2026-12-23T13:00:00Z')]);
  const batch = await addRun(shopId, text);
  const later = new Date(now.getTime() + 500);
  await addRun(shopId, csv([payment(3, 9000, '')]), { origin: 'WEB', completedAt: later });
  await addRun(shopId, csv([payment(3, 9000, '')]), { deferredDateFrom: null, completedAt: later });
  readVerifiedLedgerSource.mockResolvedValueOnce(text);
  const query = { shopId: String(shopId) };
  const page = await getForecast(query, { system: true }, later);
  expect(page.shops[0]).toMatchObject({
    status: 'CURRENT', batchId: String(batch._id), deferred: { amount: 3500, count: 2 },
    unscheduled: { amount: 4500, count: 1 }, days7: { amount: -1000, count: 1 },
  });
  expect((await getForecast(query, { system: true }, later)).shops).toEqual(page.shops);
  expect(readVerifiedLedgerSource).toHaveBeenCalledTimes(1);
  await expect(getForecast(query, auth, later)).rejects.toMatchObject({ statusCode: 403 });
});

test.each([
  ['failed sync', { status: 'FAILED' }, 'SYNC_FAILED'],
  ['count mismatch', { result: { importedCount: 5 } }, 'INCOMPLETE'],
  ['missing link', { importJobId: null }, 'INCOMPLETE'],
  ['released only', {}, 'INVALID_FILE'],
])('retains previous good snapshot on %s and labels it stale', async (_, patch, reason) => {
  const shopId = id();
  const old = csv([payment(10, 3000, '2026-12-24T00:00:00Z')]);
  const batch = await addRun(shopId, old, {
    dateFrom: '2026-12-17', dateTo: '2026-12-19', deferredDateFrom: '2026-11-20',
  });
  const latest = csv([payment(10, 3000, '', 'Released')]);
  await addRun(shopId, latest, patch);
  readVerifiedLedgerSource.mockImplementation(async item => String(item._id) === String(batch._id) ? old : latest);
  const params = { shopIds: [String(shopId)], now };
  const [source] = await listForecastSources(params);
  expect(source).toMatchObject({ status: 'STALE', reason, dateTo: '2026-12-19', batchId: String(batch._id) });
  expect(source.rows).toHaveLength(1);
});

test('keeps both matching refunds out of the forecast even with a collapsed ledger row', async () => {
  const shopId = id();
  const date = '2026-12-23T07:59:59Z';
  const refund = payment(72, -2691, date);
  refund[5] = '-23.80';
  refund[7] = '2.34';
  refund[8] = '-5.45';
  const text = csv([refund, refund, payment(72, 5244, date)]);
  const batch = await addRun(shopId, text);
  const [first] = parseTransactionCsv(text).rows;
  await Ledger.create({
    ...scope, shopId, ledgerCategory: 'TRANSACTION', transactionStatus: 'Deferred', amount: -2691,
    transactionType: 'Refund', externalOrderId: first.externalOrderId, postedAt: first.postedAt,
    rawReference: { dedupKey: first.dedupKey },
  });
  readVerifiedLedgerSource.mockResolvedValue(text);
  const user = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['FINANCE:READ'] }] };
  const data = await getForecast({ bucket: 'CONFLICT' }, user, now);
  expect(data.shops[0]).toMatchObject({ status: 'CURRENT', batchId: String(batch._id), sourceReason: null });
  expect(data.summaryByCurrency[0]).toMatchObject({
    deferred: { count: 1, amount: 5244 }, conflict: { count: 2, amount: -5382 },
    review: { count: 2, amount: -5382 }, days7: { count: 1, amount: 5244 },
  });
  expect(data.daily).toEqual([expect.objectContaining({ count: 1, amount: 5244 })]);
  expect(data.items.map(row => row.amount)).toEqual([-2691, -2691]);
  expect(new Set(data.items.map(row => row.id)).size).toBe(2);
  expect((await getForecast({}, user, now)).items.map(row => row.amount)).toEqual([5244]);
});

test('a duplicate hold or a capped partition cannot replace the last valid snapshot', async () => {
  const shopId = id();
  const duplicate = csv([payment(1, 100, ''), payment(1, 100, '')]);
  const capped = csv(Array.from({ length: 5000 }, (_, i) => payment(i, 100, '')));
  const previous = csv([payment(10, 3000, '2026-12-24T00:00:00Z')]);
  const good = await addRun(shopId, previous, {
    dateFrom: '2026-12-17', dateTo: '2026-12-19', deferredDateFrom: '2026-11-20',
  });
  const first = await addRun(shopId, duplicate);
  await addRun(shopId, capped);
  readVerifiedLedgerSource.mockImplementation(async batch => {
    if (String(batch._id) === String(good._id)) return previous;
    return String(batch._id) === String(first._id) ? duplicate : capped;
  });
  const [source] = await listForecastSources({ shopId: String(shopId), now });
  expect(source).toMatchObject({ status: 'STALE', batchId: String(good._id), reason: 'INVALID_FILE' });
});

test.each([
  ['wrong currency', text => text.replace('Total (USD)', 'Total (EUR)')],
  ['missing status', text => text.replace('Transaction Status', 'Not a status')],
  ['invalid amount', text => text.replace('30.00', 'broken')],
  ['date outside range', text => text.replace('12/1/2026', '10/1/2026')],
  ['incomplete data', () => null],
])('does not publish a zero or an unverified forecast for %s', async (_, change) => {
  const shopId = id();
  const sample = csv([payment(1, 3000, '2026-12-24T00:00:00Z')]);
  await addRun(shopId, sample);
  readVerifiedLedgerSource.mockResolvedValueOnce(change(sample));
  const data = await getForecast({ shopId: String(shopId) }, { system: true }, now);
  expect(data.shops[0]).toMatchObject({ status: 'MISSING', sourceReason: 'INVALID_FILE' });
  expect(data.summaryByCurrency).toEqual([]);
  expect(data.items).toEqual([]);
});

test('cannot link another shop’s file or query through an empty scope', async () => {
  const shopId = id();
  const text = csv([payment(1, 1000, '2026-12-22T00:00:00Z')]);
  const foreign = await addRun(id(), text);
  await addRun(shopId, text, { importJobId: foreign._id });
  const [source] = await listForecastSources({ shopId: String(shopId), now });
  expect(source).toMatchObject({ status: 'MISSING', rows: [] });
  expect(await listForecastSources({ shopIds: [], now })).toEqual([]);
});
