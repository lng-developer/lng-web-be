const config = require('../../../config');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { isDuplicateKeyError } = require('../../../shared/utils/mongo');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const orderAccess = require('./orderAccess.service');
const authPublic = require('../../auth/public');
const orderItemRepository = require('../repositories/orderItem.repository');
const repository = require('../repositories/orderRecheckJob.repository');
const queue = require('./orderRecheckJobQueue.service');

function toId(value) { return value === undefined || value === null ? null : String(value._id || value.id || value); }
function activeKey(type, orderItemId) { return `${type}:${orderItemId}`; }
const MANUAL_VENDOR_SELECTION = 'MANUAL_VENDOR_SELECTION';
const permissionsByType = { MAPPING: 'MAPPING:WRITE', PRODUCTION: 'PRODUCTION:WRITE', [MANUAL_VENDOR_SELECTION]: 'MAPPING:WRITE' };
const actionsByType = {
  MAPPING: 'FULFILLMENT_PLANS:RECHECK',
  PRODUCTION: 'PRODUCTION:RECHECK',
  [MANUAL_VENDOR_SELECTION]: 'FULFILLMENT_PLANS:SELECT',
};
const PROCESSING_STALE_MS = 5 * 60 * 1000;
function toDto(job, reused = false) {
  return job && { id: toId(job), orderItemId: toId(job.orderItemId), type: job.type, status: job.status, result: job.result || null, errorMessage: job.errorMessage || null, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null, reused };
}
function unavailable() { return new AppError('Recheck queue is unavailable', httpStatus.SERVICE_UNAVAILABLE, true, errorCodes.INTERNAL_SERVER_ERROR); }
function assertCanRequest(type, shopId, authContext = {}) {
  const permission = permissionsByType[type];
  if (!permission) throw new AppError('Unsupported recheck type', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  if (authContext.system || authPublic.canAccessScope(authContext, permission, { scopeType: 'shop', scopeId: shopId })) return;
  throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

async function enqueueExistingJob(job) {
  try {
    if (job.type === MANUAL_VENDOR_SELECTION) await queue.enqueue(job._id || job.id, job.type);
    else await queue.enqueue(job._id || job.id);
  } catch (_) {
    throw unavailable();
  }
}

async function reuseJob(existing, orderItemId, input, authContext) {
  if (authContext.actionRbac && String(existing.requestedBy) !== String(authContext.accountId)) {
    throw new AppError('A recheck is in progress', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
  }
  const manual = existing.type === MANUAL_VENDOR_SELECTION;
  if (manual && (toId(existing.orderItemId) !== orderItemId
    || toId(existing.input?.vendorProductId) !== input.vendorProductId
    || toId(existing.input?.vendorCostCenterId) !== input.vendorCostCenterId)) {
    throw new AppError('Another vendor selection is in progress for this order', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
  }
  const staleBefore = new Date(Date.now() - PROCESSING_STALE_MS);
  const recovered = !manual && existing.status === 'PROCESSING'
    && (!existing.startedAt || new Date(existing.startedAt) <= staleBefore)
    ? await repository.requeueStale(existing._id || existing.id, staleBefore)
    : existing;
  if (recovered?.status === 'QUEUED') await enqueueExistingJob(recovered);
  return toDto(recovered || existing, true);
}

async function requestRecheckJob(orderItemId, type, authContext = {}, input) {
  if (!config.redis.enabled && !authContext.actionRbac) throw unavailable();
  if (type === MANUAL_VENDOR_SELECTION) assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderItemRepository.findById(orderItemId);
  if (!item) throw new AppError('Order item not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  assertCanRequest(type, item.shopId, authContext);
  if (type === MANUAL_VENDOR_SELECTION && !authContext.system && !authContext.permissions?.includes('MAPPING:WRITE')
    && !authPublic.canAccessScope(authContext, 'MAPPING:READ', { scopeType: 'shop', scopeId: item.shopId })) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  // In action mode only an authorized shop can observe queue availability.
  if (!config.redis.enabled) throw unavailable();
  const selection = type === MANUAL_VENDOR_SELECTION ? {
    vendorProductId: input.vendorProductId.toLowerCase(), vendorCostCenterId: input.vendorCostCenterId.toLowerCase(),
  } : undefined;
  // Selecting a vendor can reallocate shipping costs on other items of the same order.
  const key = activeKey(type, selection ? toId(item.orderId) : toId(item));
  const existing = await repository.findActive(key);
  if (existing) return reuseJob(existing, toId(item), selection, authContext);
  let job;
  try {
    job = await repository.create({
      orderItemId: toId(item), shopId: toId(item.shopId), type, activeKey: key, requestedBy: authContext.accountId || null,
      ...(selection ? { input: selection } : {}),
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existingJob = await repository.findActive(key);
    if (existingJob) return reuseJob(existingJob, toId(item), selection, authContext);
    throw error;
  }
  try {
    await enqueueExistingJob(job);
  } catch (error) {
    const jobId = job._id || job.id;
    if (type === MANUAL_VENDOR_SELECTION) {
      const failed = await repository.failUnfinishedManualSelection(jobId, 'Queue unavailable', ['QUEUED']);
      if (!failed.matchedCount) {
        const current = await repository.findById(jobId);
        if (current) return toDto(current);
      }
    } else {
      await repository.fail(jobId, 'Queue unavailable');
    }
    throw unavailable();
  }
  return toDto(job);
}

async function getRecheckJob(jobId, authContext = {}) {
  const job = await repository.findById(jobId);
  if (!job) throw new AppError('Recheck job not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  if (authContext.actionRbac && (!job.requestedBy || String(job.requestedBy) !== String(authContext.accountId))) {
    throw new AppError('Recheck job not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }
  if (job.type !== MANUAL_VENDOR_SELECTION
    || !authPublic.canAccessScope(authContext, 'MAPPING:WRITE', { scopeType: 'shop', scopeId: job.shopId })) {
    orderAccess.assertCanReadShop(job.shopId, authContext);
  }
  return toDto(job);
}

async function processRecheckJob(jobId) {
  const job = await repository.claim(jobId);
  if (!job) return null;
  const manual = job.type === MANUAL_VENDOR_SELECTION;
  let authContext = { system: true, accountId: job.requestedBy || null, source: manual ? 'MAPPING' : 'ORDER_RECHECK_JOB' };
  try {
    if (authPublic.actionRbacEnabled?.() && job.requestedBy) {
      const account = await authPublic.getCurrentAccount(job.requestedBy);
      // Production reads the plan and customization in the recheck scope only.
      const permissions = [permissionsByType[job.type]];
      if (manual || job.type === 'PRODUCTION') permissions.push('MAPPING:READ');
      if (job.type === 'PRODUCTION') permissions.push('ORDERS:READ');
      const projected = authPublic.projectAction(authPublic.buildAuthContext(account), actionsByType[job.type], permissions);
      assertCanRequest(job.type, job.shopId, projected);
      authContext = { ...projected, source: authContext.source };
    }
    let result;
    if (manual) {
      result = await require('../../mapping/public').selectFulfillmentPlan(toId(job.orderItemId), {
        vendorProductId: toId(job.input.vendorProductId), vendorCostCenterId: toId(job.input.vendorCostCenterId),
      }, authContext, { waitForSideEffects: true, backgroundSync: true });
    } else if (job.type === 'MAPPING') {
      result = await require('../../mapping/public').recheckFulfillmentPlan(toId(job.orderItemId), {
        deferSideEffects: true,
        refreshOrderStatus: true,
        recordRecheck: true,
      }, authContext);
    } else {
      result = await require('../../production/public').createOrRecheckTaskForOrderItem(toId(job.orderItemId), authContext);
    }
    return toDto(await repository.complete(jobId, result));
  } catch (error) {
    const safeMessage = manual && !(error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500)
      ? 'Vendor selection could not be completed. Refresh the order before trying again.'
      : error.message;
    const message = String(safeMessage || 'Recheck failed').slice(0, 500);
    if (manual) {
      await repository.failUnfinishedManualSelection(jobId, message, ['PROCESSING']);
      logger.error('manual_vendor_selection_failed', { jobId, error });
    } else {
      await repository.fail(jobId, message);
    }
    throw error;
  }
}

module.exports = { requestRecheckJob, getRecheckJob, processRecheckJob };
