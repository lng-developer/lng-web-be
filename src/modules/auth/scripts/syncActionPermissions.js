const { connectDatabase, disconnectDatabase } = require('../../../config/database');
const logger = require('../../../shared/utils/logger');
const { RBAC_CAPABILITIES, CAPABILITY_CODES } = require('../constants/rbacCapabilities');
const starterRoles = require('../constants/localActionRoles');
const Permission = require('../models/permission.model');
const Role = require('../models/role.model');

async function syncActionPermissions({ apply = false, syncRoles = false } = {}) {
  const existingPerms = await Permission.find({}, '_id code').lean();
  const known = new Set(existingPerms.map((p) => p.code));
  const missing = RBAC_CAPABILITIES.filter((cap) => !known.has(cap.code));

  if (apply) {
    await Permission.bulkWrite(RBAC_CAPABILITIES.map((cap) => ({
      updateOne: {
        filter: { code: cap.code },
        update: {
          $set: { name: cap.name, description: cap.description },
          $setOnInsert: { code: cap.code },
        },
        upsert: true,
      },
    })));
  }

  let rolesSummary = null;
  if (syncRoles) {
    const existingRoles = await Role.find({}, 'code').lean();
    const knownRoles = new Set(existingRoles.map((r) => r.code));
    const missingRoles = starterRoles.filter((r) => !knownRoles.has(r.code)).map((r) => r.code);

    if (apply) {
      const permByCode = new Map(
        (await Permission.find({ code: { $in: CAPABILITY_CODES } }, '_id code').lean())
          .map((p) => [p.code, p._id]),
      );
      await Role.bulkWrite(starterRoles.map((r) => ({
        updateOne: {
          filter: { code: r.code },
          update: {
            $set: {
              name: r.name,
              permissions: r.permissions.map((code) => permByCode.get(code)).filter(Boolean),
            },
            $setOnInsert: { code: r.code, isSystem: true },
          },
          upsert: true,
        },
      })));
    }

    rolesSummary = {
      totalCanonical: starterRoles.length,
      missing: missingRoles.length,
      missingCodes: missingRoles,
    };
  }

  return {
    apply,
    syncRoles,
    missing: missing.length,
    registered: CAPABILITY_CODES.length,
    legacy: [...known].filter((code) => !CAPABILITY_CODES.includes(code)).length,
    ...(rolesSummary ? { roles: rolesSummary } : {}),
  };
}

async function main() {
  const connection = await connectDatabase();
  try {
    const apply = process.argv.includes('--apply');
    const syncRoles = process.argv.includes('--sync-roles');
    if (apply && process.env.ACTION_RBAC_TARGET_DB !== connection.name) {
      throw new Error('Set ACTION_RBAC_TARGET_DB to the verified target database before applying');
    }
    logger.info('action_permission_catalog', {
      database: connection.name,
      ...await syncActionPermissions({ apply, syncRoles }),
    });
  } finally {
    await disconnectDatabase();
  }
}

if (require.main === module) main().catch((error) => {
  logger.error('action_permission_catalog_failed', { message: error.message });
  process.exitCode = 1;
});

module.exports = { syncActionPermissions };
