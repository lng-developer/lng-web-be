const { withDistributedLock } = require('../../../shared/utils/distributedLock');
const logger = require('../../../shared/utils/logger');
const { rebuildSnapshot, snapshotEnabled } = require('./fulfillmentOrder.service');
const { ensureIndexes, REFRESH_TIMEOUT_MS } = require('../repositories/fulfillmentOrderSnapshot.repository');

const INTERVAL_MS = 30000;
let timer;
let running;
let indexed = false;

function refresh() {
  if (running) return;
  running = Promise.resolve().then(() =>
    withDistributedLock('scheduler:fulfillment_order_snapshot', REFRESH_TIMEOUT_MS + INTERVAL_MS, async () => {
      if (!indexed) {
        await ensureIndexes();
        indexed = true;
      }
      await rebuildSnapshot();
    }),
  ).catch((error) => {
    logger.warn('fulfillment_order_snapshot_refresh_failed', { code: error.code || error.name });
  }).finally(() => { running = undefined; });
}

function startFulfillmentOrderSnapshotScheduler() {
  if (!snapshotEnabled() || timer) return;
  refresh();
  timer = setInterval(refresh, INTERVAL_MS);
  timer.unref();
}

async function stopFulfillmentOrderSnapshotScheduler() {
  clearInterval(timer);
  timer = undefined;
  await running;
}

module.exports = { startFulfillmentOrderSnapshotScheduler, stopFulfillmentOrderSnapshotScheduler };
