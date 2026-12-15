jest.mock('../../../src/modules/notification/models/notification.model', () => ({
  find: jest.fn(), countDocuments: jest.fn().mockResolvedValue(0), updateMany: jest.fn().mockResolvedValue({}),
}));
const Notification = require('../../../src/modules/notification/models/notification.model');
const repository = require('../../../src/modules/notification/repositories/notification.repository');

test.each([false, true])('lists newest first and excludes chat for unreadOnly=%s', async (unreadOnly) => {
  const query = { sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]) };
  Notification.find.mockReturnValue(query);
  await repository.listForRecipient({ recipientAccountId: 'owner', unreadOnly });
  const filter = {
    recipientAccountId: 'owner',
    type: { $nin: ['CHAT_MESSAGE', 'CHAT_MENTION'] },
    ...(unreadOnly ? { readAt: null } : {}),
  };
  expect(Notification.find).toHaveBeenLastCalledWith(filter);
  expect(Notification.countDocuments).toHaveBeenLastCalledWith(filter);
  expect(query.sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
});

test('excludes chat history from unread totals and mark-all-read', async () => {
  await repository.countUnreadForRecipient('owner');
  await repository.markAllReadForRecipient('owner', new Date());
  const filter = expect.objectContaining({ recipientAccountId: 'owner', type: { $nin: ['CHAT_MESSAGE', 'CHAT_MENTION'] } });
  expect(Notification.countDocuments).toHaveBeenLastCalledWith(filter);
  expect(Notification.updateMany).toHaveBeenCalledWith(filter, expect.any(Object));
});
