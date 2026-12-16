const { acquireLock, releaseLock } = require('../../../shared/utils/distributedLock');
const { getRedisClient } = require('../../../config/redis');
const logger = require('../../../shared/utils/logger');
const repository = require('../repositories/autoCaseScan.repository');
const cases = require('../repositories/orderCase.repository');
const { getTrackingCaseContext, reconcileOrderCases } = require('./autoCase.service');
const { rules, humanOnly, getAutoCaseMode, summarizeCases, blocksItem } = require('./autoCasePolicy');
const { getOrderCaseSignals } = require('./otherCaseSignals');
const { withOrderOperation } = require('./orderOperationAudit.service');

const reasons = Object.keys(rules);
const enabled = shopId => reasons.some(reason => getAutoCaseMode(reason, shopId) !== 'off');
const live = shopId => reasons.some(reason => getAutoCaseMode(reason, shopId) === 'live');
const sameScope = (a, b) => a.reasonCode === b.reasonCode && a.scopeType === b.scopeType && String(a.scopeId) === String(b.scopeId);
const effects = {
  OPENED: ['opened', 'wouldOpen'], RESOLVED: ['resolved', 'wouldResolve'],
  CANCELLED: ['cancelled', 'wouldCancel'], REFRESHED: ['refreshed', 'wouldRefresh'],
  REVIEW: ['review', 'review'], UNCHANGED: ['unchanged', 'unchanged'],
};

async function collectSnapshot(orderId, { shopId, now = new Date(), session } = {}) {
  const { order, items } = await getTrackingCaseContext(orderId, session);
  if (!order || (shopId && String(order.shopId) !== String(shopId))) return null;
  const vendors = require('../../vendorSubmission/public');
  const shipments = require('../../shipment/public');
  const open = await cases.listOpenByOrder(orderId, { session });
  const submissions = await vendors.listCaseSubmissions(orderId, { session });
  const signals = [
    ...getOrderCaseSignals(order, items, { now }),
    ...vendors.getVendorCaseSignals(order, submissions, { now, items }),
    ...await shipments.getTrackingCaseSignals(order, items, submissions, { now, session }),
  ];
  // A vanished observation, submission remap or incomplete report is never recovery.
  for (const row of open) {
    if (row.source !== 'SYSTEM' || !rules[row.reasonCode] || humanOnly.has(row.reasonCode)) continue;
    const cancelled = order.status === 'CANCELLED' || items.some(item => item.status === 'CANCELLED'
      && String(item._id) === String(row.orderItemId));
    if (signals.some(signal => sameScope(signal, row))) continue;
    const { reasonCode, scopeType, scopeId, orderItemId, vendorSubmissionId, shipmentId } = row;
    signals.push({
      reasonCode, orderId, shopId: order.shopId, scopeType, scopeId, orderItemId, vendorSubmissionId, shipmentId,
      state: cancelled ? 'OBSOLETE' : 'UNKNOWN', evidenceAt: order.updatedAt || now, eventId: 'scan:' + row._id,
    });
  }
  const expected = summarizeCases(open);
  const incorrectBlocks = items.filter(item => blocksItem(order, item._id) !== blocksItem(expected, item._id)).length;
  return { order, items, open, submissions, signals, incorrectBlocks };
}

async function filterCaseRecoveries(orderId, signals, session, open) {
  if (signals.every(s => ['ACTIVE', 'UNKNOWN'].includes(s.state))) return signals;
  const current = open || await cases.listOpenByOrder(orderId, { session });
  const tracked = [...current.filter(s => s.source === 'SYSTEM'), ...await repository.listUnrecovered(orderId, session)];
  return signals.filter(s => ['ACTIVE', 'UNKNOWN'].includes(s.state) || tracked.some(entry => sameScope(entry, s)));
}

async function runAutoCaseScan({ mode = 'off', shopId, limit = 100, cursor = null, now = new Date(), runId, isOwned } = {}) {
  const counts = { scanned: 0, review: 0, errors: 0, incorrectBlocks: 0, duplicateSuppressed: 0, maxLagMs: 0,
    opened: 0, resolved: 0, cancelled: 0, refreshed: 0, wouldOpen: 0, wouldResolve: 0, wouldCancel: 0, wouldRefresh: 0, unchanged: 0 };
  if (!['live', 'shadow'].includes(mode) || !enabled(shopId)) return { counts, nextCursor: null };
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid Auto Case page size');
  const rows = await repository.listOrderIds({ shopId, cursor, limit: limit + 1, activeOnly: true });
  let nextCursor = cursor;
  for (const row of rows.slice(0, limit)) {
    if (isOwned && !await isOwned()) return { counts, nextCursor, stopped: true };
    try {
      const processOrder = async session => {
        const snapshot = await collectSnapshot(row._id, { shopId: shopId || row.shopId, now, session });
        if (!snapshot) return null;
        const signals = await filterCaseRecoveries(row._id,
          snapshot.signals.filter(s => getAutoCaseMode(s.reasonCode, s.shopId) !== 'off'), session, snapshot.open);
        const known = signals.filter(s => s.state !== 'UNKNOWN');
        const results = known.length ? await reconcileOrderCases(known, {
          session, runId, ...(mode === 'shadow' && { mode }),
        }) : [];
        if (isOwned && !await isOwned()) throw new Error('Auto Case lock expired');
        return { known, results, review: signals.length - known.length, incorrectBlocks: snapshot.incorrectBlocks };
      };
      const data = mode === 'live' && live(row.shopId || shopId)
        ? await withOrderOperation(processOrder) : await processOrder();
      if (data) {
        await data.results.afterCommit?.();
        counts.review += data.review;
        counts.incorrectBlocks += data.incorrectBlocks;
        data.results.forEach(({ effect }, index) => {
          const signal = data.known[index];
          const shadow = mode === 'shadow' || getAutoCaseMode(signal.reasonCode, signal.shopId) === 'shadow';
          counts[effects[effect][shadow ? 1 : 0]]++;
          if (signal.state === 'ACTIVE' && effect === 'UNCHANGED') counts.duplicateSuppressed++;
          if (effect === 'OPENED') counts.maxLagMs = Math.max(counts.maxLagMs, +now - +new Date(signal.evidenceAt));
        });
      }
      counts.scanned++;
    } catch (error) {
      if (isOwned && !await isOwned()) return { counts, nextCursor, stopped: true };
      counts.errors++;
      logger.warn('auto_case_scan_order_failed', { orderId: row._id, code: error.code });
    }
    // Retry a failed order on the next sweep without starving the rest of this one.
    nextCursor = String(row._id);
  }
  return { counts, nextCursor: rows.length > limit ? nextCursor : null };
}

const LOCK_MS = 50 * 60000;
async function withCaseLock(key, work) {
  const token = await acquireLock(key, LOCK_MS);
  if (!token) return null;
  try {
    const isOwned = async () => token === 'fallback-local-lock' || (await getRedisClient().get('lock:' + key)) === token;
    return await work(isOwned);
  } finally {
    await releaseLock(key, token);
  }
}

let timer;
let pending;
let cursor = null;
async function tick() {
  const key = 'scheduler:auto-case';
  return withCaseLock(key, async held => {
    const isOwned = async () => Boolean(timer) && await held();
    const redis = live() && require('../../../config').redis.enabled ? getRedisClient() : null;
    if (redis) cursor = await redis.get(key + ':cursor');
    do {
      const page = await runAutoCaseScan({ mode: 'live', cursor, isOwned });
      logger.info('auto_case_scan_page', page.counts);
      cursor = page.nextCursor;
      if (!await isOwned()) break;
      if (redis) {
        if (cursor) await redis.set(key + ':cursor', cursor);
        else await redis.del(key + ':cursor');
      }
      if (page.stopped) break;
    } while (cursor);
  });
}

function startAutoCaseScheduler() {
  if (timer || !enabled()) return timer;
  timer = setInterval(() => {
    if (pending) return;
    pending = tick().catch(error => logger.warn('auto_case_scheduler_failed', { code: error.code }))
      .finally(() => { pending = null; });
  }, 3600000);
  timer.unref?.();
  return timer;
}

async function stopAutoCaseScheduler() {
  clearInterval(timer);
  timer = null;
  await pending;
}

module.exports = { filterCaseRecoveries, runAutoCaseScan, startAutoCaseScheduler, stopAutoCaseScheduler, collectSnapshot, withCaseLock };
