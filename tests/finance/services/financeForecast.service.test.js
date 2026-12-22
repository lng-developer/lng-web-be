jest.mock('../../../src/modules/finance/services/financeForecastSource.service', () => ({ listForecastSources: jest.fn() }));
jest.mock('../../../src/modules/finance/repositories/financeForecast.repository', () => ({
  listTransactions: jest.fn(), listReviewEvidence: jest.fn(),
}));

const { getForecast } = require('../../../src/modules/finance/services/financeForecast.service');
const { listForecastSources } = require('../../../src/modules/finance/services/financeForecastSource.service');
const repo = require('../../../src/modules/finance/repositories/financeForecast.repository');

const now = new Date('2026-12-21T02:40:00Z');
const auth = { permissions: ['FINANCE:READ'] };
const scope = { shopId: 'shop1', marketplaceCode: 'US', currency: 'USD' };
const forecast = query => getForecast(query, auth, now);

function transaction(key, overrides = {}) {
  return {
    dedupKey: key, transactionType: 'Order Payment', externalOrderId: key, transactionStatus: 'Deferred',
    postedAt: '2026-12-02T00:00:00Z', expectedReleaseAt: '2026-12-20T17:00:00Z', amount: 100, ...overrides,
  };
}

function ledger(key, overrides = {}) {
  return transaction(key, {
    _id: key, sourceRef: 'old.csv', importBatchId: 'prior', rawReference: { dedupKey: key },
    dedupKey: undefined, ...overrides,
  });
}

function source(rows, overrides = {}) {
  return {
    ...scope, status: 'CURRENT', sourceRef: 'new.csv', batchId: 'latest', syncedAt: now,
    dateTo: '2026-12-20', deferredDateFrom: '2026-11-21', rows, ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  repo.listTransactions.mockResolvedValue({ deferred: [], released: [] });
  repo.listReviewEvidence.mockResolvedValue({ settlements: [], batches: [] });
});

test('buckets calendar days, includes negative refunds once and keeps posted-date filters out of the forecast', async () => {
  const offsets = [-1, 0, 6, 7, 13, 14, 29, 30, null];
  const rows = offsets.map((offset, i) => transaction(String(i), {
    expectedReleaseAt: offset === null ? null : new Date(Date.UTC(2026, 11, 20 + offset, 12)),
    ...(offset === 0 && { transactionType: 'Refund', amount: -20 }),
  }));
  listForecastSources.mockResolvedValue([source([...rows, transaction('x', { transactionStatus: 'Released' })])]);
  const response = await forecast({ dateFrom: '2026-12-14', bucket: 'DAYS_14' });
  expect(response.asOfDate).toBe('2026-12-20');
  expect(response.summaryByCurrency[0]).toMatchObject({
    deferred: { amount: 780, count: 9 }, days7: { amount: 80, count: 2 },
    days14: { amount: 280, count: 4 }, days30: { amount: 480, count: 6 },
    later: { amount: 100, count: 1 }, overdue: { amount: 100, count: 1 }, unscheduled: { count: 1 },
  });
  expect(response.items).toHaveLength(4);
  expect(response.daily).toHaveLength(7);
  expect(response.daily).toContainEqual({ date: '2026-12-20', amount: -20, count: 1, orderCount: 1, currency: 'USD' });
  expect((await forecast({ releaseDate: '2026-12-20' })).items).toEqual([expect.objectContaining({ amount: -20 })]);
  expect((await forecast({ timeZone: 'Asia/Ho_Chi_Minh' })).asOfDate).toBe('2026-12-21');
});

test('reconciles only stable identities and keeps missing, expired and outside-window cases distinct', async () => {
  const rows = [
    transaction('back'), transaction('closed', { transactionStatus: 'Released' }),
    transaction('expired', { expectedReleaseAt: '2026-12-19T10:00:00Z' }),
  ];
  listForecastSources.mockResolvedValue([source(rows)]);
  const deferred = [ledger('back'), ledger('closed'), ledger('missing'), ledger('old', { postedAt: '2026-10-17' }),
    ledger('no-evidence', { expectedReleaseAt: null }), ledger('after', { postedAt: '2026-12-21' }),
    ledger('ambiguous'), ledger('possible')];
  const candidate = (id, externalOrderId) => ledger(id, { transactionStatus: 'Released', externalOrderId });
  repo.listTransactions.mockResolvedValue({ deferred, released: [
    candidate('r1', 'possible'), candidate('r2', 'ambiguous'), candidate('r3', 'ambiguous'),
    candidate('earlier', 'old'),
  ].map(r => r._id === 'earlier' ? { ...r, postedAt: '2026-10-01' } : r) });
  repo.listReviewEvidence.mockResolvedValue({
    batches: [{ _id: 'prior', finishedAt: '2026-12-20' }],
    settlements: [{ externalOrderId: 'no-evidence', settlementId: '123' }],
  });
  const res = await forecast({ bucket: 'REVIEW' });
  expect(res.summaryByCurrency[0]).toMatchObject({ deferred: { count: 2 }, review: { count: 6 }, overdue: { count: 1 } });
  expect(res.items.map(r => r.reason).sort()).toEqual([
    'AFTER_WINDOW', 'AMBIGUOUS_RELEASE', 'MISSING_IN_WINDOW', 'MISSING_IN_WINDOW', 'OUTSIDE_WINDOW', 'POSSIBLE_RELEASE',
  ]);
  expect(res.items.find(r => r.externalOrderId === 'no-evidence')).toMatchObject({
    settlementIds: ['123'], lastSeenAt: '2026-12-20', sourceRef: 'old.csv', reason: 'MISSING_IN_WINDOW',
  });
  const filtered = await forecast({ bucket: 'REVIEW', reason: 'AMBIGUOUS_RELEASE' });
  expect(filtered.items).toHaveLength(1);
  expect(filtered.items[0].releasedCandidates).toHaveLength(2);
  expect(JSON.stringify(filtered)).not.toMatch(/rawReference|dedupKey/);
});

test('a single fuzzy release never closes two holds, and duplicate file identities cannot inflate the schedule', async () => {
  const held = transaction('dup');
  listForecastSources.mockResolvedValue([source([held, held, transaction('both'),
    transaction('both', { transactionStatus: 'Released' })])]);
  repo.listTransactions.mockResolvedValue({
    deferred: ['a', 'b'].map(key => ledger(key, { externalOrderId: 'same' })),
    released: [ledger('r', { externalOrderId: 'same', transactionStatus: 'Released' })],
  });
  const res = await forecast({ bucket: 'REVIEW' });
  expect(res.items.map(r => r.reason).sort()).toEqual([
    'AMBIGUOUS_RELEASE', 'AMBIGUOUS_RELEASE', 'CONFLICT', 'CONFLICT', 'CONFLICT',
  ]);
  expect(res.summaryByCurrency[0]).toMatchObject({ days30: { count: 0 }, conflict: { count: 3 } });
  expect(res.daily).toEqual([]);
});

test('conflicting ledger amounts and repeated Released keys require review without changing a cached source', async () => {
  const closed = transaction('double', { transactionStatus: 'Released' });
  const rows = Object.freeze([transaction('same'), transaction('changed'), closed, closed].map(Object.freeze));
  listForecastSources.mockResolvedValue([Object.freeze(source(rows))]);
  repo.listTransactions.mockResolvedValue({
    deferred: [ledger('changed', { amount: 90 }), ledger('double')],
    released: [ledger('same', { transactionStatus: 'Released', amount: 110 })],
  });
  const res = await forecast({ bucket: 'REVIEW' });
  expect(res.summaryByCurrency[0]).toMatchObject({
    deferred: { count: 2, amount: 200 }, days30: { count: 0 }, conflict: { count: 2 }, review: { count: 3 },
  });
  expect(res.items.find(row => row.externalOrderId === 'double').reason).toBe('AMBIGUOUS_RELEASE');
  expect(res.items.find(row => row.externalOrderId === 'same').releasedCandidates[0].amount).toBe(110);
  expect(await forecast({ bucket: 'REVIEW' })).toEqual(res);
});

test('preserves distinct split refunds, order groups and pagination, even when shops share an order number', async () => {
  const rows = [-10, -20].map(amount => transaction('refund', {
    externalOrderId: 'Order-42', amount, splitKey: 'key' + amount, transactionType: 'Refund',
  }));
  listForecastSources.mockResolvedValue([source(rows), source(rows, { shopId: 'shop2', batchId: 'second' })]);
  repo.listTransactions.mockResolvedValue({
    deferred: rows.map((row, i) => ledger(i ? row.splitKey : row.dedupKey, {
      transactionType: row.transactionType, externalOrderId: row.externalOrderId, amount: row.amount,
    })),
    released: [],
  });
  const res = await forecast({ groupBy: 'ORDER', externalOrderId: 'order-4', limit: 1, page: 2 });
  expect(res.summaryByCurrency[0].days7).toEqual({ amount: -60, count: 4 });
  expect(res.daily).toEqual([expect.objectContaining({ amount: -60, count: 4, orderCount: 2 })]);
  expect(res.summaryByCurrency[0].review.count).toBe(0);
  expect(res.pagination).toMatchObject({ total: 2, page: 2, totalPages: 2 });
  expect(res.items[0].children.map(r => r.amount)).toEqual([-10, -20]);
  expect(res.items[0].amount).toBe(-30);
});

test('counts each order once per release day and keeps unassigned transactions only in net and Tx count', async () => {
  listForecastSources.mockResolvedValue([source([
    transaction('first', { externalOrderId: 'A' }),
    transaction('later', { externalOrderId: 'A', expectedReleaseAt: '2026-12-21T17:00:00Z' }),
    transaction('unassigned', { externalOrderId: '---' }),
  ])]);
  expect((await forecast()).daily).toEqual([
    { date: '2026-12-20', currency: 'USD', amount: 200, count: 2, orderCount: 1 },
    { date: '2026-12-21', currency: 'USD', amount: 100, count: 1, orderCount: 1 },
  ]);
});

test('excludes stale and missing shops from company totals, scopes drill-down, and separates currencies', async () => {
  const rows = [transaction('line')];
  listForecastSources.mockResolvedValue([
    source(rows), source(rows, { shopId: 'shop2', status: 'STALE', reason: 'SYNC_FAILED' }),
    source([], { shopId: 'shop3', status: 'MISSING' }), source(rows, { shopId: 'shop4', currency: 'CAD' }),
  ]);
  const res = await forecast({});
  expect(res.shops).toHaveLength(4);
  expect(res.summaryByCurrency.map(s => [s.currency, s.deferred.amount])).toEqual([['USD', 100], ['CAD', 100]]);
  expect(res.shops[1]).toMatchObject({ sourceReason: 'SYNC_FAILED', deferred: { amount: 100 } });
  expect((await forecast({ shopId: 'shop2' })).items).toHaveLength(1);
  expect((await forecast({ shopId: 'shop3' })).summaryByCurrency).toEqual([]);
  const limited = { scopes: [{ scopeType: 'shop', scopeId: 'shop1', permissions: ['FINANCE:READ'] }] };
  expect((await getForecast({}, limited, now)).shops.map(s => s.shopId)).toEqual(['shop1']);
  expect(listForecastSources).toHaveBeenLastCalledWith(expect.objectContaining({ shopIds: ['shop1'] }));
  await expect(getForecast({ shopId: 'shop2' }, limited, now)).rejects.toMatchObject({ statusCode: 403 });
  await expect(getForecast({}, {}, now)).rejects.toMatchObject({ statusCode: 403 });
});
