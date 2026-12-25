jest.mock('../../src/config', () => ({ redis: { enabled: true }, backgroundJobsEnabled: true, outboundEnabled: true }));
jest.mock('../../src/config/queue', () => ({ createQueue: jest.fn(), createWorker: jest.fn() }));
jest.mock('../../src/modules/auth/public', () => ({ getCurrentAccount: jest.fn(), buildAuthContext: jest.fn() }));
jest.mock('../../src/modules/shipment/public', () => ({ recheckSelectedShipments: jest.fn() }));
jest.mock('../../src/modules/fulfillment/services/fulfillmentOrder.service', () => ({ selectPendingShipments: jest.fn() }));

const { createQueue } = require('../../src/config/queue');
const auth = require('../../src/modules/auth/public');
const shipment = require('../../src/modules/shipment/public');
const { selectPendingShipments } = require('../../src/modules/fulfillment/services/fulfillmentOrder.service');
const { getJob, processJob, requestJob } = require('../../src/modules/fulfillment/services/trackingRecheckJob.service');

const context = { accountId: 'account-a' };
const query = { provider: 'LNG_GROUP' };

test('refuses to resume a saved tracking selection after bulk permission is revoked', async () => {
  auth.actionRbacEnabled = () => true;
  auth.projectAction = jest.fn(() => { throw new Error('Forbidden'); });
  auth.buildAuthContext.mockReturnValue(context);
  try {
    const data = { owner: context.accountId, query, selection: [['shipment', 'submission']] };
    await expect(processJob({ data })).rejects.toThrow('Forbidden');
    expect(auth.projectAction).toHaveBeenCalledWith(context, 'SHIPMENTS:LIST+SHIPMENTS:RECHECK+SHIPMENTS:BULK_RECHECK',
      ['SHIPMENTS:READ', 'SHIPMENTS:WRITE']);
    expect(shipment.recheckSelectedShipments).not.toHaveBeenCalled();
  } finally {
    delete auth.actionRbacEnabled;
    delete auth.projectAction;
  }
});

test('enqueues an owner-scoped job and protects progress from another operator', async () => {
  const job = { id: 'job', data: { owner: context.accountId, query }, getState: jest.fn().mockResolvedValue('waiting') };
  const queue = { add: jest.fn().mockResolvedValue(job), getJob: jest.fn().mockResolvedValue(job) };
  createQueue.mockReturnValue(queue);
  expect(await requestJob(query, context)).toMatchObject({ id: 'job', status: 'QUEUED', processed: 0 });
  expect(queue.add).toHaveBeenCalledWith('recheck', { owner: context.accountId, query },
    expect.objectContaining({ deduplication: { id: 'account-a/LNG_GROUP' } }));
  await expect(getJob('job', { accountId: 'account-b' })).rejects.toMatchObject({ statusCode: 404 });
  job.progress = { total: 5, processed: 2 };
  job.getState.mockResolvedValue('active');
  expect(await getJob('job', context)).toMatchObject({ status: 'RUNNING', total: 5, processed: 2 });
});

test('snapshots IDs with the current permissions, persists progress and resumes without walking pending pages again', async () => {
  auth.getCurrentAccount.mockResolvedValue({ id: context.accountId });
  auth.buildAuthContext.mockReturnValue(context);
  selectPendingShipments.mockResolvedValue({ rows: [
    { shipmentId: 'one', submissionId: 'vendor-one' },
    { shipmentId: 'two', submissionId: 'vendor-two' },
    { shipmentId: 'three', submissionId: 'vendor-three' },
  ] });
  const job = {
    data: { owner: context.accountId, query },
    updateData: jest.fn(async (data) => { job.data = data; }),
    updateProgress: jest.fn(async (progress) => { job.progress = progress; }),
  };
  shipment.recheckSelectedShipments.mockImplementationOnce(async (ids, _account, _provider, { onResult }) => {
    expect(ids).toEqual(['one', 'two', 'three']);
    await onResult({ status: 'APPLIED' });
    throw new Error('worker stopped');
  });
  await expect(processJob(job)).rejects.toThrow('worker stopped');
  expect(job.progress).toEqual({ total: 3, processed: 1, applied: 1, skipped: 0, failed: 0 });
  shipment.recheckSelectedShipments.mockImplementationOnce(async (ids, account, provider, { onResult, selectedSubmissionIds }) => {
    expect(ids).toEqual(['two', 'three']);
    expect(account).toMatchObject(context);
    expect(provider).toBe('LNG_GROUP');
    expect([...selectedSubmissionIds]).toEqual(['vendor-one', 'vendor-two', 'vendor-three']);
    await onResult({ status: 'FAILED' });
    await onResult({ status: 'SKIPPED' });
  });
  expect(await processJob(job)).toEqual({ total: 3, processed: 3, applied: 1, skipped: 1, failed: 1 });
  expect(selectPendingShipments).toHaveBeenCalledTimes(1);
  expect(selectPendingShipments).toHaveBeenCalledWith(query, expect.objectContaining(context), false);
});
