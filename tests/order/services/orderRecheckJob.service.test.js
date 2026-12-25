jest.mock('../../../src/config', () => ({ redis: { enabled: true } }));
jest.mock('../../../src/modules/auth/public', () => ({ canAccessScope: jest.fn(() => true) }));
jest.mock('../../../src/modules/order/services/orderAccess.service', () => ({ assertCanReadShop: jest.fn() }));
jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({ findById: jest.fn() }));
jest.mock('../../../src/modules/order/repositories/orderRecheckJob.repository', () => ({
  create: jest.fn(), findById: jest.fn(), findActive: jest.fn(), claim: jest.fn(), requeueStale: jest.fn(), complete: jest.fn(), fail: jest.fn(),
  failUnfinishedManualSelection: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderRecheckJobQueue.service', () => ({ enqueue: jest.fn() }));
jest.mock('../../../src/modules/mapping/public', () => ({ recheckFulfillmentPlan: jest.fn(), selectFulfillmentPlan: jest.fn() }));
jest.mock('../../../src/modules/production/public', () => ({ createOrRecheckTaskForOrderItem: jest.fn() }));

const config = require('../../../src/config');
const authPublic = require('../../../src/modules/auth/public');
const itemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const repository = require('../../../src/modules/order/repositories/orderRecheckJob.repository');
const queue = require('../../../src/modules/order/services/orderRecheckJobQueue.service');
const mappingPublic = require('../../../src/modules/mapping/public');
const productionPublic = require('../../../src/modules/production/public');
const service = require('../../../src/modules/order/services/orderRecheckJob.service');

describe('orderRecheckJob.service', () => {
  const orderItemId = '660000000000000000000101';
  const orderId = '660000000000000000000102';
  const shopId = '660000000000000000000201';
  const jobId = '660000000000000000000301';
  const selection = { vendorProductId: '660000000000000000000401', vendorCostCenterId: '660000000000000000000501' };
  const selectionType = 'MANUAL_VENDOR_SELECTION';

  test.each(['MAPPING', 'PRODUCTION', selectionType])('checks %s shop access before reporting a disabled queue', async (type) => {
    const auth = { actionRbac: true };
    config.redis.enabled = false;
    try {
      authPublic.canAccessScope.mockReturnValueOnce(false);
      await expect(service.requestRecheckJob(orderItemId, type, auth, selection)).rejects.toMatchObject({ statusCode: 403 });
      await expect(service.requestRecheckJob(orderItemId, type, auth, selection)).rejects.toMatchObject({ statusCode: 503 });
      expect(repository.create).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally {
      config.redis.enabled = true;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    itemRepository.findById.mockResolvedValue({ _id: orderItemId, orderId, shopId });
    repository.findActive.mockResolvedValue(null);
    repository.create.mockResolvedValue({ _id: '660000000000000000000301', orderItemId, shopId, type: 'MAPPING', status: 'QUEUED' });
    queue.enqueue.mockResolvedValue();
  });

  test('queues a single active mapping recheck', async () => {
    const result = await service.requestRecheckJob(orderItemId, 'MAPPING', { permissions: ['MAPPING:WRITE'] });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ activeKey: `MAPPING:${orderItemId}`, type: 'MAPPING' }));
    expect(queue.enqueue).toHaveBeenCalledWith('660000000000000000000301');
    expect(result).toMatchObject({ status: 'QUEUED', type: 'MAPPING' });
  });

  test('persists the chosen vendor and cost center before enqueueing Apply', async () => {
    repository.create.mockResolvedValue({ _id: jobId, type: selectionType, status: 'QUEUED' });
    await expect(service.requestRecheckJob(orderItemId, selectionType, { permissions: ['MAPPING:WRITE'] }, selection))
      .resolves.toMatchObject({ id: jobId, type: selectionType, status: 'QUEUED' });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      activeKey: `${selectionType}:${orderId}`, input: selection,
    }));
    expect(queue.enqueue).toHaveBeenCalledWith(jobId, selectionType);
    expect(mappingPublic.selectFulfillmentPlan).not.toHaveBeenCalled();
  });

  test('reuses the same pending selection and rejects a different one', async () => {
    repository.findActive.mockResolvedValue({ _id: jobId, orderItemId, type: selectionType, status: 'PROCESSING', input: selection });
    const actor = { permissions: ['MAPPING:WRITE'] };
    await expect(service.requestRecheckJob(orderItemId, selectionType, actor, selection))
      .resolves.toMatchObject({ id: jobId, reused: true });
    await expect(service.requestRecheckJob(orderItemId, selectionType, actor, {
      ...selection, vendorCostCenterId: '660000000000000000000502',
    })).rejects.toMatchObject({ statusCode: 409 });
    const otherItemId = '660000000000000000000103';
    itemRepository.findById.mockResolvedValueOnce({ _id: otherItemId, orderId, shopId });
    await expect(service.requestRecheckJob(otherItemId, selectionType, actor, selection))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.findActive).toHaveBeenLastCalledWith(`${selectionType}:${orderId}`);
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('completes a manual selection job only after Mapping finishes', async () => {
    const plan = { status: 'READY', selectionMode: 'MANUAL' };
    repository.claim.mockResolvedValue({ orderItemId, type: selectionType, input: selection, requestedBy: 'actor' });
    mappingPublic.selectFulfillmentPlan.mockResolvedValue(plan);
    await service.processRecheckJob(jobId);
    expect(mappingPublic.selectFulfillmentPlan).toHaveBeenCalledWith(orderItemId, selection,
      expect.objectContaining({ system: true, accountId: 'actor' }), { waitForSideEffects: true, backgroundSync: true });
    expect(repository.complete).toHaveBeenCalledWith(jobId, plan);
  });

  test('preserves a running selection when the enqueue response was lost', async () => {
    const job = { _id: jobId, type: selectionType };
    repository.create.mockResolvedValue({ ...job, status: 'QUEUED' });
    queue.enqueue.mockRejectedValueOnce(new Error('Redis timeout'));
    repository.failUnfinishedManualSelection.mockResolvedValueOnce({ matchedCount: 0 });
    repository.findById.mockResolvedValueOnce({ ...job, status: 'PROCESSING' });
    await expect(service.requestRecheckJob(orderItemId, selectionType, { permissions: ['MAPPING:WRITE'] }, selection))
      .resolves.toMatchObject({ id: jobId, status: 'PROCESSING' });
    expect(repository.failUnfinishedManualSelection).toHaveBeenCalledWith(jobId, 'Queue unavailable', ['QUEUED']);
  });

  test('requeues an orphaned queued job instead of polling it forever', async () => {
    repository.findActive.mockResolvedValue({
      _id: '660000000000000000000301', orderItemId, shopId, type: 'MAPPING', status: 'QUEUED',
    });

    const result = await service.requestRecheckJob(orderItemId, 'MAPPING', { permissions: ['MAPPING:WRITE'] });

    expect(repository.create).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith('660000000000000000000301');
    expect(result).toMatchObject({ status: 'QUEUED', reused: true });
  });

  test('recovers a processing job only after it is stale', async () => {
    const staleJob = {
      _id: '660000000000000000000301', orderItemId, shopId, type: 'MAPPING', status: 'PROCESSING',
      startedAt: new Date(Date.now() - (6 * 60 * 1000)),
    };
    repository.findActive.mockResolvedValue(staleJob);
    repository.requeueStale.mockResolvedValue({ ...staleJob, status: 'QUEUED', startedAt: null });

    await service.requestRecheckJob(orderItemId, 'MAPPING', { permissions: ['MAPPING:WRITE'] });

    expect(repository.requeueStale).toHaveBeenCalledWith(staleJob._id, expect.any(Date));
    expect(queue.enqueue).toHaveBeenCalledWith(staleJob._id);
  });

  test.each([
    ['MAPPING', 'recheckFulfillmentPlan'],
    ['PRODUCTION', 'createOrRecheckTaskForOrderItem'],
  ])('processes only the requested %s job', async (type, method) => {
    const requestedBy = '660000000000000000000801';
    repository.claim.mockResolvedValue({ _id: jobId, orderItemId, shopId, type, requestedBy });
    repository.complete.mockImplementation(async (_id, result) => ({ _id, orderItemId, shopId, type, status: 'COMPLETED', result }));
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: 'READY' });
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({ status: 'NEED_SCALE' });

    await service.processRecheckJob(jobId);

    expect(type === 'MAPPING' ? mappingPublic[method] : productionPublic[method]).toHaveBeenCalled();
    expect(type === 'MAPPING' ? productionPublic.createOrRecheckTaskForOrderItem : mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    if (type === 'MAPPING') {
      expect(mappingPublic.recheckFulfillmentPlan).toHaveBeenCalledWith(
        orderItemId, expect.objectContaining({ recordRecheck: true, deferSideEffects: true }), expect.objectContaining({ accountId: requestedBy }),
      );
    }
  });
});
