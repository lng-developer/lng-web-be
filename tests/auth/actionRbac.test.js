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

function request(key, auth, body = {}, query = {}) {
  const [method, path] = key.split(' ');
  const req = { method, baseUrl: '', params: {}, query, route: { path }, auth, body };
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

test.each([
  ['options', 'VENDOR_PRODUCTS:CLONE', ''],
  ['options', 'VENDOR_INTEGRATIONS:TEST_CONNECTION', ''],
  ['products/options', 'VENDOR_COST_CENTERS:LIST', '/products'],
  ['products/options', 'VENDOR_PRODUCTS:SYNC', '/products'],
  ['migration/product-type-options', 'VENDOR_MIGRATION:ASSIGN_GROUP', '/migration/review'],
  ['migration/product-type-options', 'VENDOR_PRODUCTS:CREATE', '/products'],
])('vendor picker %s allows global %s without expanding list permissions', (path, permission, list) => {
  const route = 'GET /api/vendors/' + path;
  const actor = { permissions: [permission] };
  expect(request(route, actor).permissions).toContain(permission);
  expect(() => request('GET /api/vendors' + list, actor)).toThrow('Forbidden');
  expect(() => request(route, { scopes: [{ scopeType: 'vendor', scopeId: 'v', permissions: [permission] }] })).toThrow('Forbidden');
  expect(() => request(route, { permissions: ['VENDORS:READ'] })).toThrow('Forbidden');
});

test.each(['beeful', 'burgerprints', 'mangotee', 'merchize', 'printway', 'twinklprint'])(
  'vendor catalog sync requires both global grants for %s', provider => {
    const route = 'POST /api/vendors/:vendorId/integration/' + provider + '/catalog/import';
    const read = 'VENDOR_INTEGRATIONS:READ_CATALOG';
    const write = 'VENDOR_INTEGRATIONS:IMPORT_CATALOG';
    for (const permission of [read, write]) {
      expect(() => request(route, { permissions: [permission] })).toThrow('Forbidden');
    }
    expect(() => request(route, { permissions: [read, write] })).not.toThrow();
  },
);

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
  expect(policies['GET /api/vendor-webhooks/logs']).toEqual(policies['GET /api/shipments/vendor-webhooks/logs']);
});

test('session grants omit legacy aliases, expired and out-of-scope actions', () => {
  const data = visibleSession({
    permissions: ['ORDERS:WRITE', 'ORDERS:LIST'],
    scopes: [shop('a', 'ACCOUNTS:LIST', 'ORDERS:UPDATE_ADDRESS'), { ...shop('b', 'ORDERS:LIST'), validUntil: '2000-01-01' }],
  });
  expect(data.permissions).toEqual(['ORDERS:LIST']);
  expect(data.scopes).toEqual([shop('a', 'ORDERS:UPDATE_ADDRESS')]);
});

test('retired production CS grants cannot edit seller notes or assign scale tasks', () => {
  const old = ['PRODUCTION:ASSIGN_CS', 'PRODUCTION:UPDATE_CS_NOTE', 'PRODUCTION:UPDATE_CS_STATUS'];
  const actor = { permissions: old, scopes: [shop('a', ...old, 'PRODUCTION:LIST')] };
  expect(visibleSession(actor)).toMatchObject({ permissions: [], scopes: [shop('a', 'PRODUCTION:LIST')] });
  for (const code of old) expect(canAction(actor, code)).toBe(false);
  const note = 'PATCH /api/orders/items/:orderItemId/cs-note';
  expect(() => request(note, actor)).toThrow('Forbidden');
  expect(() => request(note, { scopes: [shop('a', 'ORDERS:UPDATE_CS_NOTE')] })).not.toThrow();
  expect(() => request('PATCH /api/production/tasks/:taskId/assign', actor)).toThrow('Forbidden');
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

test('mapping and production rechecks require independent grants', () => {
  const mapping = 'POST /api/mapping/order-items/:orderItemId/recheck';
  const production = 'POST /api/production/order-items/:orderItemId/recheck';
  const mappingOnly = { scopes: [shop('a', 'FULFILLMENT_PLANS:RECHECK')] };
  const productionOnly = { scopes: [shop('a', 'PRODUCTION:RECHECK')] };
  expect(actionCodes).not.toContain('ORDERS:RECHECK_ITEM');
  expect(actionCodes).not.toContain('ORDERS:MARK_READY');
  expect(() => request(mapping, mappingOnly)).not.toThrow();
  expect(() => request(production, mappingOnly)).toThrow('Forbidden');
  expect(() => request(production, productionOnly)).not.toThrow();
  expect(() => request(mapping, productionOnly)).toThrow('Forbidden');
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

test('only an order extension can poll its shop import progress without user grants', () => {
  const root = 'GET /api/integration/external-order-imports/:jobId';
  const machine = { tokenType: 'EXTENSION', scopes: [shop('a')], capabilities: ['ORDERS'] };
  const progress = root + '/progress';
  expect(request(progress, machine).scopes).toEqual([shop('a', 'ORDERS:READ')]);
  expect(() => request(progress, { ...machine, capabilities: ['ADS'] })).toThrow('Forbidden');
  expect(() => request(progress, { ...machine, scopes: [] })).toThrow('Forbidden');
  expect(() => request(progress, { permissions: ['ORDER_IMPORTS:READ'] })).toThrow('Forbidden');
  for (const url of [root, root + '/issues', root + '/raw-records']) {
    expect(() => request(url, machine)).toThrow('Forbidden');
  }
});

test('personal seller restriction follows own vs team/global ORDERS:LIST scope', () => {
  const ownSeller = { accountId: 'seller', scopes: [{ scopeType: 'own', scopeId: null, roles: ['SALES'], permissions: ['ORDERS:VIEW'] }] };
  const teamLeader = { accountId: 'leader', scopes: [
    { scopeType: 'own', scopeId: null, roles: ['SALES'], permissions: ['ORDERS:VIEW'] },
    { scopeType: 'team', scopeId: 'team1', roles: ['SALES_LEADER'], permissions: ['ORDERS:VIEW'] },
  ] };
  const globalViewer = { accountId: 'viewer', permissions: ['ORDERS:VIEW'], scopes: [] };
  expect(personalSellerAccountId(projectAction(ownSeller, 'ORDERS:LIST'))).toBe('seller');
  expect(personalSellerAccountId(projectAction(teamLeader, 'ORDERS:LIST'))).toBeNull();
  expect(personalSellerAccountId(projectAction(globalViewer, 'ORDERS:LIST'))).toBeNull();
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

test('Teams identity linking is personal, while webhook management remains global', () => {
  const link = 'TEAMS:LINK_ACCOUNT';
  const sub = 'TEAMS:ENSURE_SUBSCRIPTION';
  const auth = { accountId: 'self', scopes: [{ scopeType: 'own', permissions: [link, sub] }] };
  expect(visibleSession(auth).scopes[0].permissions).toEqual([link]);
  expect(request('POST /api/integration/teams/link', auth).accountId).toBe('self');
  expect(() => request('POST /api/integration/teams/subscription', auth)).toThrow();
  expect(() => request('POST /api/integration/teams/link', { scopes: [shop('test', link)] })).toThrow();
});

test('POST /api/design/assets branches on purpose=IDEA_REFERENCE with isolated legacy aliases', () => {
  const route = 'POST /api/design/assets';
  const ideaActor = { scopes: [{ scopeType: 'own', permissions: ['DESIGN:UPLOAD_IDEA_REFERENCE'] }] };
  const assetActor = { scopes: [shop('a', 'DESIGN:UPLOAD_ASSET')] };
  const ideaView = request(route, ideaActor, {}, { purpose: 'IDEA_REFERENCE' });
  expect(ideaView.scopes[0].permissions).toEqual(expect.arrayContaining(['DESIGN:UPLOAD_IDEA_REFERENCE', 'DESIGN:IDEA_REQUEST']));
  expect(ideaView.scopes[0].permissions).not.toContain('DESIGN:WORK');
  expect(() => request(route, assetActor, {}, { purpose: 'IDEA_REFERENCE' })).toThrow('Forbidden');

  const assetView = request(route, assetActor, {}, {});
  expect(assetView.scopes[0].permissions).toEqual(expect.arrayContaining(['DESIGN:UPLOAD_ASSET', 'DESIGN:WORK']));
  expect(assetView.scopes[0].permissions).not.toContain('DESIGN:IDEA_REQUEST');
  expect(() => request(route, ideaActor, {}, {})).toThrow('Forbidden');
});

test('tracking submission report accepts only TRACKING extension credentials', () => {
  const route = 'POST /api/integration/extension-commands/agent/commands/:commandId/tracking-submissions/:submissionId/report';
  const trackingMachine = { tokenType: 'EXTENSION', scopes: [shop('a')], capabilities: ['TRACKING'] };
  expect(request(route, trackingMachine).scopes).toEqual([shop('a', 'ORDERS:WRITE', 'FINANCE:WRITE')]);
  expect(() => request(route, { ...trackingMachine, capabilities: ['ORDERS'] })).toThrow('Forbidden');
  expect(() => request(route, { permissions: ['TRACKING_SUBMISSIONS:CREATE', 'ORDERS:WRITE', 'FINANCE:WRITE'] })).toThrow('Forbidden');
});

test('finance refund conflict read grant cannot preview or resolve conflicts', () => {
  const reader = { scopes: [shop('a', 'REFUNDS:READ_CONFLICTS')] };
  const resolver = { scopes: [shop('a', 'REFUNDS:RESOLVE_CONFLICTS')] };
  expect(request('GET /api/finance/refund-conflicts/history', reader).scopes[0].permissions)
    .toEqual(expect.arrayContaining(['REFUNDS:READ_CONFLICTS', 'FINANCE:READ']));
  expect(() => request('GET /api/finance/refund-conflicts/preview', reader)).toThrow('Forbidden');
  expect(() => request('POST /api/finance/refund-conflicts/resolve', reader)).toThrow('Forbidden');
  expect(request('GET /api/finance/refund-conflicts/preview', resolver).scopes[0].permissions)
    .toEqual(expect.arrayContaining(['REFUNDS:RESOLVE_CONFLICTS', 'FINANCE:WRITE']));
  expect(request('POST /api/finance/refund-conflicts/resolve', resolver).scopes[0].permissions)
    .toEqual(expect.arrayContaining(['REFUNDS:RESOLVE_CONFLICTS', 'FINANCE:WRITE']));
});

test('vendor refund review and adjustment require cost and the matching action on the same shop', () => {
  const route = 'POST /api/shipments/:id/recheck';
  const read = ['VENDOR_REFUNDS:READ', 'FINANCE_SNAPSHOTS:READ_COST'];
  const edit = 'VENDOR_REFUNDS:ADJUST';
  const preview = { refundReview: {} };
  const save = { refundReview: { adjustment: {} } };
  const scoped = (...scopes) => ({ scopes });
  const recheck = scoped(shop('a', 'SHIPMENTS:RECHECK'));
  expect(request(route, recheck).scopes[0].permissions).not.toContain('FINANCE:WRITE');
  expect(() => request(route, recheck, preview)).toThrow('Forbidden');
  expect(() => request(route, scoped(shop('a', ...read)), save)).toThrow('Forbidden');
  expect(() => request(route, scoped(shop('a', ...read), shop('b', edit)), save)).toThrow('Forbidden');
  expect(request(route, scoped(shop('a', ...read)), preview).scopes[0].permissions).toContain('SHIPMENTS:WRITE');
  expect(request(route, scoped(shop('a', ...read, edit)), save).scopes[0].permissions).toContain('FINANCE:WRITE');
  expect(() => request(route, scoped(shop('a', ...read, edit)))).toThrow('Forbidden');
  const rematch = 'POST /api/orders/items/:orderItemId/vendor-rematch-recovery';
  const recover = 'ORDERS:RECOVER_VENDOR_MATCH';
  expect(() => request(rematch, scoped(shop('a', recover)), { shipped: {} })).toThrow('Forbidden');
  expect(request(rematch, scoped(shop('a', recover, 'FINANCE_SNAPSHOTS:READ', read[1])), { shipped: {} }).scopes[0].permissions).toContain('FINANCE:WRITE');
  process.env.ACTION_RBAC_ENABLED = 'false';
  expect(request(route, recheck, save)).toBe(recheck);
});

test('nested vendor refunds cannot reconstruct hidden cost or mutate cached data', () => {
  const { maskSnapshotAmounts } = require('../../src/modules/finance/dtos/financeSnapshot.dto');
  const original = { actualVendorCost: { totalAmount: 270, refundReview: { originalAmount: 770, refundAmount: 500 } } };
  const hidden = maskSnapshotAmounts(original, { cost: false, profit: false });
  expect(hidden.actualVendorCost).not.toHaveProperty('refundReview');
  expect(hidden.actualVendorCost.totalAmount).toBeNull();
  expect(maskSnapshotAmounts(original, { cost: true, profit: false }).actualVendorCost.refundReview.refundAmount).toBe(500);
});

test('legacy extension capabilities are assigned once on the stored shop and never inferred', async () => {
  const service = require('../../src/modules/auth/services/extensionToken.service');
  const repo = require('../../src/modules/auth/repositories/extensionToken.repository');
  const shopPort = require('../../src/modules/shop/public');
  const row = { _id: 'token', shopId: 'a', environment: require('../../src/config').env, tokenHash: 'private' };
  const admin = ['EXTENSION_TOKENS:CREATE', 'EXTENSION_TOKENS:LIST'];
  const cmd = 'EXTENSION_COMMANDS:IMPORT_NEW_ORDERS';
  const actor = (scope) => request('PATCH /api/auth/extension-tokens/:tokenId/capabilities', { scopes: [shop('a', ...admin), shop(scope, cmd)] });
  const lookup = jest.spyOn(repo, 'findById').mockResolvedValue(row);
  const save = jest.spyOn(repo, 'assignLegacyCapabilities').mockResolvedValueOnce({ ...row, capabilities: ['ORDERS'] }).mockResolvedValue(null);
  const active = jest.spyOn(shopPort, 'assertShopIsActive').mockResolvedValue({});
  try {
    const grant = (auth, ops = ['ORDERS']) => service.assignLegacyCapabilities('token', ops, auth);
    await expect(grant(actor('b'))).rejects.toMatchObject({ statusCode: 403 });
    await expect(grant(actor('a'), ['ADS'])).rejects.toMatchObject({ statusCode: 403 });
    expect(save).not.toHaveBeenCalled();
    const user = actor('a');
    const result = await grant(user);
    expect(result.capabilities).toEqual(['ORDERS']);
    expect(result).not.toHaveProperty('tokenHash');
    await expect(grant(user)).rejects.toMatchObject({ statusCode: 409 });
    process.env.ACTION_RBAC_ENABLED = 'false';
    await expect(grant(user)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    lookup.mockRestore();
    save.mockRestore();
    active.mockRestore();
  }
});

test('canonical RBAC capabilities cover 100% of action codes and all starter roles use valid capabilities', () => {
  const { RBAC_CAPABILITIES, isCapabilityCode } = require('../../src/modules/auth/constants/rbacCapabilities');
  const localRoles = require('../../src/modules/auth/constants/localActionRoles');

  const covered = new Set(RBAC_CAPABILITIES.flatMap((cap) => cap.actions));
  const uncovered = actionCodes.filter((code) => !covered.has(code));
  expect(uncovered).toEqual([]);

  const invalidRolePerms = [];
  for (const role of localRoles) {
    for (const code of role.permissions) {
      if (!isCapabilityCode(code)) invalidRolePerms.push(`${role.code}:${code}`);
    }
  }
  expect(invalidRolePerms).toEqual([]);

  // Runtime capability expansion respects globalOnly & ownOnly boundaries
  const staffOwn = { accountId: 'u1', scopes: [{ scopeType: 'own', scopeId: null, permissions: ['HR_SELF:VIEW', 'SYSTEM_ADMIN:MANAGE_ROLES'] }] };
  expect(canAction(staffOwn, 'HR_EMPLOYEES:READ_SELF')).toBe(true);
  expect(canAction(staffOwn, 'CHAT:LIST_PARTICIPANTS')).toBe(true);
  expect(canAction(staffOwn, 'ROLES:CREATE')).toBe(false);
  expect(visibleSession(staffOwn).scopes[0].permissions).toContain('HR_EMPLOYEES:READ_SELF');
  expect(visibleSession(staffOwn).scopes[0].permissions).not.toContain('ROLES:CREATE');
});
