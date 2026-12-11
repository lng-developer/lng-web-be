require('../../../config/loadEnv');
const mongoose = require('mongoose');
const { rewriteLedgerEvidence } = require('../services/ledgerEvidenceRewrite.service');

async function main(args) {
  const batches = args.filter((arg) => /^--batch=[a-f0-9]{24}$/i.test(arg)).map((arg) => arg.slice(8));
  const targets = args.filter((arg) => /^--apply=[\w-]+$/.test(arg));
  const restore = args.includes('--restore');
  if (targets.length > 1 || args.length !== batches.length + targets.length + Number(restore)) {
    throw new Error('Usage: rewriteLedgerSourceEvidence.js [--batch=id ...] [--restore] [--apply=database]');
  }
  const dryRun = targets.length === 0;
  if (!dryRun && restore && process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE === 'true') {
    throw new Error('Disable ledger reference writes before restoring inline evidence');
  }
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    process.stdout.write(`${JSON.stringify({ database, dryRun, restore })}\n`);
    if (!dryRun && targets[0] !== `--apply=${database}`) throw new Error('Apply database does not match the connected database');
    const result = await rewriteLedgerEvidence({ restore, dryRun, batchIds: [...new Set(batches)] });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.conflicts || (restore && (result.unavailableBatches || result.mismatch))) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
