const { reportDateKey } = require('../../../shared/utils/reportTimeZone');
const { isPostedDateOnly } = require('../importDates');
const repository = require('../repositories/financeForecast.repository');

function identity(row) {
  return row.splitKey || row.dedupKey || row.rawReference?.dedupKey;
}

function matchKey(row) {
  return JSON.stringify([row.externalOrderId, row.transactionType?.trim().toUpperCase(), row.amount]);
}

function isCandidate(held, released) {
  return held.externalOrderId && held.externalOrderId !== '---' && held.postedAt && released.postedAt
    && new Date(released.postedAt) >= new Date(held.postedAt);
}

function reviewReason(row, source, candidates, shared) {
  if (candidates.length > 1 || (candidates.length && shared)) return 'AMBIGUOUS_RELEASE';
  if (candidates.length) return 'POSSIBLE_RELEASE';
  if (!row.postedAt) return 'OUTSIDE_WINDOW';
  // The extension uses Vietnam calendar days, regardless of the display time zone.
  const posted = isPostedDateOnly(row.rawReference)
    ? new Date(row.postedAt).toISOString().slice(0, 10)
    : reportDateKey(row.postedAt, 'Asia/Ho_Chi_Minh');
  if (posted < source.deferredDateFrom) return 'OUTSIDE_WINDOW';
  return posted > source.dateTo ? 'AFTER_WINDOW' : 'MISSING_IN_WINDOW';
}

function releaseBucket(date, today) {
  if (!date) return 'UNSCHEDULED';
  const days = (Date.parse(date) - Date.parse(today)) / 86400000;
  if (days < 0) return 'OVERDUE';
  if (days < 7) return 'WEEK_1';
  if (days < 14) return 'WEEK_2';
  return days < 30 ? 'DAYS_15_TO_30' : 'LATER';
}

async function reconcileForecast(source, timeZone, today) {
  const { deferred, released } = await repository.listTransactions(source);
  const scope = { shopId: String(source.shopId), marketplaceCode: source.marketplaceCode, currency: source.currency };
  // The first refund can retain its legacy key while subsequent refunds use split keys.
  const refundKeys = new Map(source.rows.filter(row => row.splitKey)
    .map(row => [`${row.dedupKey}:${row.amount}`, row.splitKey]));
  const ledgerKey = row => refundKeys.get(`${identity(row)}:${row.amount}`) || identity(row);
  const fileByKey = Map.groupBy(source.rows, identity);
  const fileReleases = source.rows.filter(row => !row.refundConflict && row.transactionStatus.toUpperCase() === 'RELEASED')
    .map(row => ({ ...row, importBatchId: source.batchId, sourceRef: source.sourceRef }));
  const releasedKeys = new Set(fileReleases.map(identity));
  const evidence = [...fileReleases, ...released.filter(row => !releasedKeys.has(ledgerKey(row)))];
  const releasesByKey = Map.groupBy(evidence, ledgerKey);
  const candidatesByMatch = Map.groupBy(evidence, matchKey);
  const candidatesFor = row => (candidatesByMatch.get(matchKey(row)) || []).filter(hit => isCandidate(row, hit));
  const heldByKey = new Map(deferred.map(row => [ledgerKey(row), row]));
  const activeKeys = new Set();
  const items = [];
  for (const [index, row] of source.rows.entries()) {
    if (!row.refundConflict && row.transactionStatus.toUpperCase() !== 'DEFERRED') continue;
    const key = identity(row);
    activeKeys.add(key);
    const held = heldByKey.get(key);
    const candidates = (releasesByKey.get(key) || []).filter(hit => isCandidate(row, hit));
    if (row.resolvedConflictId && candidates.some(hit => hit.rawReference?.refundConflictId === row.resolvedConflictId)) continue;
    const conflict = row.refundConflict || !key || fileByKey.get(key).length > 1 || candidates.length > 0
      || (held && matchKey(held) !== matchKey(row));
    const releaseDate = row.expectedReleaseAt ? reportDateKey(row.expectedReleaseAt, timeZone) : null;
    items.push({
      ...row, ...scope, id: `${source.batchId}:${index}`, batchId: source.batchId,
      sourceRef: source.sourceRef, lastSeenAt: source.syncedAt, releaseDate,
      bucket: conflict ? 'CONFLICT' : releaseBucket(releaseDate, today),
      reason: conflict ? 'CONFLICT' : null, candidates: conflict ? candidates : [],
    });
  }

  const absent = deferred.filter(row => !identity(row) || !activeKeys.has(ledgerKey(row)));
  const absentByMatch = Map.groupBy(absent, matchKey);
  for (const row of absent) {
    const candidates = candidatesFor(row);
    const shared = absentByMatch.get(matchKey(row)).length > 1;
    // Only a single, stable identity can close a hold. An order and amount are merely evidence.
    if (!shared && candidates.length === 1 && identity(row) && ledgerKey(candidates[0]) === ledgerKey(row)) continue;
    items.push({
      ...scope, id: String(row._id), externalOrderId: row.externalOrderId, transactionType: row.transactionType,
      amount: row.amount, postedAt: row.postedAt, expectedReleaseAt: row.expectedReleaseAt,
      deferralReason: row.deferralReason, batchId: row.importBatchId, sourceRef: row.sourceRef,
      releaseDate: row.expectedReleaseAt ? reportDateKey(row.expectedReleaseAt, timeZone) : null,
      bucket: 'REVIEW', reason: reviewReason(row, source, candidates, shared), candidates,
    });
  }

  const reviews = items.filter(row => row.reason);
  if (reviews.length) {
    const { settlements, batches } = await repository.listReviewEvidence(source, reviews);
    const seen = new Map(batches.map(batch => [String(batch._id), batch.finishedAt]));
    const byOrder = Map.groupBy(settlements, row => row.externalOrderId);
    for (const row of reviews) {
      row.lastSeenAt ||= seen.get(String(row.batchId));
      row.settlementIds = [...new Set((byOrder.get(row.externalOrderId) || [])
        .map(entry => entry.settlementId).filter(id => id && id !== '---'))];
    }
  }
  return items;
}

module.exports = { reconcileForecast };
