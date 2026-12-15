const config = require('../../../src/config');
const authManager = require('../../../src/modules/auth/services/authManager.service');
const authController = require('../../../src/modules/auth/controllers/auth.controller');

jest.mock('../../../src/modules/auth/services/authManager.service');
jest.mock('../../../src/modules/shop/public', () => ({ assertShopIsActive: jest.fn() }));

describe('authController', () => {
  test('extension me returns only its token-scoped active shop, not an account or raw shop', async () => {
    const shopPort = require('../../../src/modules/shop/public');
    shopPort.assertShopIsActive.mockResolvedValue({ _id: '507f1f77bcf86cd799439011', name: 'Etsy test', code: 'ET01', privateField: 'hidden' });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await authController.me({ query: { bootstrap: '1' }, auth: { tokenType: 'EXTENSION', scopes: [{ scopeType: 'shop', scopeId: '507f1f77bcf86cd799439011' }] } }, res);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { tokenType: 'EXTENSION', shop: { id: '507f1f77bcf86cd799439011', name: 'Etsy test' } } });
    expect(authManager.getCurrentAccount).not.toHaveBeenCalled();
  });

  test('extension me rejects a missing shop scope', async () => {
    await expect(authController.me({ auth: { tokenType: 'EXTENSION', scopes: [] } }, { status: jest.fn().mockReturnThis(), json: jest.fn() })).rejects.toMatchObject({ statusCode: 403 });
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('enabled registration forwards bounded request context without changing the payload', async () => {
    const previous = config.auth.registerEnabled;
    config.auth.registerEnabled = true;
    authManager.register.mockResolvedValue({ account: { id: 'account-id' } });
    const req = {
      body: { email: 'new@example.com', password: 'valid-password' },
      id: 'register-request',
      ip: '127.0.0.5',
      get: jest.fn().mockReturnValue('register-agent'),
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    try {
      await authController.register(req, res);
    } finally {
      config.auth.registerEnabled = previous;
    }

    expect(authManager.register).toHaveBeenCalledWith(
      'new@example.com', 'valid-password', undefined,
      { requestId: 'register-request', ipAddress: '127.0.0.5', userAgent: 'register-agent' },
    );
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('login forwards an employee code identifier to auth manager', async () => {
    authManager.login.mockResolvedValue({ accessToken: 'access', refreshToken: 'refresh' });
    const req = {
      body: { identifier: 'J2501', password: 'secret' },
      id: 'request-id',
      ip: '127.0.0.1',
      get: jest.fn().mockReturnValue('test-agent'),
    };
    const res = {
      cookie: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await authController.login(req, res);

    expect(authManager.login).toHaveBeenCalledWith('J2501', 'secret', {
      requestId: 'request-id',
      ipAddress: '127.0.0.1',
      userAgent: 'test-agent',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.cookie).toHaveBeenCalledWith('refreshToken', 'refresh', expect.objectContaining({
      httpOnly: true,
      sameSite: 'lax',
    }));
    expect(res.json.mock.calls[0][0].data.refreshToken).toBeUndefined();
  });

  test('changeOwnPassword validates and returns a safe account DTO', async () => {
    authManager.changeOwnPassword.mockResolvedValue({
      _id: '507f1f77bcf86cd799439011',
      email: 'staff@example.com',
      status: 'active',
      mustChangePassword: false,
      passwordHash: 'secret-hash',
      passwordSalt: 'secret-salt',
    });
    const req = {
      auth: { accountId: '507f1f77bcf86cd799439011' },
      body: { currentPassword: '123456', newPassword: 'NewStrongPassword1!' },
      id: 'change-password-request',
      ip: '127.0.0.1',
      get: jest.fn().mockReturnValue('change-password-agent'),
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await authController.changeOwnPassword(req, res);

    expect(authManager.changeOwnPassword).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011', req.body,
      {
        requestId: 'change-password-request',
        ipAddress: '127.0.0.1',
        userAgent: 'change-password-agent',
      },
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data).toEqual(expect.objectContaining({
      id: '507f1f77bcf86cd799439011',
      mustChangePassword: false,
    }));
    expect(res.json.mock.calls[0][0].data.passwordHash).toBeUndefined();
    expect(res.json.mock.calls[0][0].data.passwordSalt).toBeUndefined();
  });

  test.each([
    ['refresh', { refreshToken: 'refresh-token' }, 'refreshSession', 200],
    ['logout', { refreshToken: 'refresh-token' }, 'logout', 204],
  ])('%s forwards request context separately', async (method, body, serviceMethod, status) => {
    authManager[serviceMethod].mockResolvedValue({ accessToken: 'access', refreshToken: 'next-refresh' });
    const req = {
      body,
      id: `${method}-request`,
      ip: '127.0.0.2',
      get: jest.fn().mockReturnValue(`${method}-agent`),
    };
    const res = {
      cookie: jest.fn(),
      clearCookie: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      send: jest.fn(),
    };

    await authController[method](req, res);

    expect(authManager[serviceMethod]).toHaveBeenCalledWith('refresh-token', {
      requestId: `${method}-request`,
      ipAddress: '127.0.0.2',
      userAgent: `${method}-agent`,
    });
    expect(res.status).toHaveBeenCalledWith(status);
  });

  test('me maps auth account through DTO and does not leak password fields', async () => {
    authManager.getCurrentAccount.mockResolvedValue({
      account: {
        _id: '507f1f77bcf86cd799439011',
        email: 'admin@example.com',
        passwordHash: 'secret-hash',
        passwordSalt: 'secret-salt',
        status: 'active',
      },
      roles: ['ADMIN'],
      permissions: ['AUTH:READ'],
      scopes: [
        {
          assignmentId: 'global-assignment',
          scopeType: 'global',
          scopeId: null,
          roles: ['ADMIN'],
          permissions: ['AUTH:READ'],
        },
        {
          assignmentId: 'team-assignment',
          scopeType: 'team',
          scopeId: '507f1f77bcf86cd799439088',
          roles: ['LEADER'],
          permissions: ['TEAM_MEMBERS:READ'],
        },
      ],
    });
    const req = {
      auth: {
        accountId: '507f1f77bcf86cd799439011',
        profileSetupRequired: true,
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await authController.me(req, res);

    const response = res.json.mock.calls[0][0];
    expect(response.data.account).toEqual(expect.objectContaining({
      id: '507f1f77bcf86cd799439011',
      email: 'admin@example.com',
      status: 'active',
    }));
    expect(response.data.account.passwordHash).toBeUndefined();
    expect(response.data.account.passwordSalt).toBeUndefined();
    expect(response.data).not.toHaveProperty('profile');
    expect(response.data.profileSetupRequired).toBe(true);
    expect(response.data.roles).toEqual(['ADMIN']);
    expect(response.data.permissions).toEqual(['AUTH:READ']);
    expect(response.data.scopes).toEqual([expect.objectContaining({
      assignmentId: 'team-assignment',
      scopeType: 'team',
    })]);
  });

  test('googleLogin validates idToken and forwards to authManager.loginWithGoogle', async () => {
    authManager.loginWithGoogle.mockResolvedValue({
      accessToken: 'google-access-token',
      refreshToken: 'google-refresh-token',
      account: { id: 'account-123', email: 'test@gmail.com' },
    });
    const req = {
      body: { idToken: 'valid-google-id-token' },
      id: 'req-google-1',
      ip: '192.168.1.1',
      get: jest.fn().mockReturnValue('google-client-agent'),
    };
    const res = {
      cookie: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await authController.googleLogin(req, res);

    expect(authManager.loginWithGoogle).toHaveBeenCalledWith({ idToken: 'valid-google-id-token' }, {
      requestId: 'req-google-1',
      ipAddress: '192.168.1.1',
      userAgent: 'google-client-agent',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.cookie).toHaveBeenCalledWith('refreshToken', 'google-refresh-token', expect.any(Object));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        accessToken: 'google-access-token',
        tokenType: 'Bearer',
      }),
    }));
  });

  test('microsoftLogin validates idToken and forwards to authManager.loginWithMicrosoft', async () => {
    authManager.loginWithMicrosoft.mockResolvedValue({
      accessToken: 'ms-access-token',
      refreshToken: 'ms-refresh-token',
      account: { id: 'account-456', email: 'employee@lngwork.co' },
    });
    const req = {
      body: { idToken: 'valid-ms-id-token' },
      id: 'req-ms-1',
      ip: '192.168.1.2',
      get: jest.fn().mockReturnValue('ms-client-agent'),
    };
    const res = {
      cookie: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await authController.microsoftLogin(req, res);

    expect(authManager.loginWithMicrosoft).toHaveBeenCalledWith('valid-ms-id-token', {
      requestId: 'req-ms-1',
      ipAddress: '192.168.1.2',
      userAgent: 'ms-client-agent',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.cookie).toHaveBeenCalledWith('refreshToken', 'ms-refresh-token', expect.any(Object));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        accessToken: 'ms-access-token',
        tokenType: 'Bearer',
      }),
    }));
  });
});
