require('../../../config/loadEnv');
const mongoose = require('mongoose');
const { rewriteCustomizationInputs } = require('../repositories/productionTask.repository');

async function main(args) {
  const options = new Map();
  for (const arg of args) {
    const match = /^--(mode|limit|apply)=(.+)$/.exec(arg);
    if (!match || options.has(match[1])) throw new Error('Invalid production customization rewrite arguments');
    options.set(match[1], match[2]);
  }
  const mode = options.get('mode') || 'pack';
  const limit = Number(options.get('limit') ?? 0);
  const target = options.get('apply');
  if (!['pack', 'inline'].includes(mode) || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('Expected --mode=pack|inline [--limit=N] [--apply=database]');
  }
  if (target && mode === 'inline' && process.env.PRODUCTION_TASK_CUSTOMIZATION_PACKED_WRITE === 'true') {
    throw new Error('Disable packed production task writes before restoring inline customization');
  }
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    const dryRun = !target;
    process.stdout.write(`${JSON.stringify({ database, mode, dryRun, limit })}\n`);
    if (target && target !== database) throw new Error('Apply database does not match the connected database');
    const result = await rewriteCustomizationInputs({ mode, dryRun, limit });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.conflicts) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
