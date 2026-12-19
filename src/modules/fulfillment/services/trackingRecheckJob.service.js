const { randomUUID } = require('node:crypto');
const config = require('../../../config');
const { createQueue, createWorker } = require('../../../config/queue');
const AppError = require('../../../shared/errors/appError');
const httpStatus = require('../../../shared/constants/httpStatus');
const errorCodes = require('../../../shared/constants/errorCodes');
const auth = require('../../auth/public');
const shipment = require('../../shipment/public');
const { selectPendingShipments } = require('./fulfillmentOrder.service');

const QUEUE = 'fulfillment-tracking-recheck';
const initialProgress = { total: 0, processed: 0, applied: 0, skipped: 0, failed: 0 };
let queue;

function getQueue() {
  if (!config.redis.enabled || !config.backgroundJobsEnabled || !config.outboundEnabled) {
    throw new AppError('Tracking recheck queue is unavailable', httpStatus.SERVICE_UNAVAILABLE, true, errorCodes.INTERNAL_SERVER_ERROR);
  }
  if (!queue) queue = createQueue(QUEUE);
  return queue;
}

async function toJobDto(job) {
  const state = await job.getState();
  const status = { active: 'RUNNING', completed: 'COMPLETED', failed: 'FAILED', unknown: 'MISSING' }[state] || 'QUEUED';
  return {
    id: job.id,
    provider: job.data.query.provider,
    status,
    ...initialProgress,
    ...(job.progress || {}),
    // The return value and terminal state are written together by BullMQ.
    ...(status === 'COMPLETED' ? job.returnvalue : {}),
  };
}

async function requestJob(query, context) {
  const owner = context.accountId;
  const deduplicationId = `${owner}/${query.provider}`;
  const queued = await getQueue().add('recheck', { query, owner }, {
    jobId: randomUUID(),
    deduplication: { id: deduplicationId },
    attempts: 1,
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail: { age: 86400, count: 1000 },
  });
  return { id: queued.id, provider: query.provider, status: 'QUEUED', ...initialProgress };
}

async function getJob(id, context) {
  const job = await getQueue().getJob(id);
  if (!job || job.data.owner !== context.accountId) {
    throw new AppError('Tracking recheck job not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }
  return toJobDto(job);
}

async function processJob(job) {
  const { owner, query } = job.data;
  const account = await auth.getCurrentAccount(owner);
  const current = auth.buildAuthContext(account);
  const projected = auth.actionRbacEnabled?.()
    ? auth.projectAction(current, 'SHIPMENTS:LIST+SHIPMENTS:RECHECK+SHIPMENTS:BULK_RECHECK', ['SHIPMENTS:READ', 'SHIPMENTS:WRITE'])
    : current;
  const context = { ...projected, source: 'FULFILLMENT_TRACKING_RECHECK' };
  let { selection } = job.data;
  if (!selection) {
    const { rows } = await selectPendingShipments(query, context, false);
    selection = rows.map(({ shipmentId, submissionId }) => [String(shipmentId), String(submissionId)]);
    await job.updateData({ ...job.data, selection });
  }
  const result = { ...initialProgress, ...(job.progress || {}), total: selection.length };
  await job.updateProgress(result);
  const selectedSubmissionIds = new Set(selection.map(([, submissionId]) => submissionId));
  while (result.processed < selection.length) {
    const ids = selection.slice(result.processed, result.processed + 25).map(([id]) => id);
    await shipment.recheckSelectedShipments(ids, context, query.provider, {
      selectedSubmissionIds,
      async onResult({ status }) {
        result.processed++;
        result[status.toLowerCase()]++;
        await job.updateProgress({ ...result });
      },
    });
  }
  return result;
}

function startTrackingRecheckWorker() {
  return createWorker(QUEUE, processJob);
}

module.exports = { requestJob, getJob, processJob, startTrackingRecheckWorker };
