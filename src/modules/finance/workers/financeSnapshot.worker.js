const { createWorker } = require('../../../config/queue');
const { QUEUE_NAME } = require('../services/financeSnapshotQueue.service');
const financeSnapshotService = require('../services/financeSnapshot.service');
const financeImportRepository = require('../repositories/financeImport.repository');

async function processSnapshotJob(job) {
  const { orderItemId, importBatchId } = job.data;
  if (job.data.requestedVersion) {
    try {
      return await financeSnapshotService.processRecalculationRequest(orderItemId);
    } catch (error) {
      if (job.attemptsMade >= (job.opts.attempts || 1) - 1) {
        await financeSnapshotService.recordFailedRequest(orderItemId, job.data.requestedVersion, error);
      }
      throw error;
    }
  }
  try {
    return await financeSnapshotService.processLegacyRecalculationJob(orderItemId, importBatchId);
  } catch (error) {
    if (importBatchId && job.attemptsMade >= (job.opts.attempts || 1) - 1) {
      await financeImportRepository.markImportBatchRecalculationFailed(importBatchId, orderItemId, error);
    }
    throw error;
  }
}

function startFinanceSnapshotWorker() {
  return createWorker(QUEUE_NAME, processSnapshotJob, { concurrency: 10 });
}

module.exports = { startFinanceSnapshotWorker };
