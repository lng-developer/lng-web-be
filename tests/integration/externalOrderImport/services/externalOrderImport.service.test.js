jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportJob.repository', () => ({
  findById: jest.fn(),
  findIds: jest.fn(),
  findShopIdsByIds: jest.fn(),
  list: jest.fn(),
  updateCounters: jest.fn(),
  updateStatus: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository', () => ({
  summarizeOpenIssues: jest.fn(async () => []),
  countByJobStatus: jest.fn(),
  findById: jest.fn(),
  list: jest.fn(),
  listByJob: jest.fn(),
  transitionOpen: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository', () => ({
  summarizeOutcomes: jest.fn(async () => []),
  countStatusesByJob: jest.fn(),
  findByIds: jest.fn(),
  listAllByJob: jest.fn(),
  listByJob: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/sources/manualExcel/manualExcelImport.service', () => ({
  importManualExcelOrderReport: jest.fn(),
  importEtsySoldOrderItems: jest.fn(),
  prepareManualExcelOrderReport: jest.fn(),
  prepareEtsySoldOrderItems: jest.fn(),
  prepareQueuedManualExcelOrderReport: jest.fn(),
  prepareQueuedEtsySoldOrderItems: jest.fn(),
  prepareRawRecordsForJob: jest.fn(),
  retryManualImportJob: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/services/externalOrderImportQueue.service', () => ({
  assertQueueEnabled: jest.fn(),
  enqueueImportJob: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/services/postImportMappingQueue.service', () => ({
  enqueuePostImportMappingJob: jest.fn(),
}));

jest.mock('../../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
  isSuperAdmin: jest.fn(),
}));

jest.mock('../../../../src/modules/order/public', () => ({
  findItemById: jest.fn(),
}));

jest.mock('../../../../src/modules/mapping/public', () => ({
  listFulfillmentPlansByOrderItemIds: jest.fn(),
}));

jest.mock('../../../../src/modules/production/public', () => ({
  listTaskSummariesByOrderItemIds: jest.fn(),
}));

const jobRepository = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportJob.repository');
const issueRepository = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository');
const rawRecordRepository = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository');
const manualExcelImportService = require('../../../../src/modules/integration/externalOrderImport/sources/manualExcel/manualExcelImport.service');
const postImportMappingQueue = require('../../../../src/modules/integration/externalOrderImport/services/postImportMappingQueue.service');
const externalOrderImportQueue = require('../../../../src/modules/integration/externalOrderImport/services/externalOrderImportQueue.service');
const authPublic = require('../../../../src/modules/auth/public');
const orderPublic = require('../../../../src/modules/order/public');
const mappingPublic = require('../../../../src/modules/mapping/public');
const productionPublic = require('../../../../src/modules/production/public');
jest.mock('../../../../src/modules/media/public', () => ({ readSkippedImportArchive: jest.fn() }));
const service = require('../../../../src/modules/integration/externalOrderImport/services/externalOrderImport.service');

describe('externalOrderImport.service issue workflow', () => {
  const shopId = '660000000000000000000201';
  const otherShopId = '660000000000000000000202';

  beforeEach(() => {
    jest.clearAllMocks();
    authPublic.canAccessScope.mockReturnValue(true);
    authPublic.isSuperAdmin.mockReturnValue(false);
    jobRepository.findById.mockResolvedValue({ _id: '660000000000000000000601', shopId, status: 'COMPLETED' });
    jobRepository.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    jobRepository.findShopIdsByIds.mockResolvedValue([]);
    issueRepository.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    issueRepository.listByJob.mockResolvedValue({ items: [], total: 0, page: 1, limit: 1 });
    issueRepository.countByJobStatus.mockResolvedValue({ total: 0 });
    rawRecordRepository.listAllByJob.mockResolvedValue([]);
    rawRecordRepository.findByIds.mockResolvedValue([]);
    rawRecordRepository.countStatusesByJob.mockResolvedValue({ total: 0 });
    manualExcelImportService.prepareRawRecordsForJob.mockResolvedValue({ parsedCount: 0 });
    manualExcelImportService.retryManualImportJob.mockResolvedValue({ replayedRawRecords: 0 });
    externalOrderImportQueue.enqueueImportJob.mockResolvedValue({ queued: true });
    postImportMappingQueue.enqueuePostImportMappingJob.mockResolvedValue({ queued: true });
    orderPublic.findItemById.mockResolvedValue(null);
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValue([]);
    productionPublic.listTaskSummariesByOrderItemIds.mockResolvedValue([]);
  });

  test.each(['importFromManualExcel', 'importFromEtsySoldOrderItems', 'retryImportJob'])(
    '%s leaves jobs unchanged when the import queue is disabled',
    async (operation) => {
      const disabled = Object.assign(new Error('Order import queue is disabled'), { statusCode: 503 });
      externalOrderImportQueue.assertQueueEnabled.mockImplementationOnce(() => { throw disabled; });
      const input = operation === 'retryImportJob' ? '660000000000000000000601' : { shopId };
      await expect(service[operation](input, { permissions: ['ORDERS:WRITE'] })).rejects.toBe(disabled);
      expect(manualExcelImportService.prepareQueuedManualExcelOrderReport).not.toHaveBeenCalled();
      expect(manualExcelImportService.prepareQueuedEtsySoldOrderItems).not.toHaveBeenCalled();
      expect(jobRepository.updateStatus).not.toHaveBeenCalled();
      expect(externalOrderImportQueue.enqueueImportJob).not.toHaveBeenCalled();
    },
  );

  describe('archived skipped rows', () => {
    const id = '660000000000000000000601';
    const { BSON } = require('mongoose').mongo;
    const media = require('../../../../src/modules/media/public');
    const archived = { importJobId: new BSON.ObjectId(id), rowNumber: 2, normalizeStatus: 'NORMALIZED', importStatus: 'SKIPPED', postImportStatus: 'SKIPPED' };
    const buffer = require('node:zlib').gzipSync(BSON.serialize(archived));
    const sha = require('node:crypto').createHash('sha256').update(buffer).digest('hex');
    const auth = { system: true };
    beforeEach(() => {
      jobRepository.findById.mockResolvedValue({ _id: id, shopId, status: 'COMPLETED', skippedArchiveSha256: sha,
        skippedCount: 1, totalRecords: 1, parsedCount: 1, importedCount: 0, failedCount: 0 });
      media.readSkippedImportArchive.mockResolvedValue(buffer);
    });

    test('keeps all-skipped job totals and prevents reimport from both entry points', async () => {
      const job = await service.getImportJob(id, auth);
      expect(job.summary.rawRecords).toMatchObject({ total: 1, skipped: 1 });
      expect(job.summary.postImport.skipped).toBe(1);
      expect(media.readSkippedImportArchive).not.toHaveBeenCalled();
      for (const ctx of [auth, { permissions: ['ORDERS:WRITE'] }]) {
        await expect(service.retryImportJob(id, ctx)).resolves.toMatchObject({ status: 'COMPLETED', replayedRawRecords: 0 });
      }
      expect(jobRepository.updateStatus).not.toHaveBeenCalled();
      expect(externalOrderImportQueue.enqueueImportJob).not.toHaveBeenCalled();
    });

    test('orders merged rows before pagination and filters the archive', async () => {
      rawRecordRepository.listAllByJob.mockResolvedValue([{ rowNumber: 1, importStatus: 'IMPORTED' }]);
      const page = await service.listImportJobRawRecords(id, { page: 2, limit: 1 }, auth);
      expect(page).toMatchObject({ total: 2, items: [{ rowNumber: 2 }] });
      const filtered = await service.listImportJobRawRecords(id, { importStatus: 'SKIPPED' }, auth);
      expect(filtered).toMatchObject({ total: 1, items: [{ rowNumber: 2 }] });
    });

    test('serves archived rows if publication completes during a history request', async () => {
      const completed = { _id: id, shopId, status: 'COMPLETED', source: 'AMAZON_EXTENSION_REPORT', skippedCount: 1 };
      jobRepository.findById.mockResolvedValueOnce(completed).mockResolvedValueOnce({ ...completed, skippedArchiveSha256: sha });
      rawRecordRepository.listByJob.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
      await expect(service.listImportJobRawRecords(id, {}, auth)).resolves.toMatchObject({ total: 1, items: [{ rowNumber: 2 }] });
    });

    test('requeues failed imported rows in a mixed archived job without replaying skipped rows', async () => {
      jobRepository.findById.mockResolvedValue({
        _id: id, shopId, status: 'COMPLETED', skippedArchiveSha256: sha, importedCount: 1, skippedCount: 1,
      });
      rawRecordRepository.listAllByJob.mockResolvedValue([{
        _id: 'imported-row', importStatus: 'IMPORTED', postImportStatus: 'FAILED', orderItemId: 'order-item', postImportStep: 'MAPPING',
      }]);
      await expect(service.retryImportJob(id, { permissions: ['ORDERS:WRITE'] })).resolves.toMatchObject({
        status: 'COMPLETED', replayedRawRecords: 0, requeuedPostImportJobs: 1,
      });
      expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledWith(
        expect.objectContaining({ importJobId: id, rawRecordId: 'imported-row' }), { deferred: true, force: true },
      );
      expect(jobRepository.updateStatus).not.toHaveBeenCalled();
      expect(jobRepository.updateCounters).not.toHaveBeenCalled();
      expect(manualExcelImportService.prepareRawRecordsForJob).not.toHaveBeenCalled();
    });

    test('rejects corrupted archive and checks shop before reading storage', async () => {
      authPublic.canAccessScope.mockReturnValue(false);
      await expect(service.listImportJobRawRecords(id, {}, {})).rejects.toThrow('Forbidden');
      expect(media.readSkippedImportArchive).not.toHaveBeenCalled();
      media.readSkippedImportArchive.mockResolvedValue(Buffer.from('corrupt'));
      await expect(service.listImportJobRawRecords(id, {}, auth)).rejects.toThrow(/checksum/);
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test.each([['EXTENSION', 'EXTENSION'], ['ACCESS', 'UPLOAD']])('derives Etsy origin from authenticated token type %s', async (tokenType, origin) => {
    manualExcelImportService.prepareQueuedEtsySoldOrderItems.mockResolvedValue({ status: 'COMPLETED' });
    await service.importFromEtsySoldOrderItems({ shopId, importOrigin: 'SPOOFED' }, { system: true, tokenType });
    expect(manualExcelImportService.prepareQueuedEtsySoldOrderItems).toHaveBeenCalledWith(expect.objectContaining({ importOrigin: origin }));
  });

  test('duplicate delivery does not reopen a terminal Etsy import job', async () => {
    jobRepository.findById.mockResolvedValue({ _id: 'job', shopId, salesChannelCode: 'ETSY', status: 'COMPLETED' });
    const result = await service.processImportJob('job', { system: true });
    expect(result.status).toBe('COMPLETED');
    expect(jobRepository.updateStatus).not.toHaveBeenCalled();
  });

  test('lists issues with external order filters', async () => {
    await service.listIssues({
      externalOrderId: '114-1',
      externalItemId: 'ITEM-1',
      issueType: 'CUSTOMIZATION_MISMATCH',
      status: 'OPEN',
    }, { permissions: ['ORDERS:READ'] });

    expect(issueRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      externalOrderId: '114-1',
      externalItemId: 'ITEM-1',
      issueType: 'CUSTOMIZATION_MISMATCH',
      status: 'OPEN',
    }));
  });

  test('lists jobs without shop constraints for a global reader', async () => {
    const params = {
      status: 'FAILED',
      dateFrom: '2026-07-01T00:00:00.000Z',
      dateTo: '2026-07-31T23:59:59.999Z',
      page: 1,
      limit: 20,
    };

    await service.listImportJobs(params, { permissions: ['ORDERS:READ'] });

    expect(jobRepository.list).toHaveBeenCalledWith(params);
  });

  test('enriches a global issue page with shop ids in one bulk job lookup', async () => {
    issueRepository.list.mockResolvedValue({
      items: [
        { _id: '660000000000000000000901', importJobId: '660000000000000000000601' },
        { _id: '660000000000000000000902', importJobId: '660000000000000000000602' },
      ],
      total: 2,
      page: 1,
      limit: 20,
    });
    jobRepository.findShopIdsByIds.mockResolvedValue([
      { _id: '660000000000000000000601', shopId },
      { _id: '660000000000000000000602', shopId: otherShopId },
    ]);

    const result = await service.listIssues(
      { status: 'OPEN', page: 1, limit: 20 },
      { permissions: ['ORDERS:READ'] },
    );

    expect(jobRepository.findShopIdsByIds).toHaveBeenCalledWith([
      '660000000000000000000601',
      '660000000000000000000602',
    ]);
    expect(result.items).toEqual([
      expect.objectContaining({ shopId }),
      expect.objectContaining({ shopId: otherShopId }),
    ]);
  });

  test('limits job listing to shops readable through scoped write access', async () => {
    await service.listImportJobs(
      { source: 'MANUAL_EXCEL', page: 2, limit: 10 },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] },
    );

    expect(jobRepository.list).toHaveBeenCalledWith({
      source: 'MANUAL_EXCEL',
      page: 2,
      limit: 10,
      shopIds: [shopId],
    });
  });

  test('returns an empty job page without querying for an unauthorized shop', async () => {
    const result = await service.listImportJobs(
      { shopId: otherShopId, page: 2, limit: 10 },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
    );

    expect(result).toEqual({ items: [], total: 0, page: 2, limit: 10 });
    expect(jobRepository.list).not.toHaveBeenCalled();
  });

  test('returns an empty job page when the caller has no readable shops', async () => {
    const result = await service.listImportJobs({ page: 1, limit: 20 }, { scopes: [] });

    expect(result).toEqual({ items: [], total: 0, page: 1, limit: 20 });
    expect(jobRepository.list).not.toHaveBeenCalled();
  });

  test('resolves an open issue after authorizing its owning job', async () => {
    const issue = {
      _id: '660000000000000000000901',
      importJobId: '660000000000000000000601',
      status: 'OPEN',
    };
    const resolved = {
      ...issue,
      status: 'RESOLVED',
      resolutionNote: 'Corrected source row',
      resolvedBy: '660000000000000000000801',
      resolvedAt: new Date('2026-07-31T08:00:00.000Z'),
    };
    issueRepository.findById.mockResolvedValue(issue);
    issueRepository.transitionOpen.mockResolvedValue(resolved);
    const auth = { accountId: '660000000000000000000801', permissions: ['ORDERS:WRITE'] };

    const result = await service.updateIssueStatus(issue._id, {
      status: 'RESOLVED',
      note: 'Corrected source row',
    }, auth);

    expect(jobRepository.findById).toHaveBeenCalledWith(issue.importJobId);
    expect(issueRepository.transitionOpen).toHaveBeenCalledWith(issue._id, expect.objectContaining({
      status: 'RESOLVED',
      resolutionNote: 'Corrected source row',
      resolvedBy: auth.accountId,
      resolvedAt: expect.any(Date),
    }));
    expect(result).toBe(resolved);
  });

  test('rejects a terminal issue transition with a conflict', async () => {
    issueRepository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      importJobId: '660000000000000000000601',
      status: 'RESOLVED',
    });

    await expect(service.updateIssueStatus(
      '660000000000000000000901',
      { status: 'IGNORED', note: 'Duplicate report' },
      { accountId: '660000000000000000000801', permissions: ['ORDERS:WRITE'] },
    )).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });

    expect(issueRepository.transitionOpen).not.toHaveBeenCalled();
  });

  test('does not mutate an issue outside the caller shop scope', async () => {
    issueRepository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      importJobId: '660000000000000000000601',
      status: 'OPEN',
    });
    authPublic.canAccessScope.mockReturnValue(false);

    await expect(service.updateIssueStatus(
      '660000000000000000000901',
      { status: 'IGNORED', note: 'Not actionable' },
      { accountId: '660000000000000000000801', scopes: [] },
    )).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });

    expect(issueRepository.transitionOpen).not.toHaveBeenCalled();
  });

  test('returns not found for a missing issue', async () => {
    issueRepository.findById.mockResolvedValue(null);

    await expect(service.updateIssueStatus(
      '660000000000000000000901',
      { status: 'RESOLVED', note: 'Corrected' },
      { accountId: '660000000000000000000801', permissions: ['ORDERS:WRITE'] },
    )).rejects.toMatchObject({ statusCode: 404, code: 'RESOURCE_NOT_FOUND' });
  });

  test('returns a conflict when another writer closes the issue first', async () => {
    issueRepository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      importJobId: '660000000000000000000601',
      status: 'OPEN',
    });
    issueRepository.transitionOpen.mockResolvedValue(null);

    await expect(service.updateIssueStatus(
      '660000000000000000000901',
      { status: 'RESOLVED', note: 'Corrected' },
      { accountId: '660000000000000000000801', permissions: ['ORDERS:WRITE'] },
    )).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
  });

  test('limits issue listing to jobs from readable shops', async () => {
    jobRepository.findIds.mockResolvedValue([
      '660000000000000000000601',
      '660000000000000000000602',
    ]);
    const auth = {
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['ORDERS:READ'],
      }],
    };

    await service.listIssues({ status: 'OPEN', page: 1, limit: 20 }, auth);

    expect(jobRepository.findIds).toHaveBeenCalledWith({ shopIds: [shopId] });
    expect(issueRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      importJobIds: [
        '660000000000000000000601',
        '660000000000000000000602',
      ],
      status: 'OPEN',
    }));
  });

  test('returns an empty page when scoped caller has no readable jobs', async () => {
    jobRepository.findIds.mockResolvedValue([]);

    const result = await service.listIssues(
      { page: 2, limit: 10 },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
    );

    expect(result).toEqual({ items: [], total: 0, page: 2, limit: 10 });
    expect(issueRepository.list).not.toHaveBeenCalled();
  });

  test('keeps the unscoped issue list for global readers', async () => {
    await service.listIssues(
      { status: 'OPEN' },
      { permissions: ['ORDERS:READ'] },
    );

    expect(jobRepository.findIds).not.toHaveBeenCalled();
    expect(issueRepository.list).toHaveBeenCalledWith({ status: 'OPEN' });
  });

  test('limits a global reader issue list to an explicitly selected shop', async () => {
    jobRepository.findIds.mockResolvedValue(['660000000000000000000601']);

    await service.listIssues(
      { shopId, status: 'OPEN', page: 1, limit: 20 },
      { permissions: ['ORDERS:READ'] },
    );

    expect(jobRepository.findIds).toHaveBeenCalledWith({ shopId });
    expect(issueRepository.list).toHaveBeenCalledWith({
      status: 'OPEN',
      page: 1,
      limit: 20,
      importJobIds: ['660000000000000000000601'],
    });
  });

  test('returns an empty issue page for a shop outside the caller read scope', async () => {
    const result = await service.listIssues(
      { shopId: otherShopId, page: 2, limit: 10 },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
    );

    expect(result).toEqual({ items: [], total: 0, page: 2, limit: 10 });
    expect(jobRepository.findIds).not.toHaveBeenCalled();
    expect(issueRepository.list).not.toHaveBeenCalled();
  });

  test('keeps the unscoped issue list for a SUPER_ADMIN', async () => {
    authPublic.isSuperAdmin.mockImplementation((authContext) => (
      (authContext.roles || []).includes('SUPER_ADMIN')
    ));

    await service.listIssues(
      { status: 'OPEN' },
      { roles: ['SUPER_ADMIN'], permissions: [], scopes: [] },
    );

    expect(jobRepository.findIds).not.toHaveBeenCalled();
    expect(issueRepository.list).toHaveBeenCalledWith({ status: 'OPEN' });
  });

  test('treats scoped ORDERS:WRITE as readable for issue lists', async () => {
    jobRepository.findIds.mockResolvedValue(['660000000000000000000601']);

    await service.listIssues(
      { status: 'OPEN' },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] },
    );

    expect(jobRepository.findIds).toHaveBeenCalledWith({ shopIds: [shopId] });
    expect(issueRepository.list).toHaveBeenCalledWith({
      status: 'OPEN',
      importJobIds: ['660000000000000000000601'],
    });
  });

  test('returns an empty page for an explicit foreign import job', async () => {
    jobRepository.findIds.mockResolvedValue(['660000000000000000000601']);

    const result = await service.listIssues(
      { importJobId: '660000000000000000000602', page: 2, limit: 10 },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
    );

    expect(result).toEqual({ items: [], total: 0, page: 2, limit: 10 });
    expect(issueRepository.list).not.toHaveBeenCalled();
  });

  test('rejects creating an import for a shop outside the caller write scope', async () => {
    authPublic.canAccessScope.mockReturnValue(false);

    await expect(service.importFromManualExcel(
      { shopId: otherShopId, buffer: Buffer.from('x') },
      { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] },
    )).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUTHORIZATION_ERROR',
    });

    expect(manualExcelImportService.importManualExcelOrderReport).not.toHaveBeenCalled();
  });

  test('rejects reading and retrying another shops import job', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    const auth = { scopes: [{ scopeType: 'shop', scopeId: otherShopId, permissions: ['ORDERS:READ'] }] };

    await expect(service.getImportJob('660000000000000000000601', auth))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
    await expect(service.retryImportJob('660000000000000000000601', auth))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });

    expect(rawRecordRepository.listAllByJob).not.toHaveBeenCalled();
    expect(manualExcelImportService.retryManualImportJob).not.toHaveBeenCalled();
  });

  test('getImportJob includes raw, post-import, order, plan, and production summary', async () => {
    rawRecordRepository.listAllByJob.mockResolvedValue([
      {
        _id: '660000000000000000000501',
        importStatus: 'IMPORTED',
        normalizeStatus: 'NORMALIZED',
        postImportStatus: 'COMPLETED',
        orderItemId: '660000000000000000000401',
      },
      {
        _id: '660000000000000000000502',
        importStatus: 'IMPORTED',
        normalizeStatus: 'NORMALIZED',
        postImportStatus: 'FAILED',
        orderItemId: '660000000000000000000402',
      },
    ]);
    orderPublic.findItemById
      .mockResolvedValueOnce({ _id: '660000000000000000000401', listingId: 'listing-1', status: 'FULFILLMENT_READY' })
      .mockResolvedValueOnce({ _id: '660000000000000000000402', listingId: null, status: 'NEED_PRODUCTION' });
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValue([
      { orderItemId: '660000000000000000000401', status: 'READY' },
      { orderItemId: '660000000000000000000402', status: 'BLOCKED' },
    ]);
    productionPublic.listTaskSummariesByOrderItemIds.mockResolvedValue([
      { orderItemId: '660000000000000000000402', productionStatus: 'BLOCKED', scaleStatus: 'NEED_SCALE' },
    ]);

    const job = await service.getImportJob('660000000000000000000601', { system: true, source: 'TEST' });

    expect(job.summary).toMatchObject({
      rawRecords: { total: 2, normalized: 2, imported: 2 },
      postImport: { completed: 1, failed: 1 },
      orderItems: { total: 2, linkedListing: 1, fulfillmentReady: 1, needProduction: 1 },
      plans: { ready: 1, blocked: 1 },
      productionTasks: { total: 1, blocked: 1, needScale: 1 },
    });
  });

  test('retryImportJob replays non-imported rows and requeues failed or stale queued post-import rows', async () => {
    const beforeRetry = [
      {
        _id: '660000000000000000000501',
        importJobId: '660000000000000000000601',
        importStatus: 'IMPORTED',
        postImportStatus: 'FAILED',
        orderId: '660000000000000000000301',
        orderItemId: '660000000000000000000401',
        externalOrderId: '113-1',
        externalItemId: 'ITEM-1',
      },
      {
        _id: '660000000000000000000502',
        importStatus: 'IMPORTED',
        postImportStatus: 'COMPLETED',
        orderId: '660000000000000000000302',
        orderItemId: '660000000000000000000402',
      },
      {
        _id: '660000000000000000000504',
        importJobId: '660000000000000000000601',
        importStatus: 'IMPORTED',
        postImportStatus: 'QUEUED',
        postImportQueuedAt: new Date(Date.now() - 11 * 60 * 1000),
        orderId: '660000000000000000000303',
        orderItemId: '660000000000000000000403',
        externalOrderId: '113-2',
        externalItemId: 'ITEM-2',
      },
      {
        _id: '660000000000000000000503',
        importStatus: 'FAILED',
        postImportStatus: 'PENDING',
      },
      {
        _id: '660000000000000000000505',
        importStatus: 'IMPORTED',
        postImportStatus: 'PENDING',
        orderId: '660000000000000000000304',
        orderItemId: '660000000000000000000404',
      },
    ];
    const afterRetry = beforeRetry.map((record) => (
      record._id === '660000000000000000000503'
        ? { ...record, normalizeStatus: 'NORMALIZED', importStatus: 'IMPORTED' }
        : { normalizeStatus: 'NORMALIZED', ...record }
    ));
    rawRecordRepository.listAllByJob.mockResolvedValue(afterRetry);
    manualExcelImportService.retryManualImportJob.mockResolvedValue({ replayedRawRecords: 1 });

    const result = await service.retryImportJob('660000000000000000000601', { system: true, source: 'TEST' });

    expect(manualExcelImportService.retryManualImportJob).toHaveBeenCalledWith(expect.objectContaining({
      _id: '660000000000000000000601',
    }));
    expect(jobRepository.updateStatus.mock.calls[0]).toEqual([
      '660000000000000000000601',
      'IMPORTING',
      expect.objectContaining({
        startedAt: expect.any(Date),
        finishedAt: null,
        errorCode: null,
        errorMessage: null,
      }),
    ]);
    expect(jobRepository.updateCounters).toHaveBeenCalledWith(
      '660000000000000000000601',
      {
        totalRecords: 5,
        parsedCount: 5,
        importedCount: 5,
        skippedCount: 0,
        failedCount: 0,
      },
    );
    expect(jobRepository.updateStatus).toHaveBeenLastCalledWith(
      '660000000000000000000601',
      'COMPLETED',
      { finishedAt: expect.any(Date) },
    );
    expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledWith(expect.objectContaining({
      importJobId: '660000000000000000000601',
      rawRecordId: '660000000000000000000501',
      orderItemId: '660000000000000000000401',
      source: 'EXTERNAL_ORDER_IMPORT',
    }));
    expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledWith(expect.objectContaining({
      rawRecordId: '660000000000000000000504',
      orderItemId: '660000000000000000000403',
    }));
    expect(postImportMappingQueue.enqueuePostImportMappingJob).not.toHaveBeenCalledWith(expect.objectContaining({
      rawRecordId: '660000000000000000000505',
    }));
    expect(result).toMatchObject({
      jobId: '660000000000000000000601',
      replayedRawRecords: 1,
      requeuedPostImportJobs: 2,
      skippedCompletedRecords: 1,
      status: 'COMPLETED',
    });
  });

  test('retryImportJob finalizes failed with fresh counters when replay throws', async () => {
    rawRecordRepository.listAllByJob.mockResolvedValue([
      {
        _id: '660000000000000000000503',
        normalizeStatus: 'NORMALIZED',
        importStatus: 'FAILED',
        postImportStatus: 'PENDING',
      },
    ]);
    manualExcelImportService.retryManualImportJob.mockRejectedValue(
      Object.assign(new Error('Replay failed'), { code: 'REPLAY_FAILED' }),
    );

    await expect(service.retryImportJob(
      '660000000000000000000601',
      { system: true, source: 'TEST' },
    )).rejects.toThrow('Replay failed');

    expect(jobRepository.updateCounters).toHaveBeenCalledWith(
      '660000000000000000000601',
      {
        totalRecords: 1,
        parsedCount: 1,
        importedCount: 0,
        skippedCount: 0,
        failedCount: 1,
      },
    );
    expect(jobRepository.updateStatus).toHaveBeenLastCalledWith(
      '660000000000000000000601',
      'FAILED',
      expect.objectContaining({
        errorCode: 'REPLAY_FAILED',
        errorMessage: 'Replay failed',
        finishedAt: expect.any(Date),
      }),
    );
  });

  test('retryImportJob remains failed when a failed source has no persisted rows to replay', async () => {
    jobRepository.findById.mockResolvedValue({
      _id: '660000000000000000000601',
      shopId,
      status: 'FAILED',
      errorCode: 'UNSUPPORTED_FILE_TYPE',
      errorMessage: 'Unsupported file type',
    });
    rawRecordRepository.listAllByJob.mockResolvedValue([]);

    const result = await service.retryImportJob(
      '660000000000000000000601',
      { system: true, source: 'TEST' },
    );

    expect(jobRepository.updateStatus.mock.calls[0][2]).toMatchObject({
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    });
    expect(jobRepository.updateStatus).toHaveBeenLastCalledWith(
      '660000000000000000000601',
      'FAILED',
      expect.objectContaining({
        errorCode: 'NO_RETRYABLE_RECORDS',
        finishedAt: expect.any(Date),
      }),
    );
    expect(result.status).toBe('FAILED');
  });

  test('queues a prepared upload instead of importing it in the request', async () => {
    manualExcelImportService.prepareQueuedManualExcelOrderReport.mockResolvedValue({
      jobId: '660000000000000000000601',
      status: 'PENDING',
    });

    const result = await service.importFromManualExcel(
      { shopId, buffer: Buffer.from('report') },
      { permissions: ['ORDERS:WRITE'] },
    );

    expect(manualExcelImportService.prepareQueuedManualExcelOrderReport).toHaveBeenCalledWith({
      shopId,
      buffer: expect.any(Buffer),
      source: undefined,
    });
    expect(externalOrderImportQueue.enqueueImportJob).toHaveBeenCalledWith({ jobId: result.jobId });
    expect(manualExcelImportService.importManualExcelOrderReport).not.toHaveBeenCalled();
  });

  test('marks extension uploads as Amazon extension report source', async () => {
    manualExcelImportService.prepareQueuedManualExcelOrderReport.mockResolvedValue({
      jobId: '660000000000000000000601',
      status: 'PENDING',
    });

    await service.importFromManualExcel(
      { shopId, buffer: Buffer.from('report') },
      { tokenType: 'EXTENSION', scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] },
    );

    expect(manualExcelImportService.prepareQueuedManualExcelOrderReport).toHaveBeenCalledWith({
      shopId,
      buffer: expect.any(Buffer),
      source: 'AMAZON_EXTENSION_REPORT',
    });
  });

  test('returns import progress from aggregate counters', async () => {
    rawRecordRepository.countStatusesByJob.mockResolvedValue({
      total: 10,
      normalized: 10,
      imported: 8,
      importFailed: 1,
      importSkipped: 1,
      postImportCompleted: 6,
      postImportQueued: 2,
      postImportFailed: 0,
      postImportSkipped: 1,
    });
    issueRepository.countByJobStatus.mockResolvedValue({ total: 2, OPEN: 1, RESOLVED: 1 });

    const result = await service.getImportJobProgress('660000000000000000000601', { permissions: ['ORDERS:READ'] });

    expect(rawRecordRepository.countStatusesByJob).toHaveBeenCalledWith('660000000000000000000601');
    expect(result.phases.parse.percentage).toBe(100);
    expect(result.phases.import.completed).toBe(10);
    expect(result.phases.postImport.total).toBe(8);
    expect(result.phases.postImport.completed).toBe(6);
    expect(result.phases.postImport.percentage).toBe(75);
    expect(result.issues).toMatchObject({ total: 2, open: 1, resolved: 1 });
    expect(result.percentage).toBe(93);
    expect(result.isTerminal).toBe(false);
  });

  test.each([
    { total: 0, normalized: 0, imported: 0, importSkipped: 0, postImportCompleted: 0, postImportSkipped: 0 },
    { total: 2, normalized: 2, imported: 1, importSkipped: 1, postImportCompleted: 1, postImportSkipped: 1 },
  ])('preserves completed progress after skipped rows are archived ($total retained)', async (rawCounts) => {
    const importedCount = rawCounts.imported;
    jobRepository.findById.mockResolvedValue({
      _id: '660000000000000000000601',
      shopId,
      status: 'COMPLETED',
      totalRecords: 650,
      parsedCount: 650,
      importedCount,
      skippedCount: 650 - importedCount,
      failedCount: 0,
    });
    rawRecordRepository.countStatusesByJob.mockResolvedValue(rawCounts);
    issueRepository.countByJobStatus.mockResolvedValue({});

    const progress = await service.getImportJobProgress('660000000000000000000601', { permissions: ['ORDERS:READ'] });

    expect(progress.phases.parse).toMatchObject({ total: 650, completed: 650, percentage: 100 });
    expect(progress.phases.import).toMatchObject({ total: 650, completed: 650, imported: importedCount, skipped: 650 - importedCount, percentage: 100 });
    expect(progress.phases.postImport).toMatchObject({ total: importedCount, completed: importedCount, skipped: 650 - importedCount });
    expect(progress).toMatchObject({ percentage: 100, isTerminal: true });
  });

  test('manually retries selected post-import raw records with forced queue ids', async () => {
    rawRecordRepository.findByIds.mockResolvedValue([{
      _id: '660000000000000000000501',
      importJobId: '660000000000000000000601',
      importStatus: 'IMPORTED',
      orderId: '660000000000000000000301',
      orderItemId: '660000000000000000000401',
      externalOrderId: '113-1',
      externalItemId: 'ITEM-1',
    }]);

    const result = await service.retryPostImportRawRecords(
      '660000000000000000000601',
      ['660000000000000000000501'],
      { permissions: ['ORDERS:WRITE'] },
    );

    expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        rawRecordId: '660000000000000000000501',
        orderItemId: '660000000000000000000401',
        source: 'EXTERNAL_ORDER_IMPORT_MANUAL_RETRY',
      }),
      { force: true },
    );
    expect(result).toMatchObject({ requestedCount: 1, eligibleCount: 1, queuedCount: 1 });
  });

  test('does not requeue a processing record while its lease is active', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-31T06:00:00.000Z'));
    rawRecordRepository.listAllByJob.mockResolvedValue([{
      _id: '660000000000000000000505',
      importStatus: 'IMPORTED',
      postImportStatus: 'PROCESSING',
      postImportStartedAt: new Date('2026-07-31T05:40:00.000Z'),
      postImportLeaseExpiresAt: new Date('2026-07-31T06:05:00.000Z'),
      orderItemId: '660000000000000000000405',
    }]);

    const result = await service.retryImportJob(
      '660000000000000000000601',
      { system: true, source: 'TEST' },
    );

    expect(postImportMappingQueue.enqueuePostImportMappingJob).not.toHaveBeenCalled();
    expect(result.requeuedPostImportJobs).toBe(0);
  });
});
