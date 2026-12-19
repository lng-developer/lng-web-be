const fs = require('node:fs');
const path = require('node:path');
const policies = require('../../src/modules/auth/constants/actionRoutes');
const { actionCodes, canAction, projectAction, visibleSession } = require('../../src/modules/auth/services/actionAccess.service');
const { applyActionPolicy, extensionAllows } = require('../../src/modules/auth/middlewares/actionPolicy');
const { personalSellerAccountId } = require('../../src/modules/auth/services/sellerAccess.service');
const { toVisibleAccount } = require('../../src/modules/auth/dtos/visibleAccount.dto');
const { toVisibleReport } = require('../../src/modules/report/dtos/visibleReport.dto');

const original = process.env.ACTION_RBAC_ENABLED;
beforeEach(() => { process.env.ACTION_RBAC_ENABLED = 'true'; });
afterEach(() => {
  if (original === undefined) delete process.env.ACTION_RBAC_ENABLED;
  else process.env.ACTION_RBAC_ENABLED = original;
});

function request(key, auth, body = {}) {
  const [method, path] = key.split(' ');
  const req = { method, baseUrl: '', params: {}, route: { path }, auth, body };
  applyActionPolicy(req);
  return req.auth;
}
const shop = (scopeId, ...permissions) => ({ scopeType: 'shop', scopeId, permissions });

test('the reviewed authenticated matrix matches every route and fails closed without grants', () => {
  const csv = fs.readFileSync(path.join(__dirname, '../../docs/auth/action-rbac/routes.csv'), 'utf8');
  const expected = { 'GET /api/system/health': 'SYSTEM:READ_HEALTH' };
  for (const row of csv.trim().split(/\r?\n/).slice(1)) {
    const [, method, route, authenticated, , , policy] = row.split(',');
    if (authenticated === 'yes') expected[method + ' ' + route] = policy;
  }
  expect(Object.fromEntries(Object.entries(policies).map(([key, [code]]) => [key, code]))).toEqual(expected);
  for (const [key, code] of Object.entries(expected)) {
    if (code !== '@SELF') expect(() => request(key, { permissions: ['ORDERS:WRITE'] })).toThrow('Forbidden');
  }
  expect(actionCodes).not.toContain('ORDERS:WRITE');
  expect(() => request('GET /api/unknown', { roles: ['SUPER_ADMIN'] })).toThrow('Forbidden');
});

function registeredActions() {
  const { router } = require('../../src/modules');
  const keys = [];
  const candidates = Object.keys(policies).map(key => key.split(' ')[1]);
  function visit(stack, prefix) {
    for (const layer of stack) {
      if (layer.route) {
        if (!layer.route.stack.some(step => step.handle?.name === 'authenticate')) continue;
        for (const method of Object.keys(layer.route.methods)) {
          keys.push(method.toUpperCase() + ' ' + (prefix + layer.route.path).replace(/\/$/, ''));
        }
      } else if (layer.handle?.stack) {
        const mounted = candidates.filter(path => path.startsWith(prefix + '/'))
          .map(path => layer.matchers[0](path.slice(prefix.length))).find(Boolean);
        if (!mounted) throw new Error('Unmapped child router in ' + prefix);
        visit(layer.handle.stack, prefix + mounted.path);
      }
    }
  }
  visit(router.stack, '/api');
  return keys.sort();
}

test('Express authentication mounts match the policy keys, including nested integration routers', () => {
  const custom = ['GET /api/vendor-webhooks/logs', 'GET /api/system/health'];
  expect(registeredActions()).toEqual(Object.keys(policies).filter(key => !custom.includes(key)).sort());
  const req = {
    method: 'GET', baseUrl: '/api/vendor-webhooks', route: { path: '/vendor-webhooks/logs' },
    auth: { permissions: ['SHIPMENTS:READ_WEBHOOK_LOGS'] },
  };
  applyActionPolicy(req);
  expect(req.auth.actionPolicy).toBe('SHIPMENTS:READ_WEBHOOK_LOGS');
});

test('session grants omit legacy aliases, expired and out-of-scope actions', () => {
  const data = visibleSession({
    permissions: ['ORDERS:WRITE', 'ORDERS:LIST'],
    scopes: [shop('a', 'ACCOUNTS:LIST', 'ORDERS:UPDATE_ADDRESS'), { ...shop('b', 'ORDERS:LIST'), validUntil: '2000-01-01' }],
  });
  expect(data.permissions).toEqual(['ORDERS:LIST']);
  expect(data.scopes).toEqual([shop('a', 'ORDERS:UPDATE_ADDRESS')]);
});

test('legacy rollback leaves the original context untouched', () => {
  process.env.ACTION_RBAC_ENABLED = 'false';
  const actor = { permissions: ['ORDERS:WRITE'] };
  expect(request('GET /api/orders', actor)).toBe(actor);
});

test('write adapters never grant sibling actions, exports or another shop', () => {
  const actor = { scopes: [shop('a', 'ORDERS:UPDATE_ADDRESS'), shop('b', 'ORDERS:LIST')] };
  const view = request('PATCH /api/orders/:orderId/shipping-address', actor);
  expect(view.scopes.map(s => s.scopeId)).toEqual(['a']);
  expect(view.scopes[0].permissions).toContain('ORDERS:WRITE');
  expect(canAction(view, 'ORDERS:UPDATE_ADDRESS', shop('b'))).toBe(false);
  expect(() => request('PATCH /api/orders/items/:orderItemId/cs-note', view)).toThrow('Forbidden');
  expect(() => request('GET /api/orders/export.csv', view)).toThrow('Forbidden');
  expect(actor.scopes[0].permissions).toEqual(['ORDERS:UPDATE_ADDRESS']);
});

test.each([
  ['POST /api/catalog/listings/:id/request-psd', 'LISTINGS:REQUEST_PSD', ['DESIGN:PSD_REQUEST']],
  ['POST /api/catalog/listings/:id/variants/:variantId/request-psd', 'LISTING_VARIANTS:REQUEST_PSD', ['DESIGN:PSD_REQUEST']],
  ['POST /api/integration/amazon-tracking-submissions/preview', 'TRACKING_SUBMISSIONS:PREVIEW', ['ORDERS:READ']],
  ['POST /api/vendor-submissions/from-production-tasks/:productionTaskId', 'VENDOR_SUBMISSIONS:CREATE', ['PRODUCTION:READ']],
  ['POST /api/vendor-submissions/recheck/production-tasks/:productionTaskId', 'VENDOR_SUBMISSIONS:CREATE', ['PRODUCTION:READ']],
  ['POST /api/vendor-submissions/recheck-ready-production-tasks', 'VENDOR_SUBMISSIONS:CREATE+VENDOR_SUBMISSIONS:BULK_CREATE', ['PRODUCTION:READ']],
  ['POST /api/orders/items/:orderItemId/recheck', 'ORDERS:RECHECK_ITEM', ['MAPPING:WRITE', 'PRODUCTION:WRITE', 'SHIPMENTS:READ']],
  ['POST /api/orders/items/:orderItemId/vendor-rematch-recovery', 'ORDERS:RECOVER_VENDOR_MATCH',
    ['MAPPING:WRITE', 'PRODUCTION:WRITE', 'VENDOR_SUBMISSIONS:WRITE', 'SHIPMENTS:WRITE', 'FINANCE:WRITE']],
])('%s adapts internal calls only in the granted shop', (key, grants, aliases) => {
  const actor = { scopes: [shop('a', ...grants.split('+')), shop('b', 'ORDERS:LIST')] };
  const view = request(key, actor);
  expect(view.scopes).toHaveLength(1);
  expect(view.scopes[0]).toMatchObject({ scopeId: 'a', permissions: expect.arrayContaining(aliases) });
  for (const alias of aliases) {
    expect(canAction(view, alias, shop('a'))).toBe(false);
    expect(actor.scopes[0].permissions).not.toContain(alias);
  }
  expect(() => request('GET /api/production/tasks/:taskId', view)).toThrow('Forbidden');
});

test('AND must intersect within one active scope and may include global grants', () => {
  const scopes = [shop('a', 'ORDERS:LIST'), shop('b', 'ORDERS:EXPORT'),
    { ...shop('a', 'ORDERS:EXPORT'), validUntil: '2000-01-01' }, shop(null, 'ORDERS:EXPORT')];
  const policy = 'ORDERS:LIST+ORDERS:EXPORT';
  expect(() => projectAction({ scopes }, policy)).toThrow('Forbidden');
  expect(projectAction({ scopes, permissions: ['ORDERS:LIST'] }, policy).scopes.map(s => s.scopeId)).toEqual(['b']);
  expect(canAction({ scopes: [shop('b', 'ACCOUNTS:LIST')] }, 'ACCOUNTS:LIST')).toBe(false);
});

test('mixed QC decisions require both grants in the same scope', () => {
  const key = Object.keys(policies).find(k => policies[k][0] === 'PRODUCTION:PASS_QC|PRODUCTION:REJECT_QC');
  const body = { fileDecisions: [{ decision: 'PASSED' }, { decision: 'REJECTED' }] };
  const actor = { scopes: [shop('a', 'PRODUCTION:PASS_QC'), shop('b', 'PRODUCTION:REJECT_QC')] };
  expect(() => request(key, actor, body)).toThrow('Forbidden');
  actor.scopes[0].permissions.push('PRODUCTION:REJECT_QC');
  expect(request(key, actor, body).scopes.map(s => s.scopeId)).toEqual(['a']);
});

test('machine credentials are purpose-bound and cannot open user operations', () => {
  const machine = { tokenType: 'EXTENSION', scopes: [shop('a')], capabilities: ['ORDERS'] };
  expect(extensionAllows(machine, 'IMPORT_NEW_ORDERS')).toBe(true);
  expect(extensionAllows(machine, 'IMPORT_ADS_SPEND')).toBe(false);
  expect(() => request('GET /api/orders', machine)).toThrow('Forbidden');
});

test('an unrelated local leader role never lifts a seller restriction', () => {
  const actor = { accountId: 'seller', permissions: ['ORDERS:LIST'], scopes: [
    { ...shop('a'), roles: ['SALES'] }, { ...shop('b'), roles: ['SALES_LEADER'] },
  ] };
  expect(personalSellerAccountId(projectAction(actor, 'ORDERS:LIST'))).toBe('seller');
});

test('account and mixed-scope report fields are projected without changing the shared source', () => {
  const actor = { scopes: [shop('a', 'REPORTS:READ_SELLER', 'REPORTS:READ_PROFIT'), shop('b', 'REPORTS:READ_SELLER')] };
  const reader = projectAction(actor, 'REPORTS:READ_SELLER', ['REPORTS:READ']);
  const rows = [{ summary: { revenue: 10, profitAmount: 2, totalCost: 8 } }];
  expect(toVisibleReport(rows, reader)[0].summary).toEqual({ revenue: 10, profitAmount: null, totalCost: null });
  expect(rows[0].summary.profitAmount).toBe(2);
  const data = { account: { email: 'a@example.org', operatingCostAmount: 100 }, roles: ['ADMIN'] };
  expect(toVisibleAccount(data, reader)).toEqual({ account: { email: 'a@example.org' }, roles: [] });
});
