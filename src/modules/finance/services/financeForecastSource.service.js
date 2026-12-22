const { createHash } = require('node:crypto');
const repository = require('../repositories/financeImport.repository');
const { parseDelimitedLine, parseTransactionCsv, splitRefundKey } = require('./financeImport.parser');
const { readVerifiedLedgerSource } = require('./ledgerSourceEvidence');

// The extension produces separate Deferred and Released partitions, each capped at 5,000 rows.
const PARTITION_LIMIT = 5000;
const reports = new Map();

// Development blocks remote storage. Only use ledger evidence if it reproduces the original file byte for byte.
async function localReport(batch) {
  const lines = await repository.listForecastEvidence(batch);
  if (lines.length !== batch.processedRows) return null;
  const records = [[
    'Date', 'Transaction Status', 'Transaction type', 'Order ID', 'Product Details', 'Total product charges',
    'Total promotional rebates', 'Amazon fees', 'Other', 'Total (USD)', 'Est. Transaction Release Date', 'Deferral Reason',
  ]];
  for (const { rawReference: ref } of lines) {
    const key = ref?.sourceRowKey || ref?.importKey;
    const index = Number(/^transaction:(\d+)$/.exec(key)?.[1]) - 1;
    if (!ref?.raw || !Number.isInteger(index) || index < 1 || index > lines.length || records[index]) return null;
    records[index] = Object.values(ref.raw);
  }
  const csv = records.map(row => row.map(value => `"${String(value).replaceAll('"', '""')}"`).join(',')).join('\n');
  return createHash('sha256').update(csv).digest('hex') === batch.contentHash ? csv : null;
}

async function parseReport(batch) {
  const text = await localReport(batch) || await readVerifiedLedgerSource(batch);
  if (!text) return undefined;
  const headers = parseDelimitedLine(text.split(/\r?\n/, 1)[0]).map(value => value.toLowerCase());
  if (!['date', 'transaction status', 'transaction type', 'order id', 'total (usd)'].every(key => headers.includes(key))
    || new Set(headers).size !== headers.length) return null;

  const { rows, errors } = parseTransactionCsv(text);
  if (errors.length || rows.length !== batch.processedRows) return null;
  const result = [];
  const holds = new Set();
  let heldCount = 0;
  for (const row of rows) {
    const { transactionStatus, transactionType, postedAt, expectedReleaseAt, deferralReason, externalOrderId,
      dedupKey, totalAmount, description, sku, raw } = row;
    if (!['Deferred', 'Released'].includes(transactionStatus) || !postedAt
      || (raw['expected release date'] && !expectedReleaseAt)
      || !/^-?\d+(?:\.\d{1,2})?$/.test(raw.total) || !Number.isSafeInteger(totalAmount)) return null;
    const splitKey = splitRefundKey(row);
    if (transactionStatus === 'Deferred') {
      if (!externalOrderId || externalOrderId === '---') return null;
      if (holds.has(splitKey || dedupKey) && !row.refundConflict) return null;
      holds.add(splitKey || dedupKey);
      heldCount += 1;
    }
    result.push({
      transactionStatus, transactionType, postedAt, expectedReleaseAt, deferralReason, externalOrderId,
      dedupKey, description, sku, amount: totalAmount, splitKey, refundConflict: row.refundConflict,
      refundRow: splitKey ? row : undefined,
    });
  }
  if (!heldCount || heldCount >= PARTITION_LIMIT || result.length - heldCount >= PARTITION_LIMIT) return null;
  return result;
}

function reportKey(batch) {
  return [batch._id, batch.sourceAssetId, batch.contentHash, batch.processedRows].join(':');
}

// Cache only verified file membership. Scope, freshness and ledger evidence are re-evaluated on every request.
async function reportRows(batch) {
  const key = reportKey(batch);
  if (!reports.has(key)) {
    if (reports.size >= 32) reports.delete(reports.keys().next().value);
    reports.set(key, parseReport(batch));
  }
  const pending = reports.get(key);
  let rows;
  try {
    rows = await pending;
    return rows;
  } finally {
    if (!rows && reports.get(key) === pending) reports.delete(key);
  }
}

async function selectSource(scope, runs, through) {
  let reason;
  const tried = new Set();
  let unreadable = 0;
  for (const { window, batch } of runs) {
    if (!window.succeeded) {
      reason ||= 'SYNC_FAILED';
      continue;
    }
    if (!batch || !window.completedAt || batch.status !== 'COMPLETED' || batch.errorCount || batch.skippedRows
      || !batch.processedRows || batch.processedRows >= PARTITION_LIMIT * 2
      || batch.validRows !== batch.processedRows || window.importedCount !== batch.processedRows) {
      reason ||= 'INCOMPLETE';
      continue;
    }

    // Bound cold storage reads during an outage. A previously verified cached file can still be shown.
    if (tried.has(window.batchId)) continue;
    if (unreadable >= 2 && !reports.has(reportKey(batch))) continue;
    tried.add(window.batchId);
    const rows = await reportRows(batch);
    if (rows === undefined) unreadable += 1;
    if (!rows || rows.some(row => {
      const day = row.postedAt.toISOString().slice(0, 10);
      return day > window.dateTo || day < (row.transactionStatus === 'Deferred' ? window.deferredDateFrom : window.dateFrom);
    })) {
      reason ||= 'INVALID_FILE';
      continue;
    }
    const { batchId, completedAt, dateFrom, dateTo, deferredDateFrom } = window;
    if (dateTo < through) reason ||= 'OUTDATED';
    return {
      ...scope, status: reason ? 'STALE' : 'CURRENT', reason: reason || null,
      batchId, syncedAt: completedAt, sourceRef: batch.sourceRef, dateFrom, dateTo, deferredDateFrom, rows,
    };
  }
  return { ...scope, status: 'MISSING', reason: reason || 'NO_SOURCE', rows: [] };
}

async function listForecastSources({ shopIds, shopId, marketplaceCode, currency, now } = {}) {
  // Both the extension CSV and the existing transaction parser currently support USD only.
  if (currency && currency !== 'USD') return [];
  if (shopIds && (!shopIds.length || (shopId && !shopIds.map(String).includes(String(shopId))))) return [];
  const { extensionCommand } = require('../../integration/public');
  const coverage = await extensionCommand.getScheduledTransactionCoverage(shopId ? [shopId] : shopIds, now);
  const ids = coverage.windows.map(run => run.batchId).filter(Boolean);
  const batches = await repository.listForecastBatches(coverage.shopIds, ids);
  const byId = new Map(batches.map(batch => [String(batch._id), batch]));
  const sources = [];
  for (const id of shopId ? [String(shopId)] : coverage.shopIds) {
    const runs = coverage.windows.filter(run => run.shopId === id);
    const markets = new Set(batches.filter(batch => String(batch.shopId) === id).map(batch => batch.marketplaceCode));
    if (!markets.size) markets.add(marketplaceCode || 'US');
    for (const market of markets) {
      if (marketplaceCode && marketplaceCode !== market) continue;
      const candidates = [];
      for (const window of runs) {
        const batch = byId.get(window.batchId);
        if (batch && (String(batch.shopId) !== id || batch.marketplaceCode !== market)) continue;
        candidates.push({ window, batch });
      }
      sources.push(selectSource({ shopId: id, marketplaceCode: market, currency: 'USD' }, candidates, coverage.through));
    }
  }
  return Promise.all(sources);
}

module.exports = { listForecastSources };
