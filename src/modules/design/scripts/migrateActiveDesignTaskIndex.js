const mongoose = require('mongoose');
const config = require('../../../config');
const DesignTask = require('../models/designTask.model');
const { activeDesignTaskStatuses } = require('../constants/design.constants');

const name = 'unique_active_listing_variant_task';
const [key, { partialFilterExpression }] = DesignTask.schema.indexes().find(([, options]) => options.name === name);
const support = DesignTask.schema.indexes()
  .filter(([, options]) => options.partialFilterExpression?.ideaScope === 'TEAM')
  .map(([fields, options]) => ({ key: fields, partialFilterExpression: options.partialFilterExpression }));
const previous = {
  listingId_1_taskType_1: { listingId: 1, taskType: 1 },
  listingId_1_listingVariantId_1_taskType_1: key,
};
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function buildMigrationPlan(indexes = []) {
  const current = indexes.find(index => index.unique && same(index.key, key)
    && same(index.partialFilterExpression?.listingId, partialFilterExpression.listingId)
    && same(index.partialFilterExpression?.status, partialFilterExpression.status)
    && Object.keys(index.partialFilterExpression).length === 2);
  const dropIndexes = indexes.filter(index => {
    if (!index.unique || !same(previous[index.name], index.key)) return false;
    const filter = index.partialFilterExpression;
    return !filter || (Object.keys(filter).length === 1 && Array.isArray(filter.status?.$in)
      && filter.status.$in.every(status => activeDesignTaskStatuses.includes(status)));
  }).map(index => index.name);
  const blockingIndexes = indexes.filter(index => index !== current && !dropIndexes.includes(index.name)
    && (index.name === name || (index.unique && Object.values(previous).some(fields => same(fields, index.key)))))
    .map(index => index.name);
  const supportIndexes = support.filter(required => !indexes.some(index => !index.unique && same(index.key, required.key)
    && same(index.partialFilterExpression, required.partialFilterExpression)));
  const complete = current && !dropIndexes.length && !supportIndexes.length;
  return {
    status: blockingIndexes.length ? 'BLOCKED' : complete ? 'UP_TO_DATE' : 'NEEDS_MIGRATION',
    blockingIndexes, supportIndexes,
    dropIndexes,
    createIndex: current ? null : { name, key, partialFilterExpression },
  };
}

async function indexes() {
  try { return await DesignTask.collection.indexes(); } catch (error) {
    if (error.code === 26) return [];
    throw error;
  }
}

async function migrateIndex(apply = false) {
  const before = await indexes();
  const plan = buildMigrationPlan(before);
  const conflicts = await DesignTask.aggregate([
    { $match: partialFilterExpression },
    { $group: { _id: { listingId: '$listingId', variant: { $ifNull: ['$listingVariantId', null] }, type: '$taskType' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 20 },
  ]);
  const anomalies = await DesignTask.find({ ideaScope: { $ne: 'TEAM' }, $or: [
    { listingId: { $not: { $type: 'objectId' } } }, { shopId: { $not: { $type: 'objectId' } } },
  ] }).select('_id').limit(20).lean();
  const report = { ...plan, database: mongoose.connection.name, before, conflicts, anomalies };
  if (!apply || plan.status === 'UP_TO_DATE') return report;
  if (plan.blockingIndexes.length) throw new Error('Unknown unique index. Review the dry run before applying.');
  if (conflicts.length || anomalies.length) throw new Error('Resolve conflicts and anomalies in the dry run first.');
  if (plan.createIndex) await DesignTask.collection.createIndex(key, { name, unique: true, partialFilterExpression });
  for (const index of plan.supportIndexes) {
    await DesignTask.collection.createIndex(index.key, { partialFilterExpression: index.partialFilterExpression });
  }
  for (const index of plan.dropIndexes) await DesignTask.collection.dropIndex(index);
  return { ...report, after: buildMigrationPlan(await indexes()) };
}

async function main() {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(config.database.uri, { autoIndex: false, autoCreate: false });
  try {
    console.log(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY_RUN', ...await migrateIndex(apply) }));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { buildMigrationPlan, migrateIndex };
