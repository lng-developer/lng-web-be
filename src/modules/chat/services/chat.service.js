const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const authPublic = require('../../auth/public');
const hrPublic = require('../../hr/public');
const mediaPublic = require('../../media/public');
const chatEvents = require('../events');
const conversationRepository = require('../repositories/conversation.repository');
const messageRepository = require('../repositories/message.repository');
const { toConversationDto, toConversationListDto, toMessageDto, toMessageListDto } = require('../dtos/chat.dto');
const {
  chatReadablePermissions,
  chatWritablePermissions,
} = require('../constants/chat.constants');

function toId(value) {
  return value ? String(value._id || value.id || value) : null;
}

function forbidden() {
  return new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

function notFound(resource) {
  return new AppError(`${resource} not found`, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
}

function uniqueIds(values = []) {
  return [...new Set((values || []).filter(Boolean).map(String))];
}

function normalizeIdempotencyKey(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function toExistingMessageDto(message) {
  return toMessageDto(message, await assetsById(message.assetIds));
}

function directKeyFor(accountIds = []) {
  return uniqueIds(accountIds).sort().join(':');
}

function canAccessShop(authContext = {}, shopId, permissions) {
  if (!shopId) return true;
  return permissions.some((permission) => authPublic.canAccessScope(
    authContext,
    permission,
    { scopeType: 'shop', scopeId: shopId },
  ));
}

const resourceRead = {
  ORDER: 'ORDERS:READ',
  ORDER_ITEM: 'ORDERS:READ',
  PRODUCTION_TASK: 'PRODUCTION:READ',
  VENDOR_SUBMISSION: 'VENDOR_SUBMISSIONS:READ',
  SHOP: 'SHOPS:READ_DETAIL',
  TEAM: 'TEAMS:READ',
};

function canChat(auth, action, conversation) {
  const scope = conversation.shopId ? { scopeType: 'shop', scopeId: String(conversation.shopId) } : { scopeType: 'own' };
  if (!authPublic.canAction(auth, action, scope)) return false;
  const type = conversation.relatedResource?.id ? conversation.relatedResource.type : conversation.type;
  if (type === 'DIRECT') return !conversation.relatedResource?.id;
  const resource = resourceRead[type];
  if (!resource) return false;
  if (type === 'TEAM') {
    return Boolean(conversation.relatedResource?.id)
      && authPublic.canAction(auth, resource, { scopeType: 'team', scopeId: conversation.relatedResource.id });
  }
  return Boolean(conversation.shopId) && authPublic.canAction(auth, resource, scope);
}

async function visibleIds(auth) {
  if (!auth.actionRbac) return undefined;
  const candidates = await conversationRepository.listAccessForAccount(auth.accountId);
  return candidates.filter(item => canChat(auth, 'CHAT:LIST_CONVERSATIONS', item)).map(item => item._id);
}

function canAccessConversation(conversation, authContext = {}, permissions, action) {
  if (authContext.isSystem) return true;
  const accountId = String(authContext.accountId || '');
  const participants = (conversation.participantAccountIds || []).map(String);
  if (authContext.actionRbac) return participants.includes(accountId) && canChat(authContext, action, conversation);
  const isParticipant = participants.length === 0 || participants.includes(accountId);
  return isParticipant && canAccessShop(authContext, conversation.shopId, permissions);
}

async function loadConversation(conversationId, authContext, permissions, action = 'CHAT:READ_MESSAGES') {
  assertValidObjectId(conversationId, 'conversationId');
  const conversation = await conversationRepository.findById(conversationId);
  if (!conversation) throw notFound('Conversation');
  if (!canAccessConversation(conversation, authContext, permissions, action)) throw forbidden();
  return conversation;
}

async function canReadConversation(conversationId, authContext = {}) {
  try {
    await loadConversation(conversationId, authContext, chatReadablePermissions);
    return true;
  } catch (_error) {
    return false;
  }
}

async function listConversations(query = {}, authContext = {}) {
  const result = await conversationRepository.listForAccount(authContext.accountId, query, await visibleIds(authContext));
  const states = await messageRepository.summarizeConversationStates(
    result.items.map((conversation) => conversation._id),
    authContext.accountId,
  );
  return toConversationListDto({
    ...result,
    items: result.items.map((conversation) => ({
      ...conversation,
      ...states.get(String(conversation._id)),
      ...(authContext.actionRbac && !canChat(authContext, 'CHAT:READ_MESSAGES', conversation)
        ? { lastMessagePreview: null, lastMessageSenderAccountId: null } : {}),
    })),
  });
}

async function listParticipants(query = {}, authContext = {}, onlineAccountIds = new Set()) {
  const matchingAccountIds = query.search?.trim()
    ? await hrPublic.searchChatProfileAccountIds(query)
    : [];
  const result = await authPublic.listChatDirectory({ ...query, matchingAccountIds });
  const profiles = await hrPublic.listEmployeeProfilesByAccountIds((result.items || []).map((account) => account.id));
  const profilesByAccountId = new Map(profiles.map((profile) => [String(profile.accountId), profile]));
  const currentAccountId = String(authContext.accountId || '');
  return {
    ...result,
    items: (result.items || [])
      .filter((account) => String(account.id) !== currentAccountId)
      .map((account) => {
        const profile = profilesByAccountId.get(String(account.id));
        return {
          ...account,
          displayName: profile?.displayName || profile?.fullName || null,
          fullName: profile?.fullName || null,
          employeeCode: profile?.employeeCode || null,
          avatarUrl: profile?.avatarUrl || null,
          presence: (!authContext.actionRbac || authPublic.canAction(authContext, 'CHAT:READ_PRESENCE'))
            && onlineAccountIds.has(String(account.id)) ? 'ONLINE' : 'OFFLINE',
        };
      })
      .sort((left, right) => {
        if (left.presence !== right.presence) return left.presence === 'ONLINE' ? -1 : 1;
        return String(left.displayName || left.fullName || left.employeeCode || left.email || '').localeCompare(
          String(right.displayName || right.fullName || right.employeeCode || right.email || '')
        );
      }),
  };
}

async function createConversation(payload = {}, authContext = {}) {
  const participantAccountIds = uniqueIds([
    authContext.accountId,
    ...(payload.participantAccountIds || []),
  ]);
  if (authContext.actionRbac) {
    if (payload.relatedResource?.id && payload.relatedResource.type !== payload.type) throw forbidden();
    if (!canChat(authContext, 'CHAT:CREATE_CONVERSATION', payload)) throw forbidden();
  } else if (payload.shopId && !canAccessShop(authContext, payload.shopId, chatWritablePermissions)) throw forbidden();
  const directKey = payload.type === 'DIRECT' ? directKeyFor(participantAccountIds) : null;
  if (directKey) {
    const existing = await conversationRepository.findByDirectKey(directKey);
    if (existing) {
      if (authContext.actionRbac && !canChat(authContext, 'CHAT:CREATE_CONVERSATION', existing)) throw forbidden();
      return toConversationDto(authContext.actionRbac ? { ...existing, lastMessagePreview: null } : existing);
    }
  }

  return toConversationDto(await conversationRepository.create({
    type: payload.type,
    title: payload.title || null,
    shopId: payload.shopId || null,
    relatedResource: payload.relatedResource || null,
    participantAccountIds,
    directKey,
    createdBy: authContext.accountId || null,
  }));
}

async function listMessages(conversationId, query = {}, authContext = {}) {
  await loadConversation(conversationId, authContext, chatReadablePermissions);
  const result = await messageRepository.listByConversation(conversationId, query);
  const ids = (result.items || []).flatMap((message) => message.assetIds || []);
  const replyIds = uniqueIds((result.items || []).map((message) => message.replyToMessageId));
  const [assets, targets] = await Promise.all([
    assetsById(ids),
    replyIds.length ? messageRepository.findReplyTargets(conversationId, replyIds) : [],
  ]);
  return toMessageListDto(result, assets, new Map(targets.map((target) => [toId(target), target])));
}

async function assertAssetsReady(assetIds = []) {
  const ids = uniqueIds(assetIds);
  await Promise.all(ids.map((assetId) => mediaPublic.assertMediaAssetReady(assetId)));
  return ids;
}

async function assetsById(assetIds = []) {
  const ids = uniqueIds(assetIds);
  if (!ids.length) return new Map();
  const assets = await mediaPublic.getAssetsByIds(ids);
  return new Map((assets || []).map((asset) => [toId(asset), asset]));
}

async function sendMessage(conversationId, payload = {}, authContext = {}, options = {}) {
  const conversation = await loadConversation(conversationId, authContext, chatWritablePermissions, 'CHAT:SEND_MESSAGE');
  if (payload.replyToMessageId && authContext.actionRbac && !canChat(authContext, 'CHAT:READ_MESSAGES', conversation)) throw forbidden();
  const idempotencyKey = normalizeIdempotencyKey(options.idempotencyKey);
  if (idempotencyKey) {
    const existing = await messageRepository.findByIdempotencyKey(idempotencyKey);
    if (existing) return toExistingMessageDto(existing);
  }
  const replyTargets = new Map();
  if (payload.replyToMessageId) {
    assertValidObjectId(payload.replyToMessageId, 'replyToMessageId');
    const target = await messageRepository.findById(payload.replyToMessageId);
    if (!target || target.deletedAt || toId(target.conversationId) !== String(conversationId)) {
      throw notFound('Reply message');
    }
    replyTargets.set(toId(target), target);
  }
  const assetIds = await assertAssetsReady(payload.assetIds);
  if (assetIds.length) await mediaPublic.attachAssetsToChat(assetIds, conversationId);
  const mentions = uniqueIds(payload.mentions);
  let message;
  try {
    message = await messageRepository.create({
      conversationId,
      senderAccountId: authContext.accountId,
      body: payload.body || '',
      assetIds,
      mentions,
      replyToMessageId: payload.replyToMessageId || null,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(payload.createdAt ? { createdAt: new Date(payload.createdAt) } : {}),
    });
  } catch (error) {
    if (!idempotencyKey || error?.code !== 11000) throw error;
    const existing = await messageRepository.findByIdempotencyKey(idempotencyKey);
    if (!existing) throw error;
    return toExistingMessageDto(existing);
  }
  const updatedConversation = await conversationRepository.updateLastMessage(conversationId, message);

  const messageDto = toMessageDto(message, await assetsById(assetIds), replyTargets);
  chatEvents.emit('message.created', {
    conversation: toConversationDto(updatedConversation || conversation),
    message: messageDto,
    source: options.source || payload.source || null,
  });
  return messageDto;
}

async function markRead(conversationId, authContext = {}) {
  await loadConversation(conversationId, authContext, chatReadablePermissions, 'CHAT:MARK_READ');
  const readState = await messageRepository.markRead(conversationId, authContext.accountId, new Date());
  const state = {
    conversationId: toId(readState.conversationId),
    accountId: toId(readState.accountId),
    lastReadAt: readState.lastReadAt,
  };
  chatEvents.emit('message.read', state);
  return state;
}

async function getUnreadCount(authContext = {}) {
  const ids = await visibleIds(authContext) || (await conversationRepository.listIdsForAccount(authContext.accountId)).map((item) => item._id);
  const states = await messageRepository.summarizeConversationStates(ids, authContext.accountId);
  return { unreadCount: [...states.values()].reduce((total, state) => total + state.unreadCount, 0) };
}

async function findDirectConversation(participantAccountIds = []) {
  const directKey = directKeyFor(participantAccountIds);
  if (!directKey) return null;
  const conversation = await conversationRepository.findByDirectKey(directKey);
  return conversation ? toConversationDto(conversation) : null;
}

async function getConversationById(conversationId) {
  assertValidObjectId(conversationId, 'conversationId');
  const conversation = await conversationRepository.findById(conversationId);
  return conversation ? toConversationDto(conversation) : null;
}

module.exports = {
  canReadConversation,
  createConversation,
  findDirectConversation,
  getConversationById,
  listConversations,
  listParticipants,
  listMessages,
  markRead,
  getUnreadCount,
  sendMessage,
};
