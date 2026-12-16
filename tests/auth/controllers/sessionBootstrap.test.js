jest.mock('../../../src/modules/auth/services/authManager.service', () => ({ getCurrentAccount: jest.fn() }));
jest.mock('../../../src/modules/hr/public', () => ({ getMyProfile: jest.fn() }));
jest.mock('../../../src/modules/chat/public', () => ({ getUnreadCount: jest.fn() }));
jest.mock('../../../src/modules/notification/public', () => ({ getUnreadCount: jest.fn() }));
jest.mock('../../../src/modules/integration/public', () => ({ teamsChat: { getOAuthStatus: jest.fn() } }));

const auth = require('../../../src/modules/auth/services/authManager.service');
const controller = require('../../../src/modules/auth/controllers/auth.controller');
const hr = require('../../../src/modules/hr/public');
const chat = require('../../../src/modules/chat/public');
const notification = require('../../../src/modules/notification/public');
const { teamsChat } = require('../../../src/modules/integration/public');

describe('GET /api/auth/me?bootstrap=1', () => {
  const account = { _id: 'self', microsoftId: 'private', passwordHash: 'private' };
  const context = { accountId: 'self', profileSetupRequired: false };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), set: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    auth.getCurrentAccount.mockResolvedValue({ account, roles: ['USER'], permissions: ['AUTH:READ'] });
    hr.getMyProfile.mockResolvedValue({ id: 'profile-1', accountId: 'self' });
    teamsChat.getOAuthStatus.mockResolvedValue({ enabled: true, userLinked: true, grantStatus: 'CONNECTED' });
    chat.getUnreadCount.mockResolvedValue({ unreadCount: 3 });
    notification.getUnreadCount.mockResolvedValue({ unreadCount: 0 });
  });

  test('returns only the authenticated account and its app shell data', async () => {
    await controller.me({ auth: context, query: { bootstrap: '1', accountId: 'other' } }, res);
    const { data } = res.json.mock.calls[0][0];
    expect(data.account).toMatchObject({ id: 'self' });
    expect(JSON.stringify(data)).not.toContain('private');
    expect(data.permissions).toEqual(['AUTH:READ']);
    expect(data.bootstrap).toEqual({
      profile: { id: 'profile-1', accountId: 'self' },
      teams: { enabled: true, userLinked: true, grantStatus: 'CONNECTED' },
      chat: { unreadCount: 3 },
      notifications: { unreadCount: 0 },
    });
    expect(hr.getMyProfile).toHaveBeenCalledWith(context);
    expect(teamsChat.getOAuthStatus).toHaveBeenCalledWith('self', true);
    expect(chat.getUnreadCount).toHaveBeenCalledWith(context);
    expect(notification.getUnreadCount).toHaveBeenCalledWith('self');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  test.each(['passwordSetupRequired', 'mustChangePassword', 'profileSetupRequired', 'legacy'])(
    'does not read workspace data for %s',
    async (flag) => {
      await controller.me({ auth: { ...context, [flag]: true }, query: flag === 'legacy' ? {} : { bootstrap: '1' } }, res);
      expect(res.json.mock.calls[0][0].data).not.toHaveProperty('bootstrap');
      expect(hr.getMyProfile).not.toHaveBeenCalled();
      expect(teamsChat.getOAuthStatus).not.toHaveBeenCalled();
      expect(chat.getUnreadCount).not.toHaveBeenCalled();
      expect(notification.getUnreadCount).not.toHaveBeenCalled();
    },
  );

  test('omits failed or slow sections without blocking session restoration', async () => {
    jest.useFakeTimers();
    try {
      chat.getUnreadCount.mockRejectedValue(new Error('internal chat failure'));
      teamsChat.getOAuthStatus.mockReturnValue(new Promise(() => {}));
      const pending = controller.me({ auth: context, query: { bootstrap: '1' } }, res);
      await jest.advanceTimersByTimeAsync(2000);
      await pending;
      expect(res.json.mock.calls[0][0].data.bootstrap).toEqual({
        profile: { id: 'profile-1', accountId: 'self' },
        notifications: { unreadCount: 0 },
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
