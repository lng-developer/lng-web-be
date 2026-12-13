require('../../../src/config/loadEnv');
const mongoose = require('mongoose');
const workbench = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');
const vendor = require('../../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const customization = require('../../../src/modules/customization/repositories/customizationPayload.repository');
const media = require('../../../src/modules/media/repositories/mediaAsset.repository');

const targets = {
  orderworkbenchprojections: [workbench.rewriteProjectionStorage, 'ORDER_WORKBENCH_PACKED_WRITE'],
  vendorsubmissions: [vendor.rewritePayloadStorage, 'VENDOR_SUBMISSION_PACKED_WRITE'],
  customizationpayloads: [customization.rewritePayloadStorage, 'CUSTOMIZATION_PACKED_WRITE'],
  mediaassets: [media.rewriteAssetPathStorage, 'MEDIA_ASSET_DERIVED_PATH_WRITE'],
};

async function main(args) {
  const options = new Map();
  for (const arg of args) {
    const match = /^--(collection|mode|limit|apply)=(.+)$/.exec(arg);
    if (!match || options.has(match[1])) throw new Error('Invalid storage rewrite arguments');
    options.set(match[1], match[2]);
  }
  const collection = options.get('collection');
  const mode = options.get('mode') || 'pack';
  const limit = Number(options.get('limit') ?? 0);
  const target = options.get('apply');
  const supportedModes = collection === 'orderworkbenchprojections' ? ['pack', 'inline', 'compact'] : ['pack', 'inline'];
  if (!Object.hasOwn(targets, collection) || !supportedModes.includes(mode) || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error(`Expected --collection=${Object.keys(targets).join('|')} [--mode=pack|inline|compact] [--limit=N] [--apply=database]. Compact is only for Workbench.`);
  }
  const [rewrite, writerFlag] = targets[collection];
  if (target && mode === 'inline' && process.env[writerFlag] === 'true') {
    throw new Error(`Disable ${writerFlag} before restoring inline storage`);
  }
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    const dryRun = !target;
    process.stdout.write(`${JSON.stringify({ database, collection, mode, dryRun, limit })}\n`);
    if (target && target !== database) throw new Error('Apply database does not match the connected database');
    const result = await rewrite({ mode, dryRun, limit });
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
