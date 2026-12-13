const { parseArgs } = require('node:util');
const mongoose = require('mongoose');
const config = require('../../../config');
const Vendor = require('../models/vendor.model');
const { migrateShippingRateTables } = require('../repositories/vendorCostCenter.repository');

async function run() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      database: { type: 'string' },
      'restore-inline': { type: 'boolean', default: false },
    },
  });
  const { apply, database, 'restore-inline': restoreInline } = values;
  if (apply && !database) throw new Error('--apply requires --database <expected database name>');

  try {
    await mongoose.connect(config.database.uri, {
      autoCreate: false,
      autoIndex: false,
      maxPoolSize: 4,
      serverSelectionTimeoutMS: 10000,
    });
    const actualDatabase = mongoose.connection.name;
    if (database && database !== actualDatabase) throw new Error(`Connected database is ${actualDatabase}, expected ${database}`);
    process.stdout.write(`${JSON.stringify({ database: actualDatabase, apply, restoreInline })}\n`);
    const vendors = restoreInline ? null : await Vendor.find({
      $or: [{ code: 'BURGERPRINTS' }, { providerKey: 'BURGERPRINTS' }],
    }).select('_id').lean();
    const result = await migrateShippingRateTables(vendors?.map((vendor) => vendor._id), { apply, restoreInline });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.conflicts) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
