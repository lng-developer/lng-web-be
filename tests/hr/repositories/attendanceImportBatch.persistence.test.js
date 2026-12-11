const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const AttendanceImportBatch = require('../../../src/modules/hr/models/attendanceImportBatch.model');
const repository = require('../../../src/modules/hr/repositories/attendanceImportBatch.repository');

describe('attendance import batch claim persistence', () => {
  let mongo;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await AttendanceImportBatch.init();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  afterEach(() => AttendanceImportBatch.deleteMany({}));

  test('gives exactly one owner two concurrent claims for the same source batch', async () => {
    const results = await Promise.all([
      repository.claim('sql:race', 2),
      repository.claim('sql:race', 2),
    ]);

    expect(results.filter(({ acquired }) => acquired)).toHaveLength(1);
    expect(results.filter(({ acquired }) => !acquired)).toHaveLength(1);
    await expect(AttendanceImportBatch.countDocuments({
      sourceBatchId: 'sql:race', status: 'PROCESSING',
    })).resolves.toBe(1);
  });
  test('expired device claim is reclaimed and the old owner cannot finish it', async () => {
    const id = 'device-attendance:recovery';
    const first = await repository.claim(id, 1);
    await AttendanceImportBatch.updateOne({ sourceBatchId: id }, { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    const second = await repository.claim(id, 1);
    expect(second.acquired).toBe(true);
    expect(second.token).not.toBe(first.token);
    await expect(repository.renew(id, first.token)).resolves.toBe(false);
    await expect(repository.complete(id, { inserted: 1 }, first.token)).resolves.toBeNull();
    await expect(repository.complete(id, { inserted: 1 }, second.token)).resolves.toEqual(expect.objectContaining({ status: 'COMPLETED' }));
  });
});
