jest.mock('../../../src/modules/hr/models/attendanceImportBatch.model', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));

const AttendanceImportBatch = require('../../../src/modules/hr/models/attendanceImportBatch.model');
const repository = require('../../../src/modules/hr/repositories/attendanceImportBatch.repository');

describe('attendance import batch repository', () => {
  beforeEach(() => jest.clearAllMocks());

  test('claims a missing batch as processing', async () => {
    AttendanceImportBatch.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    AttendanceImportBatch.create.mockResolvedValue({
      toObject: () => ({ sourceBatchId: 'batch-1', status: 'PROCESSING', punchCount: 2 }),
    });

    await expect(repository.claim('batch-1', 2)).resolves.toEqual({
      acquired: true,
      batch: { sourceBatchId: 'batch-1', status: 'PROCESSING', punchCount: 2 },
    });
  });

  test('atomically reclaims only a failed batch', async () => {
    const batch = { sourceBatchId: 'batch-1', status: 'PROCESSING', punchCount: 3 };
    AttendanceImportBatch.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(batch) });

    await expect(repository.claim('batch-1', 3)).resolves.toEqual({ acquired: true, batch });
    expect(AttendanceImportBatch.findOneAndUpdate).toHaveBeenCalledWith(
      { sourceBatchId: 'batch-1', status: 'FAILED' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'PROCESSING', punchCount: 3 }) }),
      expect.objectContaining({ returnDocument: 'after', runValidators: true }),
    );
    expect(AttendanceImportBatch.create).not.toHaveBeenCalled();
  });

  test('returns the winning batch after a duplicate create race', async () => {
    const batch = { sourceBatchId: 'batch-1', status: 'PROCESSING', punchCount: 2 };
    AttendanceImportBatch.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    AttendanceImportBatch.create.mockRejectedValue(Object.assign(new Error('duplicate'), { code: 11000 }));
    AttendanceImportBatch.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(batch) });

    await expect(repository.claim('batch-1', 2)).resolves.toEqual({ acquired: false, batch });
  });
});


test('device batch reclaims expired leases and fences old owners', async () => {
  jest.clearAllMocks();
  const batch = { sourceBatchId: 'device-attendance:batch', status: 'PROCESSING' };
  AttendanceImportBatch.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue(batch) });
  const claimed = await repository.claim('device-attendance:batch', 2);
  expect(claimed.token).toEqual(expect.any(String));
  expect(AttendanceImportBatch.findOneAndUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({
    sourceBatchId: 'device-attendance:batch',
    $or: expect.arrayContaining([expect.objectContaining({ status: 'PROCESSING' })]),
  }));
  AttendanceImportBatch.updateOne.mockResolvedValue({ matchedCount: 0 });
  await expect(repository.renew('device-attendance:batch', claimed.token)).resolves.toBe(false);
  await repository.complete('device-attendance:batch', {}, claimed.token);
  expect(AttendanceImportBatch.findOneAndUpdate.mock.calls[1][0]).toEqual(expect.objectContaining({
    leaseToken: claimed.token, status: 'PROCESSING', leaseExpiresAt: expect.objectContaining({ $gt: expect.any(Date) }),
  }));
});
