const { createQueue } = require('../../../../config/queue');
const config = require('../../../../config');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');

const QUEUE_NAME = 'external-order-import';
let queue;

function getQueue() {
  if (!queue) queue = createQueue(QUEUE_NAME);
  return queue;
}

function assertQueueEnabled() {
  if (!config.redis.enabled) {
    throw new AppError('Order import queue is disabled', httpStatus.SERVICE_UNAVAILABLE, true, 'IMPORT_QUEUE_DISABLED');
  }
}

async function enqueueImportJob({ jobId }) {
  assertQueueEnabled();
  await getQueue().add('import-orders', { jobId }, {
    jobId: `external-order-import-${jobId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 30000 },
    removeOnComplete: 1000,
    removeOnFail: false,
  });
  return { queued: true, jobId };
}

function resetExternalOrderImportQueueForTest() {
  queue = null;
}

module.exports = { QUEUE_NAME, assertQueueEnabled, enqueueImportJob, resetExternalOrderImportQueueForTest };
