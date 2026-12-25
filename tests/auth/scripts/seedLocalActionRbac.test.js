const { assertLocalTarget, planScopes } = require('../../../tools/scripts/maintenance/seedLocalActionRbac');
const roles = require('../../../src/modules/auth/constants/localActionRoles');
const { CAPABILITY_CODES } = require('../../../src/modules/auth/constants/rbacCapabilities');
const { globalOnly, ownOnly } = require('../../../src/modules/auth/services/actionAccess.service');

test('local migration rejects remote connections, mixed seeds and business databases', () => {
  const connection = (name, host, seeds = [host]) => ({
    name, host, getClient: () => ({ options: { hosts: seeds.map(value => ({ host: value })) } }),
  });
  const local = '127.0.0.1';
  const name = 'lng_web_be_rbac_local';
  expect(() => assertLocalTarget(connection(name, local))).not.toThrow();
  expect(() => assertLocalTarget(connection('lng_web_be', local))).toThrow();
  expect(() => assertLocalTarget(connection(name, 'example.org'))).toThrow();
  expect(() => assertLocalTarget(connection(name, local, [local, 'example.org']))).toThrow();
});

test('reconciles shops by ID, suspends inactive stores and never transfers a grant by name', () => {
  const shops = [
    { _id: 'a', name: 'One', status: 'ACTIVE' },
    { _id: 'b', name: 'Two', status: 'SUSPENDED' },
    { _id: 'c', name: 'Three', status: 'INACTIVE' },
  ];
  const orphan = { scopeId: 'old', name: 'One', status: 'active' };
  const ready = { scopeId: 'c', name: 'Three', status: 'inactive' };
  const plan = planScopes('shop', shops, [orphan, ready, { scopeId: 'b', name: 'Two', status: 'active' }]);
  expect(plan.retire).toEqual([orphan]);
  expect(plan.sync).toEqual([
    { scopeType: 'shop', scopeId: 'a', name: 'One', status: 'active' },
    { scopeType: 'shop', scopeId: 'b', name: 'Two', status: 'inactive' },
  ]);
  expect(planScopes('shop', shops, [...plan.sync, ready, { ...orphan, status: 'inactive' }]))
    .toEqual({ sync: [], retire: [] });
});

test.each(['department', 'team', 'vendor'])('retires stale %s entries without changing inactive history', type => {
  const active = { scopeId: 'missing', status: 'active' };
  expect(planScopes(type, [], [active, { scopeId: 'older', status: 'inactive' }]))
    .toEqual({ sync: [], retire: [active] });
});

test('starter roles reference current capabilities compatible with their intended scope', () => {
  expect(new Set(roles.map(r => r.code)).size).toBe(roles.length);
  for (const { scope, permissions } of roles) {
    expect(new Set(permissions).size).toBe(permissions.length);
    for (const code of permissions) {
      expect(CAPABILITY_CODES).toContain(code);
      if (scope !== 'global') expect(globalOnly(code)).toBe(false);
      if (ownOnly(code)) expect(scope).toBe('own');
    }
  }
  const grants = code => roles.find(r => r.code === code).permissions;
  expect(grants('USER')).toEqual([]);
  expect(grants('STAFF_SELF')).toEqual(['HR_SELF:VIEW', 'HR_SELF:SUBMIT_REQUESTS']);
  expect(grants('SALES')).toContain('ORDERS:VIEW');
  expect(grants('SALES')).toContain('DESIGN:CREATE');
  expect(grants('SALES')).not.toContain('FINANCE:VIEW');
  expect(grants('DESIGN_LEADER')).toContain('DESIGN:ASSIGN');
  expect(grants('DESIGN_LEADER')).toContain('PRODUCTION:QC_REVIEW');
  expect(grants('HR_MANAGER')).toContain('HR_ADMIN:MANAGE_PAYROLL');
  expect(grants('DEPARTMENT_MANAGER')).toContain('HR_ADMIN:APPROVE_REQUESTS');
});
