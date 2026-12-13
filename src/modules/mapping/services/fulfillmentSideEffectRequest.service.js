const { randomUUID } = require('crypto');
const repository = require('../repositories/fulfillmentSideEffectRequest.repository');
const orderPublic = require('../../order/public');
const logger = require('../../../shared/utils/logger');
const LEASE_MS = 120000;
let timer;
let recovering;

async function applyManualProduction(payload) {
  const production = require('../../production/public');
  await production.restartForVendorChange(payload.orderItemId, {
    ...payload.authContext, system: true, source: 'MAPPING_OVERRIDE',
  }, { includeDisplayDetails: false, deferVendorSubmission: true });
}

async function processOrder(orderId) {
  const token = randomUUID();
  const request = await repository.claim(orderId, token, LEASE_MS);
  if (!request) return { skipped: true };
  let lost = false;
  const renew = async () => {
    if (!await repository.renew(orderId, token, LEASE_MS)) lost = true;
    if (lost) throw Object.assign(new Error('Mapping execution lease lost'), { code: 'LEASE_LOST' });
  };
  let heartbeatRun;
  const heartbeat = setInterval(() => {
    if (!heartbeatRun) heartbeatRun = renew().catch(() => { lost = true; })
      .finally(() => { heartbeatRun = null; });
  }, LEASE_MS / 3);
  heartbeat.unref?.();
  try {
    const { applyFulfillmentSideEffects } = require('./fulfillmentPlan.service');
    const items = Object.values(request.items || {});
    if (!request.manualApply || request.synchronizedVersion !== request.requestedVersion) {
      const financeItemIds = new Set(items.flatMap((item) => item.financeItemIds || []));
      if (financeItemIds.size) {
        await renew();
        await orderPublic.refreshFulfillmentStatusesForOrder(orderId);
        const financePublic = require('../../finance/public');
        for (const orderItemId of financeItemIds) {
          await renew();
          await financePublic.recalculateOrderItem(orderItemId, { system: true, source: 'MAPPING' });
        }
      }
      for (const payload of items) {
        await renew();
        if (payload.restartProduction) {
          await applyManualProduction(payload);
        } else {
          await applyFulfillmentSideEffects({ ...payload, orderId, deferOrderRefresh: true, strict: true });
        }
      }
      if (!financeItemIds.size) {
        await renew();
        await orderPublic.refreshFulfillmentStatusesForOrder(orderId);
      }
      if (request.manualApply && !await repository.markSynchronized(orderId, token, request.requestedVersion)) {
        await repository.complete(orderId, token, request.requestedVersion);
        return { deferred: true };
      }
    }
    for (const payload of items.filter((item) => item.restartProduction)) {
      await renew();
      const production = require('../../production/public');
      await production.dispatchReadyTaskAfterVendorChange(payload.orderItemId, {
        ...payload.authContext, system: true, source: 'MAPPING_OVERRIDE',
      });
    }
    await renew();
    await repository.complete(orderId, token, request.requestedVersion);
    return { processed: items.length };
  } catch (error) {
    await repository.fail(orderId, token, request.requestedVersion, error.code || 'SIDE_EFFECT_FAILED', new Date(Date.now() + 30000));
    logger.warn('mapping_side_effect_request_failed', { orderId, code: error.code || 'SIDE_EFFECT_FAILED' });
    return { deferred: true };
  } finally {
    clearInterval(heartbeat);
    await heartbeatRun;
  }
}

async function signalDueRequests(manualOnly) {
  const rows = await repository.listDue(100, { manualOnly });
  const { signalOrders } = require('./fulfillmentSideEffectQueue.service');
  for (let offset = 0; offset < rows.length; offset += 10) {
    await signalOrders(rows.slice(offset, offset + 10));
  }
}

async function recover() {
  if (recovering) return recovering;
  recovering = signalDueRequests(false);
  try { await recovering; } finally { recovering = null; }
}

function startManualSelectionSyncRecovery() {
  let active;
  const tick = () => {
    if (!active) active = signalDueRequests(true)
      .catch((error) => logger.warn('mapping_manual_selection_sync_recovery_failed', { error }))
      .finally(() => { active = null; });
  };
  const scan = setInterval(tick, 15000);
  scan.unref?.();
  tick();
  return async () => { clearInterval(scan); await active; };
}

function startFulfillmentSideEffectRecoveryScheduler() {
  if (timer) return timer;
  const tick = () => recover().catch((error) => logger.warn('mapping_side_effect_recovery_failed', { error }));
  timer = setInterval(tick, 30000);
  timer.unref?.();
  tick();
  return timer;
}

async function stopFulfillmentSideEffectRecoveryScheduler() {
  clearInterval(timer);
  timer = null;
  await recovering;
}

module.exports = { processOrder, recover, startManualSelectionSyncRecovery,
  startFulfillmentSideEffectRecoveryScheduler, stopFulfillmentSideEffectRecoveryScheduler };
