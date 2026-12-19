jest.mock('../../../src/config/queue', () => ({
  createWorker: jest.fn(),
}));

jest.mock('../../../src/modules/finance/services/financeSnapshotQueue.service', () => ({
  QUEUE_NAME: 'finance-snapshot-recalculation',
}));

jest.mock('../../../src/modules/finance/services/financeSnapshot.service', () => ({
  processLegacyRecalculationJob: jest.fn().mockResolvedValue({ snapshotStatus: 'ESTIMATED' }),
}));

jest.mock('../../../src/modules/finance/repositories/financeImport.repository', () => ({
  markImportBatchRecalculationFailed: jest.fn().mockResolvedValue({}),
}));

const { createWorker } = require('../../../src/config/queue');
const financeSnapshotService = require('../../../src/modules/finance/services/financeSnapshot.service');
const { startFinanceSnapshotWorker } = require('../../../src/modules/finance/workers/financeSnapshot.worker');

describe('financeSnapshot.worker', () => {
  test('passes the legacy batch to the snapshot transaction', async () => {
    startFinanceSnapshotWorker();
    const processor = createWorker.mock.calls[0][1];

    await processor({
      data: { orderItemId: 'item-1', importBatchId: 'batch-1' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    });

    expect(createWorker).toHaveBeenCalledWith('finance-snapshot-recalculation', expect.any(Function), { concurrency: 10 });
    expect(financeSnapshotService.processLegacyRecalculationJob).toHaveBeenCalledWith('item-1', 'batch-1');
  });
});
