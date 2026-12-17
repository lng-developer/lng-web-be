const { connectDatabase, disconnectDatabase } = require('../../../config/database');
const logger = require('../../../shared/utils/logger');
const { actionCodes } = require('../services/actionAccess.service');
const Permission = require('../models/permission.model');
const { buildPermissionDescription } = require('./seedRbac');

async function syncActionPermissions({ apply = false } = {}) {
  const known = new Set((await Permission.find({}, 'code').lean()).map(p => p.code));
  const missing = actionCodes.filter(code => !known.has(code));
  if (apply && missing.length) {
    await Permission.bulkWrite(missing.map(code => ({
      updateOne: {
        filter: { code },
        update: { $setOnInsert: { code, name: code, description: buildPermissionDescription(code) } },
        upsert: true,
      },
    })));
  }
  return { apply, missing: missing.length, registered: actionCodes.length,
    legacy: [...known].filter(code => !actionCodes.includes(code)) };
}

async function main() {
  const connection = await connectDatabase();
  try {
    const apply = process.argv.includes('--apply');
    if (apply && process.env.ACTION_RBAC_TARGET_DB !== connection.name) {
      throw new Error('Set ACTION_RBAC_TARGET_DB to the verified target database before applying');
    }
    logger.info('action_permission_catalog', { database: connection.name, ...await syncActionPermissions({ apply }) });
  } finally {
    await disconnectDatabase();
  }
}

if (require.main === module) main().catch(error => {
  logger.error('action_permission_catalog_failed', { message: error.message });
  process.exitCode = 1;
});
module.exports = { syncActionPermissions };
