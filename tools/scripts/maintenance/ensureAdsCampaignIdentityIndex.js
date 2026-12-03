const mongoose = require('mongoose');
const AdsSpendDaily = require('../../../src/modules/finance/models/adsSpendDaily.model');

async function ensureAdsCampaignIdentityIndex({ apply = false } = {}) {
  const [key, options] = AdsSpendDaily.schema.indexes().find(([, index]) => index.name === 'ads_campaign_identity');
  const identity = Object.fromEntries(Object.keys(key).map((field) => [field, { $ifNull: [`$${field}`, null] }]));
  const duplicates = await AdsSpendDaily.aggregate([
    { $match: { campaignId: { $type: 'string' } } },
    { $group: { _id: identity, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $count: 'groups' },
  ]);
  const duplicateGroups = duplicates[0]?.groups || 0;
  if (apply && duplicateGroups) throw new Error('Duplicate campaign identities require review before creating the index');
  if (apply) await AdsSpendDaily.collection.createIndex(key, options);
  return { database: mongoose.connection.name, apply, duplicateGroups, index: options.name };
}

async function main() {
  const config = require('../../../src/config');
  await mongoose.connect(config.database.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
  try {
    const apply = process.argv.includes('--apply');
    const expectedDatabase = process.argv.find((arg) => arg.startsWith('--database='))?.slice(11);
    if (apply && expectedDatabase !== mongoose.connection.name) throw new Error('--database must match the connected database for --apply');
    process.stdout.write(`${JSON.stringify(await ensureAdsCampaignIdentityIndex({ apply }))}\n`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

module.exports = { ensureAdsCampaignIdentityIndex };
