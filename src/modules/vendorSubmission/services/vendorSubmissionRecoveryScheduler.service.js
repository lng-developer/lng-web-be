const { createScheduledRunTracker } = require('../../../shared/utils/scheduledRunTracker');
const logger = require('../../../shared/utils/logger');
const vendorSubmissionPublic = require('../public');
const { retryPendingCosts } = require('./vendorOrderCost.service');
const { withDistributedLock } = require('../../../shared/utils/distributedLock');

let timer = null;
let running = false;
const runs = createScheduledRunTracker();

function isEnabled() {
  return String(process.env.VENDOR_SUBMISSION_RECOVERY_ENABLED || '').toLowerCase() === 'true';
}

function intervalMs() {
  return Math.max(Number(process.env.VENDOR_SUBMISSION_RECOVERY_INTERVAL_MS) || 5 * 60 * 1000, 60 * 1000);
}

function limit() {
  return Math.min(Math.max(Number(process.env.VENDOR_SUBMISSION_RECOVERY_LIMIT) || 50, 1), 100);
}

async function runOnce() {
  if (running) return null;
  return withDistributedLock('scheduler:vendor_submission_recovery', 120000, async () => {
    if (running) return null;
    running = true;
    try {
      await vendorSubmissionPublic.reconcileMerchizeImports(Math.min(limit(), 5)).catch((error) => {
        logger.warn('merchize_import_recovery_failed', { errorCode: error.code || null });
      });
      const result = await vendorSubmissionPublic.recheckReadyProductionTasks(
        { limit: limit() },
        { system: true, source: 'VENDOR_SUBMISSION_RECOVERY_SCHEDULER' },
      );
      await retryPendingCosts().catch((error) => {
        logger.warn('vendor_order_cost_retry_failed', { error });
      });
      const level = result.checked || result.createdOrExisting || result.skipped ? 'info' : 'debug';
      logger[level]('vendor_submission_recovery_completed', result);
      return result;
    } catch (error) {
      logger.warn('vendor_submission_recovery_failed', { error });
      return null;
    } finally {
      running = false;
    }
  });
}

function startVendorSubmissionRecoveryScheduler() {
  if (!isEnabled() || timer) return null;
  timer = setInterval(() => runs.track(runOnce()), intervalMs());
  timer.unref?.();
  logger.info('vendor_submission_recovery_scheduler_started', { intervalMs: intervalMs(), limit: limit() });
  return timer;
}

function stopVendorSubmissionRecoveryScheduler() {
  if (!timer) return runs.drain();
  clearInterval(timer);
  timer = null;
  return runs.drain();
}

module.exports = { runOnce, startVendorSubmissionRecoveryScheduler, stopVendorSubmissionRecoveryScheduler };
