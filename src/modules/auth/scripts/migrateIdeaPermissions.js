const mongoose = require('mongoose');
const Permission = require('../models/permission.model');
const Role = require('../models/role.model');
const ScopedRolePermission = require('../models/scopedRolePermission.model');
const AccessAssignment = require('../models/accessAssignment.model');
const { invalidatePermissionCache } = require('../services/authManager.service');
const { buildPermissionDescription } = require('./seedRbac');

const REQUEST = 'DESIGN:IDEA_REQUEST';
const TEAM_READ = 'DESIGN:IDEA_TEAM_READ';

async function migrateIdeaPermissions({ apply = false, expectedDatabase } = {}) {
  const database = mongoose.connection.db.databaseName;
  if (apply && database !== expectedDatabase) throw new Error('Confirm the target database with --database=<name>');
  const roles = await Role.find({ code: { $in: ['SALES', 'SALES_LEADER', 'ADMIN', 'SUPER_ADMIN'] } }).lean();
  const leader = roles.find(role => role.code === 'SALES_LEADER');
  if (!leader || !roles.some(role => role.code === 'SALES')) throw new Error('Missing sales roles');
  const roleIds = roles.map(role => role._id);
  const assignments = await AccessAssignment.find({ roleId: { $in: roleIds }, status: 'active' }).lean();
  const rules = await ScopedRolePermission.find({ roleId: { $in: roleIds }, scopeType: 'team' }).lean();
  const ids = new Map();
  let changes = 0;
  for (const code of [REQUEST, TEAM_READ]) {
    let permission = await Permission.findOne({ code }).lean();
    if (!permission) {
      changes += 1;
      if (apply) {
        permission = await Permission.findOneAndUpdate({ code }, {
          $setOnInsert: { code, name: code === REQUEST ? 'Request ideas' : 'View team ideas', description: buildPermissionDescription(code) },
        }, { upsert: true, returnDocument: 'after' }).lean();
      }
    }
    ids.set(code, permission?._id);
  }
  async function extend(model, row, codes) {
    const missing = codes.map(code => ids.get(code)).filter(id => !row.permissions.some(existing => String(existing) === String(id)));
    if (!missing.length) return;
    changes += 1;
    if (apply) await model.updateOne({ _id: row._id }, { $addToSet: { permissions: { $each: missing } } });
  }
  for (const role of roles) await extend(Role, role, [REQUEST]);
  const leaderTeams = new Set();
  for (const rule of rules) {
    const isLead = String(rule.roleId) === String(leader._id);
    if (isLead) leaderTeams.add(String(rule.scopeId));
    await extend(ScopedRolePermission, rule, isLead ? [REQUEST, TEAM_READ] : [REQUEST]);
  }
  // A scoped rule replaces inherited permissions. Preserve them when creating the first team rule.
  for (const row of assignments) {
    if (row.scopeType !== 'team' || String(row.roleId) !== String(leader._id) || leaderTeams.has(String(row.scopeId))) continue;
    leaderTeams.add(String(row.scopeId));
    changes += 1;
    if (!apply) continue;
    const permissions = [...new Set([...leader.permissions, ids.get(REQUEST), ids.get(TEAM_READ)].map(String))];
    await ScopedRolePermission.updateOne({ roleId: leader._id, scopeType: 'team', scopeId: row.scopeId },
      { $setOnInsert: { permissions } }, { upsert: true, runValidators: true });
  }
  const accounts = new Set(assignments.map(row => String(row.accountId)));
  if (apply) {
    for (const accountId of accounts) await invalidatePermissionCache(accountId, { strict: true });
  }
  return { database, apply, changes, accounts: accounts.size, overrides: assignments.filter(row => Array.isArray(row.overridePermissions)).length };
}

if (require.main === module) {
  const { disconnectRedis } = require('../../../config/redis');
  const config = require('../../../config');
  (async () => {
    try {
      await mongoose.connect(config.database.uri, { autoCreate: false, autoIndex: false });
      const result = await migrateIdeaPermissions({
        apply: process.argv.includes('--apply'),
        expectedDatabase: process.argv.find(arg => arg.startsWith('--database='))?.slice(11),
      });
      process.stdout.write(JSON.stringify(result) + '\n');
    } finally {
      await disconnectRedis();
      await mongoose.disconnect();
    }
  })().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}

module.exports = { migrateIdeaPermissions };
