const { createQueue } = require('../../../config/queue');

const QUEUE_NAME = 'order-recheck-jobs';
const MANUAL_VENDOR_SELECTION_QUEUE = 'manual-vendor-selection';
let queue;
let manualSelectionQueue;

function getQueue(type) {
  if (type === 'MANUAL_VENDOR_SELECTION') {
    if (!manualSelectionQueue) manualSelectionQueue = createQueue(MANUAL_VENDOR_SELECTION_QUEUE);
    return manualSelectionQueue;
  }
  if (!queue) queue = createQueue(QUEUE_NAME);
  return queue;
}

async function enqueue(jobId, type) {
  await getQueue(type).add('recheck', { jobId: String(jobId) }, {
    jobId: `order-recheck-${jobId}`,
    attempts: 1,
    removeOnComplete: 1000,
    removeOnFail: 100,
  });
}

module.exports = { QUEUE_NAME, MANUAL_VENDOR_SELECTION_QUEUE, enqueue };
