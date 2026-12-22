const { createHistogram } = require('node:perf_hooks');
const logger = require('../shared/utils/logger');
const { publishSnapshot } = require('./systemMetricsSnapshots');

function monitorMongoPool(client, role, maxPoolSize) {
  // Connection IDs and maxPoolSize are scoped to one server, not the replica set.
  const pools = new Map();
  const checkout = createHistogram();
  let peakInUse = 0;
  let created = 0;
  let checkouts = 0;
  let failures = 0;
  let lastMinuteFailed = false;

  function pool(address) {
    if (!pools.has(address)) pools.set(address, { ready: new Set(), busy: new Set() });
    return pools.get(address);
  }

  const handlers = {
    connectionCreated() { created += 1; },
    connectionReady({ address, connectionId }) {
      pool(address).ready.add(connectionId);
    },
    connectionCheckedOut({ address, connectionId, durationMS }) {
      const current = pool(address);
      current.busy.add(connectionId);
      checkouts += 1;
      peakInUse = Math.max(peakInUse, current.busy.size);
      // A telemetry callback must not break a checkout. Shift zero-ms samples to one.
      if (Number.isFinite(durationMS) && durationMS >= 0) checkout.record(Math.round(durationMS) + 1);
    },
    connectionCheckedIn({ address, connectionId }) {
      pools.get(address)?.busy.delete(connectionId);
    },
    connectionClosed({ address, connectionId }) {
      const current = pools.get(address);
      current?.ready.delete(connectionId);
      current?.busy.delete(connectionId);
    },
    connectionPoolClosed({ address }) { pools.delete(address); },
    connectionCheckOutFailed() { failures += 1; },
  };

  function report() {
    let open = 0;
    let inUse = 0;
    let currentPeak = 0;
    for (const { ready, busy } of pools.values()) {
      open += ready.size;
      inUse += busy.size;
      currentPeak = Math.max(currentPeak, busy.size);
    }
    const checkoutP95Ms = checkout.count ? checkout.percentile(95) - 1 : null;
    const peakPoolPct = 100 * peakInUse / maxPoolSize;
    const critical = peakPoolPct >= 90 || checkoutP95Ms >= 200 || (failures && lastMinuteFailed);
    const warning = peakPoolPct >= 75 || checkoutP95Ms >= 50 || failures;
    const level = critical ? 'error' : warning ? 'warn' : 'info';
    const metrics = {
      role, pid: process.pid, maxPoolSize, open, inUse, idle: open - inUse,
      peakInUsePerServer: peakInUse, peakPoolPct, createdPerMinute: created,
      checkouts, checkoutP95Ms, checkoutFailures: failures,
    };
    logger[level]('mongo_pool_metrics', metrics);
    publishSnapshot('mongo', role, metrics);
    peakInUse = currentPeak;
    lastMinuteFailed = failures > 0;
    failures = 0;
    created = 0;
    checkouts = 0;
    checkout.reset();
  }

  for (const [event, handler] of Object.entries(handlers)) client.on(event, handler);
  const timer = setInterval(report, 60000);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const [event, handler] of Object.entries(handlers)) client.off(event, handler);
  };
}

module.exports = { monitorMongoPool };
