const mongoose = require('mongoose');
const { actionCodes } = require('../../../src/modules/auth/services/actionAccess.service');
const roles = require('../../../src/modules/auth/constants/localActionRoles');
const Permission = require('../../../src/modules/auth/models/permission.model');
const Role = require('../../../src/modules/auth/models/role.model');
const Scope = require('../../../src/modules/auth/models/scopeRegistry.model');
const Shop = require('../../../src/modules/shop/models/shop.model');
const Team = require('../../../src/modules/organization/models/team.model');
const Department = require('../../../src/modules/organization/models/department.model');
const Vendor = require('../../../src/modules/vendor/models/vendor.model');
const { syncActionPermissions } = require('../../../src/modules/auth/scripts/syncActionPermissions');
const { syncScopeRegistry, deactivateScope } = require('../../../src/modules/auth/services/authAdmin.service');

function assertLocalTarget(connection) {
  const hosts = connection.getClient().options.hosts;
  if (!['lng_web_be_rbac_local', 'lng_web_be_rbac_qa'].includes(connection.name)
    || !hosts.length || hosts.some(({ host }) => host !== '127.0.0.1')
    || connection.host !== '127.0.0.1') {
    throw new Error('Expected a dedicated loopback RBAC database');
  }
}

function planScopes(type, records, existing) {
  const byId = new Map(existing.map(row => [String(row.scopeId), row]));
  const sync = [];
  for (const row of records) {
    const previous = byId.get(String(row._id));
    byId.delete(String(row._id));
    const status = row.status?.toLowerCase() === 'active' ? 'active' : 'inactive';
    if (previous?.status !== status || previous.name !== row.name) {
      sync.push({ scopeType: type, scopeId: row._id, name: row.name, status });
    }
  }
  // Never transfer grants by name. Deactivation refuses an orphan with active grants.
  const retire = [...byId.values()].filter(row => row.status === 'active');
  return { sync, retire };
}

async function seedLocalActionRbac({ apply = false } = {}) {
  assertLocalTarget(mongoose.connection);
  const known = new Set(actionCodes);
  for (const role of roles) {
    if (role.permissions.some(code => !known.has(code))) throw new Error(`Unknown action in ${role.code}`);
  }
  const existing = new Set((await Role.find({}, 'code').lean()).map(r => r.code));
  const missing = roles.filter(role => !existing.has(role.code));
  const catalog = await syncActionPermissions({ apply });
  if (apply && missing.length) {
    const ids = new Map((await Permission.find({}, 'code').lean()).map(p => [p.code, p._id]));
    await Role.bulkWrite(missing.map(({ code, name, scope, permissions }) => ({
      updateOne: {
        filter: { code },
        update: { $setOnInsert: {
          code, name, description: `Recommended scope — ${scope}`,
          permissions: permissions.map(key => ids.get(key)),
        } },
        upsert: true,
      },
    })));
  }
  const scopes = {};
  for (const [type, Model] of Object.entries({ shop: Shop, department: Department, team: Team, vendor: Vendor })) {
    const rows = await Model.find({}, 'name status').lean();
    const entries = await Scope.find({ scopeType: type }).lean();
    const { sync, retire } = planScopes(type, rows, entries);
    scopes[type] = { total: rows.length, sync: sync.length, retire: retire.length };
    if (apply) {
      for (const payload of sync) await syncScopeRegistry(payload);
      for (const row of retire) await deactivateScope(row._id);
    }
  }
  return { database: mongoose.connection.name, apply, actions: catalog.registered,
    missingActions: catalog.missing, missingRoles: missing.length, scopes };
}

async function main() {
  const uri = process.env.ACTION_RBAC_LOCAL_URI;
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/lng_web_be_rbac_(local|qa)$/.test(uri || '')) {
    throw new Error('Set ACTION_RBAC_LOCAL_URI to a dedicated loopback database without credentials or query parameters');
  }
  await mongoose.connect(uri, {
    directConnection: true, autoIndex: false, autoCreate: false,
    user: process.env.ACTION_RBAC_LOCAL_USER, pass: process.env.ACTION_RBAC_LOCAL_PASSWORD, authSource: 'admin',
  });
  try {
    const report = await seedLocalActionRbac({ apply: process.argv.includes('--apply') });
    process.stdout.write(JSON.stringify(report) + '\n');
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});

module.exports = { assertLocalTarget, planScopes, seedLocalActionRbac };
