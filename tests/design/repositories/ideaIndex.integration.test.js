const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const DesignTask = require('../../../src/modules/design/models/designTask.model');
const { migrateIndex } = require('../../../src/modules/design/scripts/migrateActiveDesignTaskIndex');
const { activeDesignTaskStatuses } = require('../../../src/modules/design/constants/design.constants');

jest.setTimeout(90000);
let db;
beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri(), { dbName: 'idea_index_test', autoIndex: false, autoCreate: false });
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

const id = () => new mongoose.Types.ObjectId();

test('a dry run on an empty database does not create indexes or the collection', async () => {
  expect((await migrateIndex()).status).toBe('NEEDS_MIGRATION');
  expect(await mongoose.connection.db.listCollections().toArray()).toHaveLength(0);
});

test('the old unique index can coexist during replacement, then permits independent Ideas', async () => {
  await DesignTask.collection.createIndex({ listingId: 1, listingVariantId: 1, taskType: 1 },
    { unique: true, partialFilterExpression: { status: { $in: activeDesignTaskStatuses } } });
  expect((await migrateIndex(false)).status).toBe('NEEDS_MIGRATION');
  expect((await migrateIndex(true)).after.status).toBe('UP_TO_DATE');
  expect((await migrateIndex(true)).status).toBe('UP_TO_DATE');
  expect((await DesignTask.collection.indexes()).filter(index => index.partialFilterExpression?.ideaScope === 'TEAM')).toHaveLength(6);
  await DesignTask.createIndexes();
  const idea = {
    taskType: 'IDEA', ideaScope: 'TEAM', requestedByAccountId: id(),
    ownerTeamId: id(), designTeamId: id(), productTypeGroupId: id(),
    title: 'Test', brief: 'Test', requestedOutputs: ['PNG'],
  };
  await DesignTask.create([idea, idea]);
  expect(await DesignTask.countDocuments({ ideaScope: 'TEAM' })).toBe(2);
  const psd = { taskType: 'PSD_TEMPLATE', listingId: id(), shopId: id(), listingVariantId: id() };
  await DesignTask.create(psd);
  await expect(DesignTask.create(psd)).rejects.toMatchObject({ code: 11000 });
  await DesignTask.create({ ...psd, listingVariantId: id() });
  await DesignTask.create({ ...psd, taskType: 'IDEA' });
  expect(await DesignTask.countDocuments({ taskType: 'IDEA', listingId: psd.listingId })).toBe(1);
});
