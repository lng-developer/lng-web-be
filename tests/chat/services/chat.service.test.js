jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
  canAction: require('../../../src/modules/auth/services/actionAccess.service').canAction,
  listChatDirectory: jest.fn(),
}));

jest.mock('../../../src/modules/media/public', () => ({
  assertMediaAssetReady: jest.fn(),
  attachAssetsToChat: jest.fn(),
  getAssetsByIds: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({
  listEmployeeProfilesByAccountIds: jest.fn(),
  searchChatProfileAccountIds: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../../src/modules/notification/public', () => ({
  notify: jest.fn(),
}));

jest.mock('../../../src/modules/chat/repositories/conversation.repository', () => ({
  create: jest.fn(),
  findByDirectKey: jest.fn(),
  findById: jest.fn(),
  listForAccount: jest.fn(),
  listAccessForAccount: jest.fn(),
  listIdsForAccount: jest.fn(),
  updateLastMessage: jest.fn(),
}));

jest.mock('../../../src/modules/chat/repositories/message.repository', () => ({
  create: jest.fn(),
  findByIdempotencyKey: jest.fn(),
  listByConversation: jest.fn(),
  findById: jest.fn(),
  findReplyTargets: jest.fn(),
  markRead: jest.fn(),
  summarizeConversationStates: jest.fn(),
}));

const authPublic = require('../../../src/modules/auth/public');
const hrPublic = require('../../../src/modules/hr/public');
const mediaPublic = require('../../../src/modules/media/public');
const notificationPublic = require('../../../src/modules/notification/public');
const conversationRepository = require('../../../src/modules/chat/repositories/conversation.repository');
const messageRepository = require('../../../src/modules/chat/repositories/message.repository');
const service = require('../../../src/modules/chat/services/chat.service');
const chatEvents = require('../../../src/modules/chat/events');

const conversationId = '660000000000000000000001';
const accountId = '660000000000000000000002';
const mentionId = '660000000000000000000003';
const assetId = '660000000000000000000004';
const shopId = '660000000000000000000005';

describe('chat service', () => {
  test('conversation metadata does not re-expose the sender after preview redaction', async () => {
    const auth = { accountId, actionRbac: true, permissions: ['CHAT:LIST_CONVERSATIONS'] };
    const room = { _id: conversationId, type: 'DIRECT', lastMessagePreview: 'restricted', participantAccountIds: [accountId] };
    conversationRepository.listAccessForAccount.mockResolvedValueOnce([room]);
    conversationRepository.listForAccount.mockResolvedValueOnce({ items: [room] });
    messageRepository.summarizeConversationStates.mockResolvedValueOnce(
      new Map([[conversationId, { lastMessageSenderAccountId: mentionId, unreadCount: 2 }]]),
    );
    const result = await service.listConversations({}, auth);
    expect(result.items[0]).toMatchObject({ lastMessagePreview: null, lastMessageSenderAccountId: null, unreadCount: 2 });
  });

  test('direct room membership and message grants are independent', async () => {
    conversationRepository.findById.mockResolvedValue({ type: 'DIRECT', participantAccountIds: [accountId] });
    const auth = { actionRbac: true, accountId, permissions: ['CHAT:READ_MESSAGES', 'ORDERS:WRITE'] };
    expect(await service.canReadConversation(conversationId, auth)).toBe(true);
    await expect(service.sendMessage(conversationId, { body: 'hello' }, auth)).rejects.toMatchObject({ statusCode: 403 });
    conversationRepository.findById.mockResolvedValue({ type: 'DIRECT', participantAccountIds: [] });
    expect(await service.canReadConversation(conversationId, auth)).toBe(false);
  });

  test.each([null, { conversationId: 'other' }, { conversationId, deletedAt: new Date() }])('rejects unavailable reply targets before creating or attaching anything: %p', async (target) => {
    messageRepository.findById.mockResolvedValue(target);
    await expect(service.sendMessage(conversationId, { body: 'reply', assetIds: [assetId], replyToMessageId: assetId }, { accountId })).rejects.toMatchObject({ statusCode: 404 });
    expect(messageRepository.create).not.toHaveBeenCalled();
    expect(mediaPublic.attachAssetsToChat).not.toHaveBeenCalled();
  });
  test('returns a bounded reply quote on send and on history even outside the page', async () => {
    const target = { _id: assetId, conversationId, senderAccountId: mentionId, body: 'Original', assetIds: [] };
    messageRepository.findById.mockResolvedValue(target);
    messageRepository.create.mockImplementationOnce(async (payload) => ({ ...payload, _id: shopId }));
    const sent = await service.sendMessage(conversationId, { body: 'reply', replyToMessageId: assetId }, { accountId });
    expect(sent.replyToMessage).toEqual({ id: assetId, senderAccountId: mentionId, body: 'Original', attachmentCount: 0 });
    messageRepository.listByConversation.mockResolvedValue({ items: [{ _id: shopId, conversationId, replyToMessageId: assetId }], pagination: { total: 1 } });
    messageRepository.findReplyTargets.mockResolvedValue([target]);
    const history = await service.listMessages(conversationId, {}, { accountId });
    expect(history.items[0].replyToMessage).toEqual(sent.replyToMessage);
    expect(messageRepository.findReplyTargets).toHaveBeenCalledWith(conversationId, [assetId]);
  });
  test('counts unread messages beyond the eight preview conversations', async () => {
    const ids = Array.from({ length: 12 }, (_, index) => ({ _id: String(index) }));
    conversationRepository.listIdsForAccount.mockResolvedValue(ids);
    messageRepository.summarizeConversationStates.mockResolvedValue(new Map(ids.map((item) => [item._id, { unreadCount: 2 }])));
    expect(await service.getUnreadCount({ accountId })).toEqual({ unreadCount: 24 });
    expect(conversationRepository.listIdsForAccount).toHaveBeenCalledWith(accountId);
    expect(messageRepository.summarizeConversationStates).toHaveBeenCalledWith(ids.map((item) => item._id), accountId);
  });
  beforeEach(() => {
    jest.clearAllMocks();
    authPublic.canAccessScope.mockReturnValue(true);
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([]);
    mediaPublic.assertMediaAssetReady.mockResolvedValue({ _id: assetId });
    mediaPublic.attachAssetsToChat.mockResolvedValue(undefined);
    mediaPublic.getAssetsByIds.mockResolvedValue([{
      _id: assetId,
      originalFilename: 'proof.png',
      mimeType: 'image/png',
      size: 1234,
    }]);
    conversationRepository.findById.mockResolvedValue({
      _id: conversationId,
      shopId,
      participantAccountIds: [accountId, mentionId],
    });
    messageRepository.create.mockResolvedValue({
      _id: '660000000000000000000006',
      conversationId,
      senderAccountId: accountId,
      body: 'hello',
      assetIds: [assetId],
      mentions: [mentionId],
      createdAt: new Date('2026-08-11T00:00:00.000Z'),
    });
  });

  test('sendMessage keeps mentions in chat without creating bell notifications', async () => {
    const result = await service.sendMessage(conversationId, {
      body: 'hello',
      assetIds: [assetId],
      mentions: [mentionId],
    }, { accountId });

    expect(authPublic.canAccessScope).toHaveBeenCalledWith(expect.any(Object), expect.any(String), {
      scopeType: 'shop',
      scopeId: shopId,
    });
    expect(mediaPublic.assertMediaAssetReady).toHaveBeenCalledWith(assetId);
    expect(mediaPublic.attachAssetsToChat).toHaveBeenCalledWith([assetId], conversationId);
    expect(messageRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      conversationId,
      senderAccountId: accountId,
      assetIds: [assetId],
    }));
    expect(notificationPublic.notify).not.toHaveBeenCalled();
    expect(result.body).toBe('hello');
    expect(result.assets[0]).toMatchObject({
      id: assetId,
      originalFilename: 'proof.png',
      mimeType: 'image/png',
      downloadUrl: `/api/media/assets/${assetId}/download`,
    });
  });

  test('returns the existing message without publishing it again for an idempotency key', async () => {
    const existing = {
      _id: '660000000000000000000007',
      conversationId,
      senderAccountId: accountId,
      body: 'Hello from Teams',
      assetIds: [],
      mentions: [],
      replyToMessageId: null,
    };
    messageRepository.findByIdempotencyKey.mockResolvedValue(existing);
    const listener = jest.fn();
    chatEvents.once('message.created', listener);

    await expect(service.sendMessage(
      conversationId,
      { body: 'Hello from Teams' },
      { accountId, isSystem: true },
      { idempotencyKey: 'teams:chat-1:message-1' },
    )).resolves.toMatchObject({ id: existing._id, body: existing.body });

    expect(messageRepository.create).not.toHaveBeenCalled();
    expect(conversationRepository.updateLastMessage).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  test('listParticipants delegates to auth public directory and excludes the current account', async () => {
    hrPublic.searchChatProfileAccountIds.mockResolvedValueOnce([accountId]);
    authPublic.listChatDirectory.mockResolvedValue({
      items: [
        { id: accountId, email: 'admin@lng.co' },
        { id: mentionId, email: 'user@lng.co' },
      ],
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([
      { accountId: mentionId, employeeCode: 'J2506' },
    ]);

    const result = await service.listParticipants({ search: 'user' }, { accountId }, new Set([accountId]));

    expect(hrPublic.searchChatProfileAccountIds).toHaveBeenCalledWith({ search: 'user' });
    expect(authPublic.listChatDirectory).toHaveBeenCalledWith({ search: 'user', matchingAccountIds: [accountId] });
    expect(result.items[0].email).toBe('user@lng.co');
    expect(result.items[0].employeeCode).toBe('J2506');
    expect(result.items[0].presence).toBe('OFFLINE');
    expect(result.items).toHaveLength(1);
  });

  test('listParticipants sorts online accounts before offline accounts', async () => {
    authPublic.listChatDirectory.mockResolvedValue({
      items: [
        { id: mentionId, email: 'z-offline@lng.co' },
        { id: assetId, email: 'a-online@lng.co' },
      ],
    });

    const result = await service.listParticipants({}, { accountId }, new Set([assetId]));

    expect(result.items.map((item) => item.email)).toEqual(['a-online@lng.co', 'z-offline@lng.co']);
  });

  test('createConversation reuses an existing direct conversation for the same participants', async () => {
    conversationRepository.findByDirectKey.mockResolvedValue({
      _id: conversationId,
      type: 'DIRECT',
      participantAccountIds: [accountId, mentionId],
    });

    const result = await service.createConversation({
      type: 'DIRECT',
      participantAccountIds: [mentionId],
    }, { accountId });

    expect(conversationRepository.findByDirectKey).toHaveBeenCalledWith(`${accountId}:${mentionId}`);
    expect(conversationRepository.create).not.toHaveBeenCalled();
    expect(result.id).toBe(conversationId);
  });

  test('sendMessage rejects non-participants', async () => {
    await expect(service.sendMessage(conversationId, { body: 'nope' }, {
      accountId: '660000000000000000000099',
    })).rejects.toMatchObject({ statusCode: 403 });
  });

  test('markRead publishes the persisted read state for the current account', async () => {
    const state = { conversationId, accountId, lastReadAt: new Date() };
    messageRepository.markRead.mockResolvedValue(state);
    const listener = jest.fn();
    chatEvents.once('message.read', listener);
    expect(await service.markRead(conversationId, { accountId })).toEqual(state);
    expect(listener).toHaveBeenCalledWith(state);
  });
});
