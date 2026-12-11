const { parseArgs } = require('node:util');
const mongoose = require('mongoose');
const config = require('../../../config');
const { rewriteCostRateHistory } = require('../repositories/vendorCostCenter.repository');

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'string' },
      'restore-inline': { type: 'boolean', default: false },
    },
  });
  const { apply: target, 'restore-inline': restoreInline } = values;
  try {
    await mongoose.connect(config.database.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    const apply = target !== undefined;
    process.stdout.write(`${JSON.stringify({ database, apply, restoreInline })}\n`);
    if (apply && target !== database) throw new Error('Apply database does not match the connected database');
    const result = await rewriteCostRateHistory({ apply, restoreInline });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.conflicts) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
