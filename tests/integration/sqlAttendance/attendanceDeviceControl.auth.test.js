const router = require('../../../src/modules/integration/sqlAttendance/routes');

const adminPaths = ['/device-control', '/device-control/schedule', '/device-control/runs', '/device-control/cancel'];
test.each(adminPaths)('device control route %s requires global authorization', (path) => {
  const layer = router.stack.find((entry) => entry.route?.path === path);
  const middleware = layer.route.stack.find((entry) => entry.handle.authorization?.mode === 'ANY_GLOBAL').handle;
  const next = jest.fn();
  middleware({ auth: { permissions: [], scopes: [{ scopeType: 'team', permissions: ['HR_ATTENDANCE:MANAGE'] }] } }, {}, next);
  expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });
  next.mockClear();
  middleware({ auth: { permissions: [], scopes: [{ scopeType: 'department', scopeId: 'department-1', permissions: ['HR_ATTENDANCE:MANAGE'] }] } }, {}, next);
  expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });
  next.mockClear();
  middleware({ auth: { permissions: ['HR_ATTENDANCE:MANAGE'], scopes: [] } }, {}, next);
  expect(next).toHaveBeenCalledWith();
});
