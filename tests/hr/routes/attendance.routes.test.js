const http = require('http');
const express = require('express');
const errorHandler = require('../../../src/middlewares/errorHandler');

jest.mock('../../../src/modules/auth/public', () => {
  const AppError = require('../../../src/shared/errors/appError');
  const errorCodes = require('../../../src/shared/constants/errorCodes');
  const httpStatus = require('../../../src/shared/constants/httpStatus');

  return {
    authenticate: (req, _res, next) => {
      req.auth = JSON.parse(req.headers['x-auth-context'] || '{"permissions":[]}');
      next();
    },
    authorizeAnyPermission: (...permissions) => (req, _res, next) => (
      permissions.some((permission) => [
        ...(req.auth.permissions || []),
        ...(req.auth.scopes || []).flatMap((scope) => scope.permissions || []),
      ].includes(permission))
        ? next()
        : next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR))
    ),
    authorizeAnyGlobalPermission: (...permissions) => (req, _res, next) => (
      permissions.some((permission) => (req.auth.permissions || []).includes(permission))
        ? next()
        : next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR))
    ),
    authorizeScopedPermission: (permission, scope) => (req, _res, next) => (
      scope?.scopeType === 'global' && (req.auth.permissions || []).includes(permission)
        ? next()
        : next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR))
    ),
  };
});
jest.mock('../../../src/modules/hr/services/attendance.service', () => ({
  adjustAttendance: jest.fn(),
  checkIn: jest.fn(),
  checkOut: jest.fn(),
  getMyAttendanceSummary: jest.fn(),
  listAttendance: jest.fn(),
  listMonthMatrix: jest.fn(),
}));

const service = require('../../../src/modules/hr/services/attendance.service');
const router = require('../../../src/modules/hr/routes');

function createServer() {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use(errorHandler);
  return http.createServer(app);
}

function request(server, { method, path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    server.listen(0, () => {
      const payload = body ? JSON.stringify(body) : undefined;
      const req = http.request({
        method,
        port: server.address().port,
        path,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (res) => {
        let responseBody = '';
        res.on('data', (chunk) => { responseBody += chunk; });
        res.on('end', () => server.close(() => resolve({
          statusCode: res.statusCode,
          body: responseBody && String(res.headers['content-type'] || '').includes('application/json')
            ? JSON.parse(responseBody)
            : responseBody || null,
        })));
      });
      req.on('error', (error) => server.close(() => reject(error)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('attendance routes', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns a monthly summary for the signed-in employee', async () => {
    const auth = { accountId: 'a1', permissions: [] };
    const summary = { payableWorkDays: 2.5, approvedOvertimeMinutes: 90, annualLeaveDays: 3.5 };
    service.getMyAttendanceSummary.mockResolvedValue(summary);

    const response = await request(createServer(), {
      method: 'GET',
      path: '/attendance/me/summary?month=7&year=2026',
      headers: { 'X-Auth-Context': JSON.stringify(auth) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body.data).toEqual(summary);
    expect(service.getMyAttendanceSummary).toHaveBeenCalledWith({ month: 7, year: 2026 }, auth);
  });

  test.each(['month=13&year=2026', 'month=7&year=2026&profileId=660000000000000000000001'])(
    'rejects an invalid self summary scope or period (%s)',
    async (query) => {
      const response = await request(createServer(), { method: 'GET', path: `/attendance/me/summary?${query}` });

      expect(response.statusCode).toBe(400);
      expect(service.getMyAttendanceSummary).not.toHaveBeenCalled();
    },
  );

  test('takes a dashboard exception and date only through the existing attendance read gate', async () => {
    const path = '/attendance?dateFrom=2026-07-18&dateTo=2026-07-18&exception=MISSING_CHECK_OUT';
    const auth = { permissions: [], scopes: [{ scopeType: 'team', scopeId: 'team-1', permissions: ['HR_ATTENDANCE:READ'] }] };
    service.listAttendance.mockResolvedValue({ items: [], pagination: { page: 1, limit: 20, total: 0 } });

    expect((await request(createServer(), { method: 'GET', path })).statusCode).toBe(403);
    const response = await request(createServer(), {
      method: 'GET', path, headers: { 'X-Auth-Context': JSON.stringify(auth) },
    });

    expect(response.statusCode).toBe(200);
    expect(service.listAttendance).toHaveBeenCalledTimes(1);
    expect(service.listAttendance).toHaveBeenCalledWith({
      dateFrom: '2026-07-18', dateTo: '2026-07-18', exception: 'MISSING_CHECK_OUT',
    }, auth);
  });

  test('self check-in never accepts a target profile id', async () => {
    const response = await request(createServer(), {
      method: 'POST',
      path: '/attendance/check-in',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] }) },
      body: { occurredAt: '2026-07-18T01:00:00.000Z', profileId: '660000000000000000000001' },
    });

    expect(response.statusCode).toBe(400);
    expect(service.checkIn).not.toHaveBeenCalled();
  });

  test('write permission allows self attendance but not managed adjustment', async () => {
    service.checkIn.mockResolvedValue({ id: 'attendance-1' });
    const headers = { 'X-Auth-Context': JSON.stringify({ accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] }) };

    const checkedIn = await request(createServer(), {
      method: 'POST',
      path: '/attendance/check-in',
      headers,
      body: { occurredAt: '2026-07-18T01:00:00.000Z' },
    });
    expect(checkedIn.statusCode).toBe(201);
    expect(service.checkIn).toHaveBeenCalledWith(
      { accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] },
      { occurredAt: '2026-07-18T01:00:00.000Z' },
    );

    const adjusted = await request(createServer(), {
      method: 'PATCH',
      path: '/attendance/660000000000000000000010',
      headers,
      body: { reason: 'Correction', checkOutAt: '2026-07-18T10:00:00.000Z' },
    });
    expect(adjusted.statusCode).toBe(403);
    expect(service.adjustAttendance).not.toHaveBeenCalled();
  });

  test('self list is forced to the authenticated profile while management list is scoped', async () => {
    service.listAttendance.mockResolvedValue({ items: [], pagination: { page: 1, limit: 20, total: 0 } });

    const self = await request(createServer(), {
      method: 'GET',
      path: '/attendance/me?page=1&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] }) },
    });
    expect(self.statusCode).toBe(200);
    expect(service.listAttendance).toHaveBeenCalledWith(
      { page: 1, limit: 20, own: true },
      { accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] },
    );

    const management = await request(createServer(), {
      method: 'GET',
      path: '/attendance?status=PRESENT',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] }) },
    });
    expect(management.statusCode).toBe(200);
    expect(service.listAttendance).toHaveBeenCalledWith(
      { status: 'PRESENT' },
      { accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] },
    );
  });

  test('self list rejects a target profile query', async () => {
    const response = await request(createServer(), {
      method: 'GET',
      path: '/attendance/me?profileId=660000000000000000000001',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'a1', permissions: ['HR_ATTENDANCE:WRITE'] }) },
    });

    expect(response.statusCode).toBe(400);
    expect(service.listAttendance).not.toHaveBeenCalled();
  });

  test('management list accepts server-side exception filtering', async () => {
    service.listAttendance.mockResolvedValue({ items: [], pagination: { page: 1, limit: 20, total: 0 } });

    const response = await request(createServer(), {
      method: 'GET',
      path: '/attendance?exceptionsOnly=true&page=2',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(service.listAttendance).toHaveBeenCalledWith(
      { exceptionsOnly: true, page: 2 },
      { accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] },
    );
  });

  test('forwards the selected team for a scoped attendance reader', async () => {
    service.listAttendance.mockResolvedValue({ items: [], pagination: { page: 1, limit: 20, total: 0 } });

    const response = await request(createServer(), {
      method: 'GET',
      path: '/attendance?status=PRESENT&teamId=660000000000000000000004',
      headers: {
        'X-Auth-Context': JSON.stringify({
          accountId: 'm1',
          permissions: [],
          scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['HR_ATTENDANCE:READ'] }],
        }),
      },
    });

    expect(response.statusCode).toBe(200);
    expect(service.listAttendance).toHaveBeenCalledWith(
      { status: 'PRESENT', teamId: '660000000000000000000004' },
      expect.objectContaining({ scopes: expect.any(Array) }),
    );
  });

  test('requires attendance read permission and forwards validated month matrix filters', async () => {
    service.listMonthMatrix.mockResolvedValue({ items: [], days: [], summary: {}, pagination: { page: 1, limit: 20, total: 0 } });
    const denied = await request(createServer(), { method: 'GET', path: '/attendance/month-matrix?year=2026&month=7' });
    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/attendance/month-matrix?year=2026&month=7&exceptionsOnly=true&page=2',
      headers: { 'X-Auth-Context': JSON.stringify({ accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] }) },
    });

    expect(denied.statusCode).toBe(403);
    expect(allowed.statusCode).toBe(200);
    expect(service.listMonthMatrix).toHaveBeenCalledWith(
      { year: 2026, month: 7, exceptionsOnly: true, page: 2 },
      { accountId: 'm1', permissions: ['HR_ATTENDANCE:READ'] },
    );
  });
});
