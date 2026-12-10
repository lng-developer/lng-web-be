const http = require('http');
const express = require('express');

jest.mock('../../../src/modules/auth/public', () => ({
  authenticate: (_req, _res, next) => next(),
  authorizeAnyPermission: () => (_req, _res, next) => next(),
  authorizeAnyGlobalPermission: () => (_req, _res, next) => next(),
}));
jest.mock('../../../src/modules/integration/sqlAttendance/public', () => ({ importDevicePunches: jest.fn() }));
const service = require('../../../src/modules/integration/sqlAttendance/public');
const router = require('../../../src/modules/integration/sqlAttendance/routes');

function send(token, body) {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = http.createServer(app);
  return new Promise((resolve, reject) => server.listen(0, () => {
    const payload = JSON.stringify(body);
    const req = http.request({ port: server.address().port, method: 'POST', path: '/device-punches',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'x-device-token': token } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(text) })));
    });
    req.on('error', (error) => server.close(() => reject(error)));
    req.end(payload);
  }));
}

test('device route rejects bad tokens and dispatches valid punches', async () => {
  process.env.DEVICE_ATTENDANCE_TOKEN = 'x'.repeat(40);
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-10T00:00:00.000Z'));
  const payload = { punches: [{ employeeCode: 'J2508', occurredAt: '2026-12-09T00:58:37.000Z' }] };
  service.importDevicePunches.mockResolvedValue({ inserted: 1, failed: 0 });
  try {
    expect((await send('bad', payload)).status).toBe(401);
    expect(service.importDevicePunches).not.toHaveBeenCalled();
    expect(await send('x'.repeat(40), payload)).toEqual({ status: 200, body: { success: true, data: { inserted: 1, failed: 0 } } });
    expect(service.importDevicePunches).toHaveBeenCalledWith(payload.punches);
  } finally {
    delete process.env.DEVICE_ATTENDANCE_TOKEN;
    now.mockRestore();
  }
});
