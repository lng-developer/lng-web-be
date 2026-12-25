const AppError = require('../../../../shared/errors/appError');
const { assertOutboundAllowed } = require('../../../../shared/utils/outboundPolicy');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');
const { generateRandomToken, hashString } = require('../../../../shared/utils/crypto');
const logger = require('../../../../shared/utils/logger');
const authPublic = require('../../../auth/public');
const amazonTrackingSubmissionPublic = require('../../amazonTrackingSubmission/public');
const repository = require('../repositories/extensionCommand.repository');
const { extensionCommandTypes, extensionCommandStatuses } = require('../constants/extensionCommand.constants');
const { calculateNextRunAt } = require('./scheduleTimeUtils');
const { toManagementAgentDto } = require('../dtos/extensionCommand.dto');
const { transactionWindow, yesterday, adsWindow, fullTransactionWindow } = require('./transactionScheduleWindow');

const LEASE_MS = 5 * 60 * 1000;
// Allow the five-minute inactivity window plus renewal throttling and request latency.
const ACTIVE_LEASE_MS = 7 * 60 * 1000;
const ONLINE_MS = 90 * 1000;
const shopScope = (shopId) => ({ scopeType: 'shop', scopeId: String(shopId) });
const forbidden = () => new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
const notFound = (message) => new AppError(message, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
const conflict = (message) => new AppError(message, httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
const financeCommandTypes = [extensionCommandTypes.IMPORT_ADS_SPEND, extensionCommandTypes.IMPORT_TRANSACTIONS, extensionCommandTypes.IMPORT_SETTLEMENTS];
const lockedImportTypes = [extensionCommandTypes.IMPORT_NEW_ORDERS, extensionCommandTypes.UPLOAD_TRACKING, ...financeCommandTypes];
const invalid = (message) => new AppError(message, httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
function rejectEtsyAutomation() {}

function buildActiveOrderKey(payload) {
  const range = payload.dateFrom || payload.dateTo ? `:${payload.dateFrom || ''}:${payload.dateTo || ''}` : '';
  return `${String(payload.agentId)}:${payload.type}${range}`;
}

async function createLockedImportCommand(payload) {
  const activeKey = buildActiveOrderKey(payload);
  try {
    return await repository.createCommand({ ...payload, activeOrderKey: activeKey });
  } catch (error) {
    if (error?.code === 11000) {
      const healed = await repository.clearOrphanOrExpiredActiveLock(payload.agentId, new Date(), activeKey);
      if (healed) {
        try {
          return await repository.createCommand({ ...payload, activeOrderKey: activeKey });
        } catch (retryError) {
          if (retryError?.code === 11000) throw conflict('An identical command is already queued or running for this extension agent');
          throw retryError;
        }
      }
      throw conflict('An identical command is already queued or running for this extension agent');
    }
    throw error;
  }
}

function assertUserShopAccess(auth, shopId, permission) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  if (!authPublic.canAccessScope(auth, permission, shopScope(shopId))) throw forbidden();
}
function assertExtension(auth) {
  if (auth?.tokenType !== 'EXTENSION' || !auth.extensionTokenId) throw forbidden();
}

function commandScope(auth, agent, input = {}) {
  if (!auth.actionRbac) return {};
  const allowedTypes = Object.values(extensionCommandTypes).filter(type => {
    if (input.trackingResults && type !== extensionCommandTypes.UPLOAD_TRACKING) return false;
    if (input.importJobId && type !== extensionCommandTypes.IMPORT_NEW_ORDERS && !financeCommandTypes.includes(type)) return false;
    return authPublic.extensionAllows(auth, type);
  });
  if (!allowedTypes.length) throw forbidden();
  return { allowedTypes, shopId: agent.shopId };
}

function assertCommandGrant(auth, shopId, type) {
  if (auth.actionRbac && (!type || !authPublic.canAction(auth, `EXTENSION_COMMANDS:${type}`, shopScope(shopId)))) throw forbidden();
}
function isOnline(agent, now) {
  return !!agent?.lastSeenAt && now.getTime() - new Date(agent.lastSeenAt).getTime() <= ONLINE_MS;
}
function financeSourceForCommand(type) {
  if (type === extensionCommandTypes.IMPORT_TRANSACTIONS) return 'TRANSACTIONS';
  if (type === extensionCommandTypes.IMPORT_SETTLEMENTS) return 'SETTLEMENTS';
  if (type === extensionCommandTypes.IMPORT_ADS_SPEND) return 'ADS';
  return null;
}
function canReadShop(auth, shopId) {
  return ['ORDERS:READ', 'ORDERS:WRITE', 'FINANCE:READ', 'FINANCE:WRITE']
    .some((permission) => authPublic.canAccessScope(auth, permission, shopScope(shopId)));
}
function accessibleShopIds(auth, agents) {
  return [...new Set(agents.filter((agent) => canReadShop(auth, agent.shopId)).map((agent) => String(agent.shopId)))];
}

function assertAgentEnabled(agent) {
  if (agent.paused) throw conflict('Extension client is paused');
}

async function setAgentPaused(agentId, paused, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'ORDERS:WRITE');
  const updated = await repository.setAgentPaused(agentId, agent.shopId, paused);
  if (!updated) throw conflict('Extension client changed. Refresh and try again.');
  return updated;
}

async function heartbeat(input, auth) {
  assertExtension(auth);
  const shopId = auth.scopes?.find((scope) => scope.scopeType === 'shop')?.scopeId;
  if (!shopId) throw forbidden();
  const previous = await repository.findAgentForToken(auth.extensionTokenId, input.clientId);
  const now = new Date();
  if (previous?.paused) return previous;
  const offlineForMs = previous?.lastSeenAt ? Date.now() - new Date(previous.lastSeenAt).getTime() : 0;
  const reconnected = offlineForMs > ONLINE_MS;
  const agent = await repository.upsertAgent({ extensionTokenId: auth.extensionTokenId, shopId, clientId: input.clientId, label: input.label, version: input.version || null, apiBaseUrl: input.apiBaseUrl || null, listingImageSync: input.listingImageSync === true, lastSeenAt: now, ...(input.provider === 'ETSY' && input.protocolVersion === 1 ? { provider: 'ETSY', protocolVersion: 1 } : {}), ...(reconnected ? { lastReconnectedAt: now } : {}) });
  await repository.releaseExpired(agent._id, now, agent.provider);
  if (reconnected) {
    logger.info('extension_agent_reconnected', { agentId: String(agent._id || agent.id), clientId: input.clientId, shopId: String(shopId), offlineForSeconds: Math.floor(offlineForMs / 1000) });
  }
  return agent;
}

async function listAgents(auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agents = await repository.listAgents({ onlineSince: new Date(Date.now() - ONLINE_MS) });
  return agents.filter(agent => !agent.paused && (
    authPublic.canAccessScope(auth, 'ORDERS:READ', shopScope(agent.shopId))
    || authPublic.canAccessScope(auth, 'ORDERS:WRITE', shopScope(agent.shopId))
  ));
}

async function listManagementAgents(auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agents = (await repository.listAgents({})).filter((agent) => canReadShop(auth, agent.shopId)
    || ['CATALOG:READ', 'CATALOG:WRITE'].some((permission) => authPublic.canAccessScope(auth, permission, shopScope(agent.shopId))));
  const tokens = await authPublic.getExtensionTokenMetadataByIds(agents.map((agent) => agent.extensionTokenId));
  const tokenById = new Map(tokens.map((token) => [String(token.id), token]));
  return { items: agents.map((agent) => toManagementAgentDto(agent, tokenById.get(String(agent.extensionTokenId)) || null, Date.now() - new Date(agent.lastSeenAt).getTime() <= ONLINE_MS ? 'ONLINE' : 'OFFLINE')) };
}

async function createCommand(input, auth) {
  if (input.type === extensionCommandTypes.SYNC_LISTING_IMAGES) throw conflict('Use listing-image-sync/jobs to create image sync jobs');
  assertUserShopAccess(auth, input.shopId, financeCommandTypes.includes(input.type) ? 'FINANCE:WRITE' : 'ORDERS:WRITE');
  const agent = await repository.findAgentById(input.agentId);
  if (!agent || String(agent.shopId) !== String(input.shopId)) throw notFound('Extension agent not found for shop');
  assertAgentEnabled(agent);
  const etsy = agent.provider === 'ETSY';
  const maxOrders = input.maxOrders ?? (input.type === extensionCommandTypes.IMPORT_NEW_ORDERS ? 1 : null);
  if (etsy) {
    if (input.type === extensionCommandTypes.IMPORT_NEW_ORDERS) {
      if (!Number.isInteger(maxOrders) || maxOrders < 1 || maxOrders > 200) {
        throw invalid('Etsy requires an Orders request with maxOrders from 1 to 200');
      }
    } else if (![extensionCommandTypes.IMPORT_ADS_SPEND, extensionCommandTypes.IMPORT_SETTLEMENTS, extensionCommandTypes.UPLOAD_TRACKING].includes(input.type)) {
      throw invalid(`Unsupported Etsy command type: ${input.type}`);
    }
    await repository.releaseExpired(agent._id, new Date(), 'ETSY');
  }
  const payload = {
    origin: 'WEB',
    ...(etsy ? { provider: 'ETSY', ...(maxOrders ? { maxOrders } : {}) } : {}),
    type: input.type,
    shopId: input.shopId,
    agentId: input.agentId,
    numDays: input.numDays,
    dateFrom: input.dateFrom || null,
    dateTo: input.dateTo || null,
    ...(input.type === extensionCommandTypes.UPLOAD_TRACKING ? { items: input.items } : {}),
    createdByAccountId: auth.accountId || null,
  };
  return lockedImportTypes.includes(input.type) ? createLockedImportCommand(payload) : repository.createCommand(payload);
}

async function listCommands(input, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agents = await repository.listAgents({});
  const allShopIds = accessibleShopIds(auth, agents);
  const emptySummary = { total: 0, inProgress: 0, running: 0, succeeded: 0, needsAttention: 0 };
  if (!allShopIds.length) {
    return { items: [], total: 0, page: input.page, limit: input.limit, summary: emptySummary };
  }
  const shopIds = input.shopId
    ? allShopIds.filter((id) => String(id) === String(input.shopId))
    : allShopIds;
  if (!shopIds.length) {
    return { items: [], total: 0, page: input.page, limit: input.limit, summary: emptySummary };
  }
  const search = String(input.search || '').trim();
  const searchLower = search.toLowerCase();
  const searchAgentIds = search
    ? agents
      .filter((a) => shopIds.includes(String(a.shopId))
        && (`${a.label || ''} ${a.clientId || ''}`).toLowerCase().includes(searchLower))
      .map((a) => String(a._id || a.id))
    : [];
  return repository.listCommands({ ...input, search, shopIds, searchAgentIds });
}

async function getCurrentAgent(auth, input) {
  assertExtension(auth);
  const agent = await repository.findAgentForToken(auth.extensionTokenId, input.clientId);
  if (!agent) throw notFound('Extension agent not registered');
  if (auth.actionRbac && (!agent.shopId || String(agent.shopId) !== String(auth.scopes?.[0]?.scopeId))) throw forbidden();
  return agent;
}

async function queueCurrentOrderImport(input, auth) {
  const agent = await getCurrentAgent(auth, input);
  assertAgentEnabled(agent);
  return createLockedImportCommand({
    origin: 'EXTENSION',
    type: extensionCommandTypes.IMPORT_NEW_ORDERS,
    shopId: agent.shopId,
    agentId: agent._id || agent.id,
    numDays: input.numDays || 1,
    createdByAccountId: null,
    ...(agent.provider === 'ETSY' ? { provider: 'ETSY', maxOrders: 50 } : {}),
  });
}

async function queueCurrentAdsImport(input, auth) {
  const agent = await getCurrentAgent(auth, input);
  assertAgentEnabled(agent);
  return createLockedImportCommand({
    origin: 'EXTENSION',
    type: extensionCommandTypes.IMPORT_ADS_SPEND,
    shopId: agent.shopId,
    agentId: agent._id || agent.id,
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    createdByAccountId: null,
    ...(agent.provider === 'ETSY' ? { provider: 'ETSY' } : {}),
  });
}

async function claimNext(input, auth) {
  assertOutboundAllowed();
  const agent = await getCurrentAgent(auth, input);
  if (agent.paused) return null;
  const now = new Date();
  if (agent.provider === 'ETSY') await repository.releaseExpired(agent._id, now, 'ETSY');
  else await repository.releaseExpired(agent._id, now);
  if (await repository.hasInFlightCommand(agent._id)) return null;
  const leaseToken = generateRandomToken(24);
  const command = await repository.claimNext({ ...commandScope(auth, agent), ...(agent.provider === 'ETSY' ? { provider: 'ETSY' } : {}), agentId: agent._id, listingImageSync: agent.listingImageSync === true, leaseTokenHash: hashString(leaseToken), now, leaseExpiresAt: new Date(now.getTime() + LEASE_MS) });
  return command ? { command, leaseToken } : null;
}

async function startCommand(commandId, input, auth) {
  assertOutboundAllowed();
  const agent = await getCurrentAgent(auth, input);
  const command = await repository.updateClaimed({ ...commandScope(auth, agent), commandId, agentId: agent._id, leaseTokenHash: hashString(input.leaseToken), statuses: [extensionCommandStatuses.CLAIMED], patch: { status: extensionCommandStatuses.RUNNING, startedAt: new Date(), leaseExpiresAt: new Date(Date.now() + (agent.provider === 'ETSY' ? LEASE_MS : ACTIVE_LEASE_MS)) } });
  if (!command) throw conflict('Command is no longer claimable');
  return command;
}

async function listCurrentCommands(input, auth) {
  const agent = await getCurrentAgent(auth, input);
  return repository.listCommands({ ...commandScope(auth, agent), agentId: agent._id, shopIds: [agent.shopId], page: 1, limit: 100 });
}

async function renewCommand(commandId, input, auth) {
  assertOutboundAllowed();
  const agent = await getCurrentAgent(auth, input);
  const etsy = agent.provider === 'ETSY';
  if (etsy && input.importJobId) await validateEtsyJob(commandId, input.importJobId, agent, auth);
  const command = await repository.updateClaimed({
    ...commandScope(auth, agent, input),
    commandId, agentId: agent._id, leaseTokenHash: hashString(input.leaseToken),
    statuses: etsy ? [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING] : [extensionCommandStatuses.RUNNING],
    patch: { leaseExpiresAt: new Date(Date.now() + (etsy ? LEASE_MS : ACTIVE_LEASE_MS)), ...(input.importJobId ? { importJobId: input.importJobId } : {}) },
  });
  if (!command) throw conflict('Command lease expired or no longer running');
  return command;
}

async function completeCommand(commandId, input, auth) {
  const agent = await getCurrentAgent(auth, input);
  if (agent.provider === 'ETSY' && input.importJobId) await validateEtsyJob(commandId, input.importJobId, agent, auth);
  const verifiedCount = Array.isArray(input.trackingResults) ? input.trackingResults.filter((item) => item.etsyStatus === 'VERIFIED').length : 0;
  const terminalStatus = agent.provider === 'ETSY' && input.trackingResults?.length
    ? (verifiedCount === input.trackingResults.length ? extensionCommandStatuses.SUCCEEDED : verifiedCount ? extensionCommandStatuses.PARTIAL_FAILED : extensionCommandStatuses.FAILED)
    : (input.success ? extensionCommandStatuses.SUCCEEDED : extensionCommandStatuses.FAILED);
  let command = await repository.updateClaimed({
    ...commandScope(auth, agent, input),
    commandId, agentId: agent._id, leaseTokenHash: hashString(input.leaseToken), statuses: [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING, extensionCommandStatuses.WAITING_AMAZON],
    patch: { status: terminalStatus, completedAt: new Date(), leaseExpiresAt: null, ...(agent.provider === 'ETSY' ? {} : { leaseTokenHash: null }), ...(agent.provider === 'ETSY' && !input.importJobId ? {} : { importJobId: input.importJobId || null }), result: { importedCount: input.importedCount, failedCount: input.failedCount }, ...(Array.isArray(input.trackingResults) ? { trackingResults: input.trackingResults } : {}), errorMessage: terminalStatus === extensionCommandStatuses.SUCCEEDED ? null : (input.errorMessage || 'Extension task failed') }, unset: { activeOrderKey: 1 },
  });
  // A completed Etsy lease can acknowledge the same request, never reopen work.
  if (!command && agent.provider === 'ETSY') command = await repository.findCompletedForLease({ ...commandScope(auth, agent, input), commandId, agentId: agent._id, leaseTokenHash: hashString(input.leaseToken) });
  if (!command) throw conflict('Command is no longer completable');
  if (command.trackingSubmissionId && !input.success) {
    try {
      const amazonTrackingPublic = require('../../amazonTrackingSubmission/public');
      await amazonTrackingPublic.failSubmissionByCommandId(command._id, input.errorMessage);
    } catch (_) {}
  }
  if (command.imageSyncJobId) await require('../../listingImageSync/public').dispatchJob(command.imageSyncJobId);
  const financeSource = financeSourceForCommand(command.type);
  if (financeSource && command.financeScheduleId) {
    const financeSchedule = await repository.findFinanceScheduleById(command.financeScheduleId);
    const now = new Date();
    const isTransaction = financeSource === 'TRANSACTIONS';
    let nextRunAt;
    if (isTransaction && input.success && command.dateTo < yesterday(now)) {
      nextRunAt = new Date(now.getTime() + 60_000);
    } else if (isTransaction && financeSchedule?.scheduleType !== 'FIXED_TIMES') {
      nextRunAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    } else if (financeSchedule) {
      nextRunAt = calculateNextRunAt({
        scheduleType: financeSchedule.scheduleType,
        intervalMinutes: financeSchedule.intervalMinutes,
        fixedTimes: financeSchedule.fixedTimes,
        timezone: financeSchedule.timezone,
        now,
        bufferSeconds: isTransaction ? 0 : undefined,
      });
    }
    await repository.markFinanceScheduleCompleted({
      agentId: command.agentId,
      source: financeSource,
      now,
      success: input.success,
      errorMessage: input.errorMessage,
      lastSuccessfulDate: input.success && isTransaction ? command.dateTo : null,
      ...(nextRunAt ? { nextRunAt } : {}),
    });
  }
  return command;
}

async function validateEtsyJob(commandId, jobId, agent, auth) {
  const job = await require('../../externalOrderImport/public').getImportJob(jobId, auth);
  if (String(job.shopId) !== String(agent.shopId) || job.salesChannelCode !== 'ETSY' || job.idempotencyKey !== String(commandId)) throw invalid('Import job does not belong to this Etsy command');
}

async function dispatchDueOrderSchedules(now = new Date()) {
  const schedules = (await repository.listDueOrderSchedules(now)) || [];
  for (const schedule of schedules) {
    const agentId = schedule.agentId?._id || schedule.agentId;
    const agent = await repository.findAgentById(agentId);
    if (agent?.paused) continue;
    const nextRunAt = calculateNextRunAt({
      scheduleType: schedule.scheduleType,
      intervalMinutes: schedule.intervalMinutes,
      fixedTimes: schedule.fixedTimes,
      timezone: schedule.timezone,
      now,
    });
    if (!await repository.claimDueOrderSchedule(schedule._id, now, nextRunAt)) continue;
    if (!isOnline(agent, now)) {
      await repository.postponeOrderSchedule(schedule._id, now, 'AGENT_OFFLINE');
      continue;
    }
    if (await repository.hasActiveImportCommand(agentId)) {
      await repository.postponeOrderSchedule(schedule._id, now, 'ACTIVE_ORDER_COMMAND');
      continue;
    }
    await createLockedImportCommand({
      origin: 'SCHEDULE',
      type: extensionCommandTypes.IMPORT_NEW_ORDERS,
      shopId: schedule.shopId,
      agentId,
      numDays: 7,
      createdByAccountId: null,
      ...(agent?.provider === 'ETSY' ? { provider: 'ETSY', maxOrders: 50 } : {}),
    });
    await repository.markOrderScheduleQueued(schedule._id, now);
  }
}

async function dispatchDueFinanceSchedules(now = new Date()) {
  const schedules = (await repository.listDueFinanceSchedules(now)) || [];
  for (const schedule of schedules) {
    const agentId = schedule.agentId?._id || schedule.agentId;
    const agent = await repository.findAgentById(agentId);
    if (agent?.paused) continue;
    const nextRunAt = calculateNextRunAt({
      scheduleType: schedule.scheduleType,
      intervalMinutes: schedule.intervalMinutes,
      fixedTimes: schedule.fixedTimes,
      timezone: schedule.timezone,
      now,
    });
    if (!await repository.claimDueFinanceSchedule(schedule._id, now, nextRunAt)) continue;
    if (!isOnline(agent, now)) {
      await repository.postponeFinanceSchedule(schedule._id, now, 'AGENT_OFFLINE');
      continue;
    }
    if (await repository.hasActiveImportCommand(agentId)) {
      await repository.postponeFinanceSchedule(schedule._id, now, 'ACTIVE_IMPORT_COMMAND');
      continue;
    }
    let payload;
    if (schedule.source === 'TRANSACTIONS') {
      payload = { type: extensionCommandTypes.IMPORT_TRANSACTIONS, ...transactionWindow(schedule, now) };
    } else if (schedule.source === 'ADS') {
      payload = { type: extensionCommandTypes.IMPORT_ADS_SPEND, ...adsWindow(schedule, now) };
    } else {
      payload = { type: extensionCommandTypes.IMPORT_SETTLEMENTS };
    }
    await createLockedImportCommand({
      origin: 'SCHEDULE',
      ...payload,
      financeScheduleId: schedule._id,
      shopId: schedule.shopId,
      agentId,
      createdByAccountId: null,
      ...(agent?.provider === 'ETSY' ? { provider: 'ETSY' } : {}),
    });
    await repository.markFinanceScheduleQueued(
      schedule._id,
      now,
      schedule.source === 'TRANSACTIONS' && !schedule.lastSuccessfulDate && !schedule.backfillStartDate ? payload.dateFrom : null,
    );
  }
}

async function listOrderSchedules(auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agents = await repository.listAgents({});
  const shopIds = accessibleShopIds(auth, agents);
  return shopIds.length ? repository.listOrderSchedules({ shopIds }) : [];
}

async function listFinanceSchedules(auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agents = await repository.listAgents({});
  const shopIds = accessibleShopIds(auth, agents);
  return shopIds.length ? repository.listFinanceSchedules({ shopIds }) : [];
}

async function upsertOrderSchedule(agentId, input, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'ORDERS:WRITE');
  if (input.enabled) assertCommandGrant(auth, agent.shopId, extensionCommandTypes.IMPORT_NEW_ORDERS);
  const now = new Date();
  const existing = await repository.findOrderScheduleByAgentId(agentId);
  const runImmediately = input.enabled && !existing?.enabled;
  const nextRunAt = calculateNextRunAt({
    scheduleType: input.scheduleType,
    intervalMinutes: input.intervalMinutes,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    now,
  });
  const schedule = await repository.upsertOrderSchedule({
    shopId: agent.shopId,
    agentId: agent._id || agent.id,
    enabled: input.enabled,
    scheduleType: input.scheduleType,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    intervalMinutes: input.intervalMinutes,
    nextRunAt,
    now,
    runImmediately,
  });
  if (!runImmediately) return schedule;
  await dispatchDueOrderSchedules(now);
  return repository.findOrderScheduleByAgentId(agentId);
}

async function upsertFinanceSchedule(agentId, source, input, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'FINANCE:WRITE');
  if (input.enabled) assertCommandGrant(auth, agent.shopId, financeCommandTypes.find(type => financeSourceForCommand(type) === source));
  const now = new Date();
  const nextRunAt = calculateNextRunAt({
    scheduleType: input.scheduleType,
    intervalMinutes: input.intervalMinutes || 1440,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    now,
  });
  return repository.upsertFinanceSchedule({
    shopId: agent.shopId,
    agentId: agent._id || agent.id,
    source,
    enabled: input.enabled,
    scheduleType: input.scheduleType,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    intervalMinutes: input.intervalMinutes || 1440,
    nextRunAt,
    now,
  });
}

async function requestFinanceScheduleNow(agentId, source, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'FINANCE:WRITE');
  assertCommandGrant(auth, agent.shopId, financeCommandTypes.find(type => financeSourceForCommand(type) === source));
  assertAgentEnabled(agent);
  const schedule = await repository.findFinanceSchedule({ agentId, source });
  if (!schedule?.enabled) throw conflict('Enable this Finance schedule before requesting it');
  const now = new Date();
  if (!isOnline(agent, now)) throw conflict('Extension agent is offline');
  if (await repository.hasActiveImportCommand(agentId)) throw conflict('An import is already active for this extension agent');
  if (!await repository.requestFinanceScheduleNow(schedule._id, now)) throw conflict('Finance schedule is no longer enabled');
  await dispatchDueFinanceSchedules(now);
  return repository.findFinanceSchedule({ agentId, source });
}

async function listTrackingSchedules(auth) {
  const shopIds = (await repository.listAgents({})).map((agent) => agent.shopId).filter((shopId) => canReadShop(auth, shopId));
  return shopIds.length ? repository.listTrackingSchedules({ shopIds }) : [];
}

async function upsertTrackingSchedule(agentId, input, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'ORDERS:WRITE');
  if (input.enabled) assertCommandGrant(auth, agent.shopId, extensionCommandTypes.UPLOAD_TRACKING);
  const now = new Date();
  const nextRunAt = calculateNextRunAt({
    scheduleType: input.scheduleType,
    intervalMinutes: input.intervalMinutes || 120,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    now,
  });
  return repository.upsertTrackingSchedule({
    shopId: agent.shopId,
    agentId: agent._id || agent.id,
    enabled: input.enabled,
    scheduleType: input.scheduleType,
    fixedTimes: input.fixedTimes,
    timezone: input.timezone,
    intervalMinutes: input.intervalMinutes || 120,
    nextRunAt,
    now,
  });
}

async function requestTrackingScheduleNow(agentId, auth) {
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const agent = await repository.findAgentById(agentId);
  if (!agent) throw notFound('Extension agent not found');
  assertUserShopAccess(auth, agent.shopId, 'ORDERS:WRITE');
  assertCommandGrant(auth, agent.shopId, extensionCommandTypes.UPLOAD_TRACKING);
  const now = new Date();
  assertAgentEnabled(agent);
  if (!isOnline(agent, now)) throw conflict('Extension agent is offline');
  if (await repository.hasActiveTrackingCommand(agentId)) {
    throw conflict('A tracking upload command is already in progress for this extension agent');
  }
  const { shipmentIds, warning } = await amazonTrackingSubmissionPublic.planScheduledBatch(agent.shopId);
  if (warning) throw conflict(warning);
  if (!shipmentIds.length) {
    return {
      message: 'No pending shipments ready for upload',
      batchCount: 0,
      queued: false,
    };
  }
  const result = await amazonTrackingSubmissionPublic.createSubmission({
    shopId: agent.shopId,
    agentId,
    shipmentIds,
    allowBacklogTrackingFallback: true,
  }, auth, { scheduled: true });
  return {
    message: `Queued ${shipmentIds.length} shipments for upload to Amazon`,
    batchCount: shipmentIds.length,
    submissionId: result.id,
    queued: true,
  };
}

async function dispatchDueTrackingSchedules(now = new Date()) {
  const schedules = (await repository.listDueTrackingSchedules(now)) || [];
  for (const schedule of schedules) {
    const agentId = schedule.agentId?._id || schedule.agentId;
    const agent = await repository.findAgentById(agentId);
    if (agent?.paused) continue;
    const nextRunAt = calculateNextRunAt({
      scheduleType: schedule.scheduleType,
      intervalMinutes: schedule.intervalMinutes,
      fixedTimes: schedule.fixedTimes,
      timezone: schedule.timezone,
      now,
    });
    if (!await repository.claimDueTrackingSchedule(schedule._id, now, nextRunAt)) continue;
    if (!isOnline(agent, now)) {
      await repository.postponeTrackingSchedule(schedule._id, now, 'AGENT_OFFLINE');
      continue;
    }
    if (await repository.hasActiveTrackingCommand(agentId)) {
      await repository.postponeTrackingSchedule(schedule._id, now, 'ACTIVE_TRACKING_COMMAND');
      continue;
    }
    try {
      const { shipmentIds, warning } = await amazonTrackingSubmissionPublic.planScheduledBatch(schedule.shopId);
      if (warning) {
        await repository.postponeTrackingSchedule(schedule._id, now, warning);
        logger.warn('tracking_schedule_carrier_unmatched', { scheduleId: schedule._id, message: warning });
        continue;
      }
      if (!shipmentIds.length) {
        await repository.markTrackingScheduleQueued(schedule._id, now, { batchCount: 0 });
        continue;
      }
      await amazonTrackingSubmissionPublic.createSubmission({
        shopId: schedule.shopId,
        agentId,
        shipmentIds,
        allowBacklogTrackingFallback: true,
      }, { system: true, permissions: ['ORDERS:WRITE'] }, { scheduled: true });
      await repository.markTrackingScheduleQueued(schedule._id, now, { batchCount: shipmentIds.length });
    } catch (err) {
      logger.error('dispatch_due_tracking_submission_failed', { scheduleId: schedule._id, error: err.message });
      await repository.postponeTrackingSchedule(schedule._id, now, err.message);
    }
  }
}

async function getScheduledTransactionCoverage(shopIds, now = new Date()) {
  const [runs, enabledShops] = await Promise.all([
    repository.listScheduledTransactionRuns(shopIds),
    repository.enabledTransactionShops(shopIds),
  ]);
  const windows = [];
  const through = yesterday(now);
  for (const run of runs) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(run.dateTo) || run.dateTo > through || !Number.isFinite(Date.parse(run.dateTo))) continue;
    const expected = fullTransactionWindow(run.dateTo);
    if (run.dateFrom !== expected.dateFrom || run.deferredDateFrom !== expected.deferredDateFrom) continue;
    windows.push({
      ...expected, shopId: String(run.shopId), batchId: run.importJobId && String(run.importJobId),
      completedAt: run.completedAt, importedCount: run.result?.importedCount,
      succeeded: run.status === extensionCommandStatuses.SUCCEEDED && !run.result?.failedCount,
    });
  }
  return { through, windows, shopIds: [...new Set([...enabledShops, ...runs.map(run => run.shopId)].map(String))] };
}

module.exports = {
  getScheduledTransactionCoverage,
  heartbeat,
  setAgentPaused,
  listAgents,
  listManagementAgents,
  createCommand,
  listCommands,
  listCurrentCommands,
  queueCurrentOrderImport,
  queueCurrentAdsImport,
  claimNext,
  startCommand,
  renewCommand,
  completeCommand,
  dispatchDueOrderSchedules,
  dispatchDueFinanceSchedules,
  dispatchDueTrackingSchedules,
  listOrderSchedules,
  upsertOrderSchedule,
  listFinanceSchedules,
  upsertFinanceSchedule,
  requestFinanceScheduleNow,
  listTrackingSchedules,
  upsertTrackingSchedule,
  requestTrackingScheduleNow,
};
