const fs = require('node:fs/promises');
const { parseOptions, hash, target, runCli } = require('./autoCaseCli');
const { collectSnapshot, withCaseLock } = require('../services/autoCaseReconciliation.service');
const { reconcileOrderCases } = require('../services/autoCase.service');
const { rules, getAutoCaseMode } = require('../services/autoCasePolicy');
const { syncOrderCaseStatus } = require('../services/orderCase.service');
const { withOrderOperation } = require('../services/orderOperationAudit.service');
const { listOrderIds } = require('../repositories/autoCaseScan.repository');

async function planOrder(orderId, { shopId, now, session }) {
  const snapshot = await collectSnapshot(orderId, { shopId, now, session });
  if (!snapshot) return null;
  const { order, items, signals, submissions, open, incorrectBlocks } = snapshot;
  const effects = await reconcileOrderCases(signals, { mode: 'shadow', session, silent: true });
  const actions = [];
  const selected = [];
  for (const [index, signal] of signals.entries()) {
    const effect = signal.state === 'UNKNOWN' ? 'REVIEW' : effects[index].effect;
    if (effect === 'UNCHANGED') continue;
    const { reasonCode, scopeType, scopeId } = signal;
    actions.push({ reasonCode, scopeType, scopeId: String(scopeId), effect, blocking: rules[reasonCode].blocking });
    if (effect !== 'REVIEW') selected.push(signal);
  }
  const legacy = open.filter(row => !row.source || row.source === 'LEGACY' || (row.source === 'SYSTEM' && !row.reasonCode));
  const versions = rows => rows.map(row => [row._id, row.updatedAt, row.status]).sort();
  const version = hash([versions([order]), versions(items), versions(submissions), versions(open),
    signals.map(s => [s.scopeId, s.reasonCode, s.state, s.errorCode, +new Date(s.evidenceAt) === +now ? null : s.evidenceAt]), actions]);
  return {
    selected,
    entry: {
      orderId: String(orderId), version, actions, legacyReview: legacy.map(row => String(row._id)),
      summary: Boolean(open.length || order.caseStatus === 'OPEN' || order.openCaseCount),
      multipleItems: items.length > 1, incorrectBlocks,
    },
  };
}

async function prepareManifest({ shopId, runId, cursor, limit = 100, now = new Date() }) {
  const rows = await listOrderIds({ shopId, cursor, limit: limit + 1 });
  const orders = [];
  const counts = { scanned: 0, wouldOpen: 0, wouldResolve: 0, wouldCancel: 0, wouldRefresh: 0, review: 0,
    blockersChanged: 0, multipleItems: 0, incorrectBlocks: 0, summaries: 0 };
  for (const row of rows.slice(0, limit)) {
    const plan = await planOrder(row._id, { shopId, now });
    counts.scanned++;
    if (!plan) continue;
    const { entry } = plan;
    if (!entry.summary && !entry.actions.length) continue;
    orders.push(entry);
    if (entry.multipleItems) counts.multipleItems++;
    if (entry.summary) counts.summaries++;
    counts.incorrectBlocks += entry.incorrectBlocks;
    for (const action of entry.actions) {
      const key = { OPENED: 'wouldOpen', RESOLVED: 'wouldResolve', CANCELLED: 'wouldCancel', REFRESHED: 'wouldRefresh', REVIEW: 'review' };
      counts[key[action.effect]]++;
      if (action.blocking && ['OPENED', 'RESOLVED', 'CANCELLED'].includes(action.effect)) counts.blockersChanged++;
    }
  }
  const manifest = {
    target: target(), shopId, runId, counts, orders, legacyReview: orders.flatMap(entry => entry.legacyReview),
    nextCursor: rows.length > limit ? String(rows[limit - 1]._id) : null,
  };
  return { ...manifest, hash: hash(manifest) };
}

async function applyManifest({ hash: checksum, ...manifest }, { shopId, runId, now = new Date() }) {
  if (manifest.shopId !== shopId || manifest.runId !== runId || manifest.target !== target()
    || checksum !== hash(manifest) || !Array.isArray(manifest.orders) || manifest.orders.length > 500) {
    throw new Error('Manifest does not match this run');
  }
  const result = await withCaseLock('auto-case:backfill:' + shopId, async held => {
    const applied = [];
    const skipped = [];
    for (const row of manifest.orders) {
      if (!await held()) throw new Error('Backfill lock lost');
      if (!/^[a-f\d]{24}$/i.test(row.orderId)) throw new Error('Invalid order ID');
      const effects = await withOrderOperation(async session => {
        const plan = await planOrder(row.orderId, { shopId, now, session });
        if (!plan || hash(plan.entry) !== hash(row)) return null;
        if (!plan.selected.length && !Object.keys(rules).some(reason => getAutoCaseMode(reason, shopId) === 'live')) return null;
        if (plan.selected.some(s => getAutoCaseMode(s.reasonCode, shopId) !== 'live')) return null;
        const changed = await reconcileOrderCases(plan.selected, { runId, session, silent: true });
        const expected = row.actions.filter(action => action.effect !== 'REVIEW');
        if (changed.some(({ effect }, index) => effect !== expected[index].effect)) throw new Error('Manifest drift');
        if (row.summary && !changed.some(({ effect }) => ['OPENED', 'CANCELLED', 'RESOLVED'].includes(effect))) {
          await syncOrderCaseStatus(row.orderId, session);
        }
        if (!await held()) throw new Error('Backfill lock lost');
        return changed;
      });
      if (effects) await effects.afterCommit?.();
      (effects ? applied : skipped).push(row.orderId);
    }
    return { runId, shopId, applied, skipped };
  });
  if (!result) throw new Error('Backfill lock unavailable');
  return result;
}

async function execute(options) {
  if (options.apply) return applyManifest(JSON.parse(await fs.readFile(options.manifest, 'utf8')), options);
  const plan = await prepareManifest(options);
  if (options.manifest) await fs.writeFile(options.manifest, JSON.stringify(plan), { flag: 'wx', mode: 0o600 });
  const { counts, hash: digest, nextCursor, legacyReview } = plan;
  return { shopId: options.shopId, runId: options.runId, counts, hash: digest, nextCursor, legacyReview: legacyReview.length };
}
if (require.main === module) runCli(execute);
module.exports = { prepareManifest, applyManifest, parseOptions };
