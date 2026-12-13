const MongoIndexUsageSnapshot = require('../models/mongoIndexUsageSnapshot.model');
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');
const { hydrateVersionedPage, versionedPageKeyFields } = require('../../../shared/utils/readLargePage');
const { BSON } = require('mongoose').mongo;

function storageUpdate(snapshot, pack) {
  const stored = pack ? packBsonFields(snapshot, ['collections']) : unpackBsonFields(snapshot);
  return stored._packedBson
    ? { $set: { _packedBson: stored._packedBson }, $unset: { collections: 1 } }
    : { $set: { collections: stored.collections }, $unset: { _packedBson: 1 } };
}

async function upsertDaily(snapshot) {
  const { capturedOn, capturedAt, database, totals, collections } = snapshot;
  if (!Array.isArray(collections)) throw new Error('Index usage snapshot collections must be an array');
  const update = storageUpdate({ collections }, process.env.MONGO_INDEX_USAGE_PACKED_WRITE === 'true');
  const saved = await MongoIndexUsageSnapshot.findOneAndUpdate(
    { capturedOn },
    { ...update, $set: { capturedOn, capturedAt, database, totals, ...update.$set } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean();
  return unpackBsonFields(saved);
}

async function listRecent({ limit }) {
  const sort = { capturedAt: -1, _id: -1 };
  const readPage = () => MongoIndexUsageSnapshot.find({}).sort(sort).limit(limit).lean();
  if (!Number.isInteger(limit) || limit < 10 || limit > 30 || process.env.MONGO_PAGE_READ_STRATEGY === 'direct') {
    return (await readPage()).map(unpackBsonFields);
  }
  const keys = await MongoIndexUsageSnapshot.aggregate([
    { $sort: sort }, { $limit: limit }, { $project: versionedPageKeyFields },
  ]);
  const snapshots = await hydrateVersionedPage(keys, match => MongoIndexUsageSnapshot.find(match).lean(),
    { largeBatchCount: 10 });
  return (snapshots || await readPage()).map(unpackBsonFields);
}

async function rewriteHistory({ mode, dryRun = true, limit = 0 }) {
  if (!['pack', 'inline'].includes(mode)) throw new Error('Snapshot rewrite mode must be pack or inline');
  const pack = mode === 'pack';
  const filter = { _packedBson: { $exists: !pack }, ...(pack && { collections: { $type: 'array' } }) };
  const rows = MongoIndexUsageSnapshot.find(filter).sort({ capturedAt: -1, _id: -1 }).limit(limit).lean().cursor({ batchSize: 10 });
  const result = { scanned: 0, eligible: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  for await (const row of rows) {
    result.scanned += 1;
    const update = storageUpdate(row, pack);
    if (pack && !update.$set._packedBson) continue;
    const next = { ...row, ...update.$set };
    delete next[pack ? 'collections' : '_packedBson'];
    result.eligible += 1;
    result.beforeBytes += BSON.calculateObjectSize(row);
    result.afterBytes += BSON.calculateObjectSize(next);
    if (dryRun) continue;

    const saved = await MongoIndexUsageSnapshot.updateOne({
      ...filter, _id: row._id, capturedAt: row.capturedAt, updatedAt: row.updatedAt,
    }, update, { timestamps: false });
    result.written += saved.modifiedCount;
    result.conflicts += 1 - saved.modifiedCount;
  }
  return result;
}

module.exports = { listRecent, upsertDaily, rewriteHistory };
