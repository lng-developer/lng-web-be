const assert = require('assert');
const mongoose = require('mongoose');
const config = require('../../../src/config');
const AdsZeroConfirmation = require('../../../src/modules/finance/models/adsZeroConfirmation.model');

async function main() {
  await mongoose.connect(config.database.uri, { autoIndex: false });
  const db = mongoose.connection.db;
  assert.strictEqual(db.databaseName, 'lng_web_be');
  const shopId = new mongoose.Types.ObjectId('6977176c9e8e7a4069e3816c');
  const date = '2026-11-13';
  const reportDate = { $gte: new Date(`${date}T00:00:00Z`), $lt: new Date('2026-11-14T00:00:00Z') };
  const command = await db.collection('extensioncommands').findOne({
    _id: new mongoose.Types.ObjectId('6af82a1a5ef8c47695a00225'), type: 'IMPORT_ADS_SPEND',
    status: 'SUCCEEDED', dateFrom: date, dateTo: date,
  });
  assert(command && String(command.shopId) === String(shopId) && command.result?.importedCount === 0 && command.result?.failedCount === 0, 'Expected successful empty import command');
  assert.strictEqual(await db.collection('adsspenddailies').countDocuments({ shopId, reportDate }), 0, 'Existing ad rows require investigation');
  assert.strictEqual(await db.collection('adsunassignedrows').countDocuments({ reportDate, salesChannelCode: 'AMAZON', marketplaceCode: 'US' }), 0, 'Unassigned ad rows require investigation');
  const key = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', currency: 'USD', date };
  const existing = await AdsZeroConfirmation.findOne(key).lean();
  if (!existing) {
    await AdsZeroConfirmation.create({ ...key, source: 'USER_CONFIRMED', evidence: 'User confirmed no Amazon ads ran; successful empty extension command 6af82a1a5ef8c47695a00225.' });
  }
  const saved = await AdsZeroConfirmation.find(key).lean();
  assert.strictEqual(saved.length, 1);
  process.stdout.write(`${JSON.stringify({ database: db.databaseName, created: !existing, confirmation: saved[0] })}\n`);
}
main().then(() => mongoose.disconnect()).catch(async (error) => { process.stderr.write(`${error.message}\n`); await mongoose.disconnect(); process.exitCode = 1; });
