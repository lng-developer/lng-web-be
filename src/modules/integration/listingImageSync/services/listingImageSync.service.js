const { randomUUID } = require('crypto');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const { hashString } = require('../../../../shared/utils/crypto');
const logger = require('../../../../shared/utils/logger');
const authPublic = require('../../../auth/public');
const catalog = require('../../../catalog/public');
const media = require('../../../media/public');

const commands = require('../../extensionCommand/repositories/extensionCommand.repository');
const repository = require('../repositories/listingImageSync.repository');
const { jobDto, scheduleDto, itemDto, itemProgressDto } = require('../dtos/listingImageSync.dto');
const ONLINE_MS = 90000;
const MAX_JOB_ITEMS = 10000;

const conflict = (message) => new AppError(message, 409, true, errorCodes.CONFLICT_ERROR);
const forbidden = () => new AppError('Forbidden', 403, true, errorCodes.AUTHORIZATION_ERROR);
const notFound = () => new AppError('Image sync job or agent not found', 404, true, errorCodes.RESOURCE_NOT_FOUND);
const scope = (shopId) => ({ scopeType: 'shop', scopeId: String(shopId) });
function isOldCloudImage(url) {
  try {
    const parsed = new URL(url);
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    return Boolean(cloudName && parsed.protocol === 'https:' && parsed.hostname === 'res.cloudinary.com'
      && parsed.pathname.split('/')[1] !== cloudName);
  } catch { return false; }
}
const allowed = (auth, shopId, permission) => auth?.tokenType !== 'EXTENSION' && authPublic.canAccessScope(auth, permission, scope(shopId));
const canRead = (auth, shopId) => allowed(auth, shopId, 'CATALOG:READ') || allowed(auth, shopId, 'CATALOG:WRITE');
function assertWrite(auth, shopId) { if (!allowed(auth, shopId, 'CATALOG:WRITE')) throw forbidden(); }
function assertSupported(agent, now) {
  if (agent?.paused) throw conflict('AGENT_PAUSED');
  if (!agent?.listingImageSync || agent.provider === 'ETSY') throw conflict('AGENT_UNSUPPORTED');
  if (!agent.lastSeenAt || now - new Date(agent.lastSeenAt) > ONLINE_MS) throw conflict('AGENT_OFFLINE');
}
async function visibleShopIds(auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  return [...new Set((await commands.listAgents({})).filter((agent) => canRead(auth, agent.shopId)).map((agent) => String(agent.shopId)))];
}
async function listJobs(input, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const shops = input.shopId ? [input.shopId] : await repository.listJobShopIds();
  const shopIds = shops.filter((shopId) => canRead(auth, shopId)).map(String);
  const result = await repository.listJobs({ ...input, shopIds });
  return { ...result, items: result.items.map(jobDto) };
}
async function getJob(jobId, { page = 1, limit = 20 }, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const job = await repository.findJob(jobId);
  if (!job) throw notFound();
  if (!canRead(auth, job.shopId)) throw forbidden();

  const command = job.status === 'RUNNING' && job.batchCommandId && await commands.findCommandById(job.batchCommandId);
  const activeIds = isRunningImageCommand(command)
    && String(command.imageSyncJobId) === String(job._id)
    && String(command.shopId) === String(job.shopId)
    && String(command.agentId) === String(job.agentId)
    ? new Set((command.imageSyncItemIds || []).map(String)) : new Set();
  const isInProgress = (item) => item.status === 'PENDING' && item.startedAt
    && String(item.commandId) === String(job.batchCommandId) && activeIds.has(String(item._id));
  const ordered = activeIds.size
    ? [...job.items.filter(isInProgress), ...job.items.filter((item) => !isInProgress(item))]
    : job.items;
  const offset = (page - 1) * limit;
  return {
    job: jobDto(job), items: ordered.slice(offset, offset + limit).map((item) => itemProgressDto(item, isInProgress(item))),
    total: job.items.length, page, limit,
  };
}
async function listSchedules(auth) { return { items: (await repository.listSchedules(await visibleShopIds(auth))).map(scheduleDto) }; }
async function upsertSchedule(agentId, { enabled }, auth) {
  const agent = await commands.findAgentById(agentId);
  if (!agent) throw notFound();
  assertWrite(auth, agent.shopId);
  if (auth.actionRbac && enabled && !authPublic.canAction(auth, 'LISTING_IMAGE_SYNC:CREATE', scope(agent.shopId))) throw forbidden();
  if (enabled && !agent.listingImageSync) throw conflict('AGENT_UNSUPPORTED');
  return scheduleDto(await repository.upsertSchedule(agent, enabled, new Date()));
}
function needsImportedImageSync(listing) {
  return listing && (listing.imageSync?.source !== 'AMAZON_SYNC' || isOldCloudImage(listing.productImageUrl));
}
async function findNewImageCandidates(shopId, now, asins) {
  return (await catalog.findImageSyncCandidates({ shopId, now, manual: true, asins })).filter(needsImportedImageSync);
}
function assertJobSize(size) {
  if (size > MAX_JOB_ITEMS) throw conflict('JOB_TOO_LARGE: image sync supports at most 10000 listings per job');
}
async function createJob({ shopId, agentId, asins }, auth) {
  assertWrite(auth, shopId);
  const agent = await commands.findAgentById(agentId);
  if (!agent || String(agent.shopId) !== String(shopId)) throw notFound();
  const now = new Date();
  assertSupported(agent, now);
  const candidates = await findNewImageCandidates(shopId, now, asins);
  assertJobSize(candidates.length);
  if (!candidates.length) throw conflict('NO_ELIGIBLE_LISTINGS');
  let job;
  try { job = await repository.createJob({ shopId, agentId: agent._id, candidates }); }
  catch (error) { if (error.code === 11000) throw conflict('An image sync job is already active for this shop'); throw error; }
  await dispatchJob(job._id);
  return jobDto(await repository.findJob(job._id));
}
async function persistImportedCandidates(shopId, candidates) {
  assertJobSize(candidates.length);
  for (;;) {
    const activeJob = await repository.findActiveJobByShop(shopId);
    if (activeJob) {
      const existingIds = new Set(activeJob.items.map((item) => String(item.listingId)));
      const missing = candidates.filter((candidate) => !existingIds.has(String(candidate._id)));
      if (!missing.length) return activeJob;
      assertJobSize(activeJob.items.length + missing.length);
      const updated = await repository.appendCandidates(activeJob, missing);
      if (updated) return updated;
    } else {
      try { return await repository.createJob({ shopId, candidates, autoAssign: true }); }
      catch (error) { if (error.code !== 11000) throw error; }
    }
  }
}
async function enqueueImportedOrderImages({ shopId, asins = [] }) {
  const uniqueAsins = [...new Set(asins.map((asin) => String(asin || '').trim().toUpperCase())
    .filter((asin) => /^[A-Z0-9]{10}$/.test(asin)))];
  if (!shopId || !uniqueAsins.length) return null;

  const now = new Date();
  const candidates = await findNewImageCandidates(shopId, now, uniqueAsins);
  if (!candidates.length) return null;
  const job = await persistImportedCandidates(shopId, candidates);
  await dispatchJob(job._id, now);
  return jobDto(await repository.findJob(job._id));
}
async function enqueueSoldListingImage({ shopId, listingId, asin }) {
  const listing = await catalog.getImageSyncListing({ shopId, listingId, asin });
  if (needsImportedImageSync(listing)) await persistImportedCandidates(shopId, [listing]);
}
function canDispatchTo(agent, shopId, now) {
  return agent?.listingImageSync && !agent.paused && agent.provider !== 'ETSY'
    && String(agent.shopId) === String(shopId)
    && agent.lastSeenAt && now - new Date(agent.lastSeenAt) <= ONLINE_MS;
}
async function dispatchJob(jobId, now = new Date()) {
  const token = randomUUID();
  let job = await repository.acquireDispatch(jobId, token, now);
  if (!job) return;
  try {
    let agent = job.agentId ? await commands.findAgentById(job.agentId) : null;
    if (job.agentId) await commands.releaseExpired(job.agentId, now);
    if (job.batchCommandId) {
      const command = await commands.findCommandById(job.batchCommandId);
      if (command && ['CLAIMED', 'RUNNING'].includes(command.status)) return;
      const unavailable = job.autoAssign && !canDispatchTo(agent, job.shopId, now);
      if (command?.status === 'QUEUED') {
        if (!unavailable || !await commands.releaseUnclaimedImageCommand(command._id, job._id, now)) return;
      }
      if (command || unavailable) job = await repository.clearBatch(job, token);
    }
    if (!job) return;
    const pending = job.items.filter((item) => item.status === 'PENDING');
    if (!pending.length) { await repository.finishJob(job._id); return; }
    if (job.autoAssign && !job.batchCommandId) {
      const candidates = await commands.listAgents({
        shopIds: [job.shopId], onlineSince: new Date(now.getTime() - ONLINE_MS),
      });
      agent = null;
      for (const candidate of candidates) {
        if (!canDispatchTo(candidate, job.shopId, now) || await commands.hasActiveImportCommand(candidate._id, { includeAgentLock: true })) continue;
        agent = candidate;
        break;
      }
      if (!agent) return;
    } else if (!canDispatchTo(agent, job.shopId, now) || await commands.hasActiveImportCommand(agent._id, { includeAgentLock: true })) {
      return;
    }
    if (!job.batchCommandId) job = await repository.reserveBatch(job, token, pending.slice(0, 25).map((item) => item._id), agent._id);
    if (!job) return;
    try {
      await commands.createCommand({ _id: job.batchCommandId, type: 'SYNC_LISTING_IMAGES', shopId: job.shopId, agentId: job.agentId,
        imageSyncJobId: job._id, imageSyncItemIds: job.items.filter((item) => String(item.commandId) === String(job.batchCommandId)).map((item) => item._id), activeOrderKey: String(job.agentId) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      if (!await commands.findCommandById(job.batchCommandId)) await repository.clearBatch(job, token);
    }
  } finally { await repository.releaseDispatch(jobId, token); }
}
async function dispatch(now = new Date()) {
  for (const job of await repository.listActiveJobs()) {
    try { await dispatchJob(job._id, now); }
    catch (error) { logger.error('listing_image_sync_dispatch_failed', { jobId: String(job._id), error }); }
  }
}
async function changeJob(jobId, action, auth) {
  const job = await repository.findJob(jobId);
  if (!job) throw notFound();
  assertWrite(auth, job.shopId);
  if (action === 'pause' && !['QUEUED', 'RUNNING', 'PAUSED'].includes(job.status)) throw conflict('Only active jobs can be paused');
  if (action === 'resume' && job.status !== 'PAUSED') throw conflict('Only paused jobs can be resumed');
  if (action === 'retry' && !['PAUSED', 'COMPLETED_WITH_ERRORS'].includes(job.status)) throw conflict('Pause or finish the job before retrying failed items');
  try {
    if (!await repository.changeJob(job, action)) throw conflict('Job changed or has no failed items');
  } catch (error) { if (error.code === 11000) throw conflict('Another image sync job is active for this shop'); throw error; }
  if (action !== 'pause') await dispatchJob(jobId);
  return jobDto(await repository.findJob(jobId));
}
function isRunningImageCommand(command) {
  return command?.type === 'SYNC_LISTING_IMAGES' && command.status === 'RUNNING' && command.leaseTokenHash
    && command.leaseExpiresAt && new Date(command.leaseExpiresAt) > new Date();
}
async function ownedRunningCommand(commandId, input, auth) {
  if (auth?.tokenType !== 'EXTENSION' || !auth.extensionTokenId) throw forbidden();
  const agent = await commands.findAgentForToken(auth.extensionTokenId, input.clientId);
  if (!agent || !authPublic.canAccessScope(auth, 'ORDERS:WRITE', scope(agent.shopId))) throw forbidden();
  if (auth.actionRbac && !authPublic.extensionAllows(auth, 'SYNC_LISTING_IMAGES')) throw forbidden();
  const command = await commands.findCommandById(commandId);
  if (!isRunningImageCommand(command) || String(command.agentId) !== String(agent._id) || String(command.shopId) !== String(agent.shopId)
    || command.leaseTokenHash !== hashString(input.leaseToken)) throw conflict('Command lease expired or does not own this batch');
  return command;
}
async function ownedCommand(commandId, input, auth, jobView) {
  const command = await ownedRunningCommand(commandId, input, auth);
  const job = await repository.findJob(command.imageSyncJobId, jobView);
  if (!job || String(job.shopId) !== String(command.shopId) || String(job.agentId) !== String(command.agentId)) throw conflict('Command job ownership mismatch');
  return { command, job };
}
async function getCommandItems(commandId, input, auth) {
  const { command, job } = await ownedCommand(commandId, input, auth);
  const ids = new Set((command.imageSyncItemIds || []).map(String));
  return { jobId: String(job._id), status: job.status, itemProgress: true, items: job.status === 'PAUSED' ? [] : job.items.filter((item) => ids.has(String(item._id)) && String(item.commandId) === String(commandId) && item.status === 'PENDING').map(itemDto) };
}
async function startItem(commandId, itemId, input, auth) {
  const command = await ownedRunningCommand(commandId, input, auth);
  if (!(command.imageSyncItemIds || []).some((id) => String(id) === String(itemId))
    || !await repository.markItemStarted(command, itemId)) {
    throw conflict('Item is no longer pending in a running image sync batch');
  }
  return { status: 'IN_PROGRESS' };
}
async function pauseCommand(commandId, input, auth) {
  const { job } = await ownedCommand(commandId, input, auth);
  if (['QUEUED', 'RUNNING', 'PAUSED'].includes(job.status)) await repository.changeJob(job, 'pause', input.errorMessage || 'Amazon requires attention');
  return jobDto(await repository.findJob(job._id));
}
async function recordResult(commandId, itemId, input, file, auth) {
  const { command, job } = await ownedCommand(commandId, input, auth, { itemId });
  const item = job.items?.[0];
  if (!item || !(command.imageSyncItemIds || []).some((id) => String(id) === String(itemId)) || String(item.commandId) !== String(commandId) || item.asin !== input.asin) throw conflict('Item or ASIN does not belong to this command');
  if (item.status !== 'PENDING') return { status: item.status };
  const token = randomUUID();
  if (!await repository.acquireItem(job._id, item._id, commandId, token, command.leaseExpiresAt)) throw conflict('Item result is already processing');
  let acknowledged = false;
  try {
    const result = await processResult({ commandId, item, input, file, auth, job });
    await ownedCommand(commandId, input, auth, { ownershipOnly: true });
    acknowledged = await repository.acknowledge(job._id, item._id, commandId, result, token);
    if (acknowledged) return { status: result.status === undefined ? item.status : result.status };
    const saved = await repository.findJob(job._id, { itemId: item._id });
    if (!saved?.items?.length) throw conflict('Item is no longer in the image sync job');
    return { status: saved.items[0].status };
  } finally {
    if (!acknowledged) await repository.releaseItem(job._id, item._id, token);
  }
}
async function processResult({ commandId, item, input, file, auth, job }) {
  let result;
  if (input.errorCode) result = { status: 'FAILED', errorCode: input.errorCode, errorMessage: (input.errorMessage || input.errorCode).slice(0, 300) };
  else {
    try { result = await processImage({ commandId, item, input, file, auth, job }); }
    catch (error) {
      if (error.code === 'MEDIA_CLOUDINARY_CONFIG_MISSING') {
        await pauseCommand(commandId, { ...input, errorMessage: error.message }, auth);
        throw error;
      }
      if (![errorCodes.VALIDATION_ERROR, 'MEDIA_CLOUDINARY_UPLOAD_FAILED', 'MEDIA_UPLOAD_FAILED'].includes(error.code)) throw error;
      result = { status: 'FAILED', errorCode: error.code, errorMessage: error.message.slice(0, 300) };
    }
  }
  return result;
}
async function processImage({ commandId, item, input, file, auth, job }) {
  if (!catalog.isAmazonImageUrl(input.sourceUrl)) throw new AppError('Untrusted Amazon image source URL', 400, true, errorCodes.VALIDATION_ERROR);
  const { hash } = media.validateListingImageBuffer(file?.buffer);
  const listing = await catalog.getImageSyncListing({ listingId: item.listingId, shopId: job.shopId, asin: item.asin });
  if (!listing) return { status: 'SKIPPED' };
  const unchanged = listing.imageSync?.hash === hash && !isOldCloudImage(listing.productImageUrl);
  const status = unchanged && String(listing.imageSync?.resultItemId) === String(item._id)
    ? listing.imageSync.resultStatus : (unchanged ? 'UNCHANGED' : 'SUCCEEDED');
  const asset = unchanged ? null : await media.storeListingImage({ buffer: file.buffer, shopId: job.shopId, listingId: item.listingId, sourceUrl: input.sourceUrl });
  await ownedCommand(commandId, input, auth, { ownershipOnly: true });
  const updated = await catalog.applySyncedListingImage(listing, {
    ...(asset ? { productImageUrl: asset.secureUrl, 'imageSync.mediaAssetId': asset._id } : {}),
    'imageSync.source': 'AMAZON_SYNC', 'imageSync.hash': hash, 'imageSync.sourceUrl': input.sourceUrl, 'imageSync.lastCheckedAt': new Date(),
    'imageSync.resultItemId': item._id, 'imageSync.resultStatus': status,
  });
  if (updated) await catalog.syncListingDisplayImage(updated);
  return { status: updated ? status : 'SKIPPED' };
}
module.exports = { createJob, enqueueImportedOrderImages, enqueueSoldListingImage, listJobs, getJob, listSchedules, upsertSchedule, changeJob, dispatch, dispatchJob, getCommandItems, startItem, recordResult, pauseCommand };
