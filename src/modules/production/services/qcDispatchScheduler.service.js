const { randomUUID } = require('node:crypto');
const repository = require('../repositories/productionTask.repository');
const logger = require('../../../shared/utils/logger');

let timer;
let active;

async function mayDispatch(task) {
  const auth = require('../../auth/public');
  if (!auth.actionRbacEnabled?.()) return true;
  if (!task.qcBy || !task.shopId) return false;
  const account = await auth.getCurrentAccount(task.qcBy);
  const context = auth.buildAuthContext(account);
  return auth.canAction(context, 'VENDOR_SUBMISSIONS:SUBMIT', { scopeType: 'shop', scopeId: task.shopId });
}

async function processNext() {
  const now = Date.now();
  const claimId = randomUUID();
  const task = await repository.claimQcDispatch(new Date(now), new Date(now + 120000), claimId);
  if (!task) return false;
  let retryAt;
  try {
    if (task.qcStatus === 'PASSED' && ['READY_TO_SEND_VENDOR', 'SENT_TO_VENDOR'].includes(task.status)
      && await mayDispatch(task)) {
      const vendor = require('../../vendorSubmission/public');
      await vendor.dispatchAfterQc(String(task._id), {
        accountId: task.qcBy, system: true, source: 'PRODUCTION_QC_DISPATCH',
      });
    }
  } catch (error) {
    const delay = Math.min(300000, 1000 * 2 ** Math.min(9, task.qcDispatch.attempts));
    retryAt = new Date(Date.now() + delay);
    logger.warn('qc_vendor_dispatch_retry', { taskId: task._id, attempt: task.qcDispatch.attempts, retryAt, error });
  }
  await repository.finishQcDispatch(task._id, claimId, retryAt);
  return true;
}

function drain() {
  if (active) return;
  active = (async () => {
    for (let i = 0; timer && i < 50; i += 1) {
      if (!await processNext()) break;
    }
  })().catch(error => logger.warn('qc_vendor_dispatch_worker_failed', { error }))
    .finally(() => { active = null; });
}

async function startQcDispatchScheduler() {
  if (timer) return;
  await repository.ensureQcDispatchIndex();
  timer = setInterval(drain, 5000);
  timer.unref();
  drain();
}

async function stopQcDispatchScheduler() {
  clearInterval(timer);
  timer = null;
  await active;
}

module.exports = { startQcDispatchScheduler, stopQcDispatchScheduler, processNext };
