const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Account = require('../../src/modules/auth/models/account.model');
const Role = require('../../src/modules/auth/models/role.model');
const Permission = require('../../src/modules/auth/models/permission.model');
const Assignment = require('../../src/modules/auth/models/accessAssignment.model');
const Scoped = require('../../src/modules/auth/models/scopedRolePermission.model');
const auth = require('../../src/modules/auth/public');
const { permissions, rolePermissions } = require('../../src/modules/auth/scripts/seedRbac');
const id = () => new mongoose.Types.ObjectId();
const request = 'DESIGN:IDEA_REQUEST';
const teamRead = 'DESIGN:IDEA_TEAM_READ';
let server;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri('idea_phase1_auth'), { autoIndex: false });
}, 60000);
afterAll(async () => { await mongoose.disconnect(); await server?.stop(); });

test('seller can request ideas without acquiring team-wide or design write access', () => {
  expect(permissions).toEqual(expect.arrayContaining([request, teamRead]));
  for (const role of ['SALES', 'SALES_LEADER']) {
    expect(rolePermissions[role]).toContain(request);
    expect(rolePermissions[role]).not.toContain(teamRead);
    expect(rolePermissions[role]).not.toContain('DESIGN:WRITE');
  }
});

test('team candidate eligibility uses scoped grants, not another team', async () => {
  const account = await Account.create({ email: 'worker@example.test', status: 'active' });
  const work = await Permission.create({ code: 'DESIGN:WORK' });
  const role = await Role.create({ code: 'DESIGNER', name: 'Worker', permissions: [work.id] });
  const team = id();
  await Assignment.create({ accountId: account.id, roleId: role.id, scopeType: 'team', scopeId: team });
  const eligible = scopeId => auth.filterAssignableAccountIds([account.id], work.code, { scopeType: 'team', scopeId });
  await expect(eligible(team)).resolves.toEqual([account.id]);
  await expect(eligible(id())).resolves.toEqual([]);
  await expect(auth.filterAssignableAccountIds([account.id], work.code)).resolves.toEqual([account.id]);
  await Assignment.create({ accountId: account.id, roleId: role.id, scopeType: 'own', scopeId: null });
  await expect(eligible(id())).resolves.toEqual([]);
  await expect(auth.filterAssignableAccountIds([account.id], work.code,
    { scopeType: 'team', scopeId: id(), includeOwn: true })).resolves.toEqual([account.id]);
});

test('permission delta is dry by default, scoped, additive, repeatable and respects assignment overrides', async () => {
  const { migrateIdeaPermissions } = require('../../src/modules/auth/scripts/migrateIdeaPermissions');
  const read = await Permission.create({ code: 'CATALOG:READ' });
  const [sales, lead] = await Role.create(['SALES', 'SALES_LEADER'].map(code => ({ name: code, code, permissions: [read.id] })));
  const team = id();
  await Scoped.create({ roleId: sales.id, scopeId: team, scopeType: 'team', permissions: [] });
  await Assignment.create({ roleId: lead.id, accountId: id(), scopeId: team, scopeType: 'team' });
  const custom = await Assignment.create({ roleId: sales.id, accountId: id(), scopeType: 'own', overridePermissions: [] });
  const opts = { apply: true, expectedDatabase: 'idea_phase1_auth' };
  await expect(migrateIdeaPermissions()).resolves.toMatchObject({ apply: false, overrides: 1 });
  await expect(migrateIdeaPermissions({ apply: true, expectedDatabase: 'other' })).rejects.toThrow(/database/i);
  expect(await Permission.countDocuments({ code: request })).toBe(0);
  await migrateIdeaPermissions(opts);
  await expect(migrateIdeaPermissions(opts)).resolves.toMatchObject({ changes: 0 });
  const requestId = (await Permission.findOne({ code: request }).lean())._id;
  const readId = (await Permission.findOne({ code: teamRead }).lean())._id;
  expect((await Role.findById(lead.id).lean()).permissions.map(String)).toEqual([read.id, String(requestId)]);
  expect((await Scoped.findOne({ roleId: lead.id }).lean()).permissions.map(String)).toEqual([read.id, String(requestId), String(readId)]);
  expect((await Scoped.findOne({ roleId: sales.id }).lean()).permissions.map(String)).toEqual([String(requestId)]);
  expect((await Assignment.findById(custom.id).lean()).overridePermissions).toEqual([]);
});
