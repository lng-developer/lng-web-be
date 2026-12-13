const { createWorker } = require('../../../config/queue');
const { QUEUE_NAME, MANUAL_VENDOR_SELECTION_QUEUE } = require('../services/orderRecheckJobQueue.service');
const { processRecheckJob } = require('../services/orderRecheckJob.service');
const repository = require('../repositories/orderRecheckJob.repository');
const logger = require('../../../shared/utils/logger');

function startOrderRecheckJobWorker() {
  return createWorker(QUEUE_NAME, (job) => processRecheckJob(job.data.jobId), { concurrency: 2 });
}

function startManualVendorSelectionWorker() {
  const worker = createWorker(MANUAL_VENDOR_SELECTION_QUEUE, (job) => processRecheckJob(job.data.jobId), {
    concurrency: 2,
    maxStalledCount: 0,
  });
  worker.on('failed', (job) => {
    if (!job) return;
    repository.failUnfinishedManualSelection(job.data.jobId,
      'Vendor selection was interrupted. Refresh the order before trying again.')
      .catch((error) => logger.error('manual_vendor_selection_finalize_failed', { jobId: job.data.jobId, error }));
  });
  return worker;
}

module.exports = { startOrderRecheckJobWorker, startManualVendorSelectionWorker };
