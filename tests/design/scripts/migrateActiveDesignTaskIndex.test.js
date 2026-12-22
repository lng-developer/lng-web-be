test('never removes an unfamiliar index and handles an empty database', () => {
  const other = { unique: true, key: { listingId: 1, taskType: 1 }, name: 'custom_unique' };
  expect(buildMigrationPlan([other])).toMatchObject({ status: 'BLOCKED', dropIndexes: [], blockingIndexes: ['custom_unique'] });
  expect(buildMigrationPlan([]).supportIndexes).toHaveLength(6);
  expect(buildMigrationPlan([]).createIndex.name).toBe('unique_active_listing_variant_task');
});

const { buildMigrationPlan } = require('../../../src/modules/design/scripts/migrateActiveDesignTaskIndex');

test('replaces the legacy listing-scoped active task index with the variant-aware index', () => {
  expect(buildMigrationPlan([{
    name: 'listingId_1_taskType_1',
    key: { listingId: 1, taskType: 1 },
    unique: true,
    partialFilterExpression: { status: { $in: ['REQUESTED'] } },
  }])).toMatchObject({
    status: 'NEEDS_MIGRATION',
    dropIndexes: ['listingId_1_taskType_1'],
    createIndex: {
      key: { listingId: 1, listingVariantId: 1, taskType: 1 },
    },
  });
});

test('replaces both obsolete index definitions', () => {
  const partial = { status: { $in: ['REQUESTED', 'OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED', 'REJECTED'] } };
  expect(buildMigrationPlan([{
    name: 'listingId_1_taskType_1',
    key: { listingId: 1, taskType: 1 },
    unique: true,
  }, {
    name: 'listingId_1_listingVariantId_1_taskType_1',
    key: { listingId: 1, listingVariantId: 1, taskType: 1 },
    unique: true,
    partialFilterExpression: partial,
  }])).toMatchObject({
    status: 'NEEDS_MIGRATION',
    dropIndexes: ['listingId_1_taskType_1', 'listingId_1_listingVariantId_1_taskType_1'],
    createIndex: expect.objectContaining({ partialFilterExpression: { ...partial, listingId: { $type: 'objectId' } } }),
  });
});
