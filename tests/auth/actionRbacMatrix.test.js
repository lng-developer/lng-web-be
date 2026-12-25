const { cases } = require('./actionRbacCases');
const { applyActionPolicy } = require('../../src/modules/auth/middlewares/actionPolicy');
const { actionCodes } = require('../../src/modules/auth/services/actionAccess.service');
const { expandCapabilityCodes } = require('../../src/modules/auth/constants/rbacCapabilities');

const shopId = '0123456789abcdef01234567';
const scenarios = cases(shopId, '123456789abcdef012345678');
const original = process.env.ACTION_RBAC_ENABLED;
beforeAll(() => { process.env.ACTION_RBAC_ENABLED = 'true'; });
afterAll(() => {
  if (original === undefined) delete process.env.ACTION_RBAC_ENABLED;
  else process.env.ACTION_RBAC_ENABLED = original;
});

function check(input, auth) {
  const { method, route, params, body, query } = input;
  const baseUrl = '/' + route.split('/').slice(1, 3).join('/');
  const req = { auth, method, params, body, query, baseUrl, route: { path: route.slice(baseUrl === '/api/vendor-webhooks' ? 4 : baseUrl.length) } };
  applyActionPolicy(req);
  expect(req.auth.actionRbac).toBe(true);
}

test.each(scenarios)('$method $route with $grants', scenario => {
  const { grants, expression } = scenario;
  if (grants[0] === '@SELF') {
    check(scenario, { permissions: [] });
    return;
  }
  if (grants[0] === '@EXTENSION') {
    const machine = { tokenType: 'EXTENSION', scopes: [{ scopeType: 'shop', scopeId: shopId }] };
    check(scenario, { ...machine, capabilities: ['ORDERS', 'ADS', 'TRACKING', 'LISTING_IMAGES', 'TRANSACTIONS', 'SETTLEMENTS'] });
    expect(() => check(scenario, machine)).toThrow('Forbidden');
    if (expression === '@EXTENSION') expect(() => check(scenario, { permissions: actionCodes })).toThrow('Forbidden');
    return;
  }
  check(scenario, { permissions: grants });
  // Keep other actions on the resource to catch an accidental fallback to a sibling permission,
  // excluding canonical capability codes that intentionally expand to a required grant.
  const expressionCodes = expression.split(/[+|]/);
  const siblings = actionCodes.filter(code => code.split(':')[0] === grants[0].split(':')[0]
    && !(grants.includes('REPORTS:READ_DAILY') && code === 'REPORTS:READ_DAILY_PROFIT')
    && !expressionCodes.includes(code) && !grants.includes(code)
    && !expandCapabilityCodes([code]).some(expanded => expressionCodes.includes(expanded) || grants.includes(expanded)));
  for (const missing of grants) {
    const remaining = grants.filter(code => code !== missing);
    if (expandCapabilityCodes(remaining).includes(missing)) continue;
    const permissions = [...siblings, ...remaining];
    expect(() => check(scenario, { permissions })).toThrow('Forbidden');
  }
});

test.each(scenarios.filter(s => s.route === '/api/auth/extension-tokens'))(
  '$method extension tokens requires all grants on the requested shop', scenario => {
    const scoped = id => ({ scopes: [{ scopeType: 'shop', scopeId: id, permissions: scenario.grants }] });
    check(scenario, scoped(shopId));
    expect(() => check(scenario, scoped('another-shop'))).toThrow('Forbidden');
  },
);
