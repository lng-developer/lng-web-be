// node src/modules/vendorSubmission/scripts/reconcileSubmittedCosts.js <manifest.json> [--apply]
// Manifest entries are keyed by submission ID. lineIds maps submission IDs to verified BurgerPrints line IDs.
const fs = require('node:fs');
const { connectDatabase, disconnectDatabase } = require('../../../config/database');
const { reconcileSubmittedCosts } = require('../services/vendorOrderCost.service');

async function main([file, mode, ...extra]) {
  if (!file || extra.length || (mode && mode !== '--apply')) throw new Error('Expected <manifest.json> [--apply]');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entries = Object.entries(manifest);
  if (!entries.length) throw new Error('Empty reconciliation manifest');
  for (const [id, options] of entries) {
    if (!/^[a-f\d]{24}$/i.test(id) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => !['lineIds', 'shareDuplicateShipping', 'cancelledVendorOrderId', 'reconcileMango', 'billedCostCenterId'].includes(key))
      || ('billedCostCenterId' in options && (typeof options.billedCostCenterId !== 'string' || !/^[a-f\d]{24}$/i.test(options.billedCostCenterId)))
      || ('cancelledVendorOrderId' in options && (typeof options.cancelledVendorOrderId !== 'string' || !options.cancelledVendorOrderId.trim()))
      || ['shareDuplicateShipping', 'reconcileMango'].some(key => key in options && typeof options[key] !== 'boolean')) {
      throw new Error('Invalid submission or reconciliation options');
    }
  }
  const connection = await connectDatabase();
  try {
    for (const [id, options] of entries) {
      const entries = await reconcileSubmittedCosts(id, { ...options, preview: mode !== '--apply' });
      process.stdout.write(JSON.stringify({ database: connection.name, preview: mode !== '--apply', submissionId: id,
        costs: entries.map(({ row, cost }) => ({ orderItemId: row.orderItemId, totalAmount: cost.totalAmount,
          currency: cost.currency, allocation: cost.allocation })) }) + '\n');
    }
  } finally {
    await disconnectDatabase();
  }
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
