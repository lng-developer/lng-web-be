jest.mock('../../../src/modules/catalog/public', () => ({
  findListingIdsBySellerCode: jest.fn(),
  getListingsByIds: jest.fn().mockResolvedValue([]),
  getInternalTemplateById: jest.fn(),
  getListingById: jest.fn(),
  getListingVariantById: jest.fn(),
  listListings: jest.fn(),
  setListingPsdTemplateAsset: jest.fn(),
  setListingVariantPsdTemplateAsset: jest.fn(),
}));

jest.mock('../../../src/modules/media/public', () => ({
  assertMediaAssetExists: jest.fn(),
  assertMediaAssetReady: jest.fn(),
  findAssetIdsByOriginalFilename: jest.fn(),
  getAsset: jest.fn(),
  getAssetsByIds: jest.fn(),
}));

jest.mock('../../../src/modules/production/public', () => ({
  summarizeScaleFilesByListings: jest.fn(),
  createOrRecheckTaskForOrderItem: jest.fn(),
  listPsdBlockedTasksByExternalOrderId: jest.fn(),
  listPsdBlockedTasksByListing: jest.fn(),
  listPsdBlockedTasksByListings: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../../src/modules/mapping/public', () => ({
  recheckBlockedFulfillmentPlansForListingVariant: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAction: require('../../../src/modules/auth/services/actionAccess.service').canAction,
  personalSellerAccountId: require('../../../src/modules/auth/services/sellerAccess.service').personalSellerAccountId,
  canAccessScope: jest.fn(),
  listAccountIdsByScopes: jest.fn(),
  listTeamScopedAccountIds: jest.fn(),
  hasTeamQueueScope: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({
  getEmployeeProfileByAccountId: jest.fn(),
  listAssignableProfiles: jest.fn(),
  listEmployeeProfilesByAccountIds: jest.fn(),
}));

jest.mock('../../../src/modules/organization/public', () => ({
  listDesignTeams: jest.fn(),
  listTeamMembers: jest.fn(),
}));

jest.mock('../../../src/modules/shop/public', () => ({
  findByIds: jest.fn(),
  findById: jest.fn(),
}));

jest.mock('../../../src/modules/design/repositories/designTask.repository', () => ({
  findApprovedPsdTaskByAsset: jest.fn(),
  listAsinGroups: jest.fn(),
  listListingGroups: jest.fn(),
  create: jest.fn(),
  deleteById: jest.fn(),
  findActiveByListingAndType: jest.fn(),
  findActiveByListingVariantAndType: jest.fn(),
  findActiveListingIdsByType: jest.fn(),
  findCancelableAutoRequestedPsdTasksByListing: jest.fn(),
  findById: jest.fn(),
  getWorkload: jest.fn(),
  countActiveByDesigner: jest.fn(),
  list: jest.fn(),
  listTaskFileLinks: jest.fn(),
  updateById: jest.fn(),
}));


jest.mock('../../../src/modules/design/repositories/designSubmissionScore.repository', () => ({
  findBySubmissionIds: jest.fn(),
  listPsdScoreRows: jest.fn(),
}));

jest.mock('../../../src/modules/workScore/public', () => ({
  recordDesignSubmissionScore: jest.fn(),
}));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../../src/modules/notification/public', () => ({ notify: jest.fn() }));

const authPublic = require('../../../src/modules/auth/public');
const hrPublic = require('../../../src/modules/hr/public');
const organizationPublic = require('../../../src/modules/organization/public');
const catalogPublic = require('../../../src/modules/catalog/public');
const mediaPublic = require('../../../src/modules/media/public');
const productionPublic = require('../../../src/modules/production/public');
const mappingPublic = require('../../../src/modules/mapping/public');
const shopPublic = require('../../../src/modules/shop/public');
const repository = require('../../../src/modules/design/repositories/designTask.repository');
const scoreRepository = require('../../../src/modules/design/repositories/designSubmissionScore.repository');
const workScorePublic = require('../../../src/modules/workScore/public');
const auditPublic = require('../../../src/modules/audit/public');
const notificationPublic = require('../../../src/modules/notification/public');
const service = require('../../../src/modules/design/services/designTask.service');

const { text } = require('node:stream/consumers');
const { fromBufferPromise } = require('yauzl');

describe('designTask.service', () => {
  test('a seller requesting an approved PSD still needs the media and design grant on its shop', async () => {
    const auth = { actionRbac: true, actionPolicy: 'MEDIA:DOWNLOAD+DESIGN:READ',
      accountId: 'seller', roles: ['SALES'], scopes: [
        { scopeType: 'shop', scopeId: 'a', permissions: ['MEDIA:DOWNLOAD', 'DESIGN:READ'] },
      ] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue(null);
    authPublic.listTeamScopedAccountIds.mockResolvedValue([]);
    const task = { taskType: 'PSD_TEMPLATE', shopId: 'a', requestedByAccountId: 'seller' };
    repository.findApprovedPsdTaskByAsset.mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, shopId: 'b' })
      .mockResolvedValueOnce({ ...task, requestedByAccountId: 'other' });
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(true);
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(false);
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(false);
  });

  test('approved PSD downloads require both queue scope and permission to read the task', async () => {
    const auth = { accountId: 'designer-a', permissions: ['DESIGN:WORK'] };
    const task = { taskType: 'PSD_TEMPLATE', assignedDesignerId: 'designer-a' };
    repository.findApprovedPsdTaskByAsset.mockResolvedValueOnce(task)
      .mockResolvedValueOnce({ ...task, assignedDesignerId: 'designer-b' });
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(true);
    expect(repository.findApprovedPsdTaskByAsset).toHaveBeenCalledWith('asset', {
      taskType: 'PSD_TEMPLATE', assignedDesignerId: 'designer-a',
    });
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(false);
    await expect(service.canReadApprovedPsdAsset('asset', { accountId: 'unrelated' })).resolves.toBe(false);
    expect(repository.findApprovedPsdTaskByAsset).toHaveBeenCalledTimes(2);
  });

  test('keeps shop filters for approved PSD reads and propagates storage failures', async () => {
    const auth = { accountId: 'reader', scopes: [
      { scopeType: 'shop', scopeId: 'shop-a', permissions: ['DESIGN:READ'] },
    ] };
    repository.findApprovedPsdTaskByAsset.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(service.canReadApprovedPsdAsset('asset', auth)).resolves.toBe(false);
    expect(repository.findApprovedPsdTaskByAsset).toHaveBeenCalledWith('asset', {
      taskType: 'PSD_TEMPLATE', shopIds: ['shop-a'],
    });
    await expect(service.canReadApprovedPsdAsset('asset', auth)).rejects.toThrow('DB unavailable');
  });

  test.each(['Csv', 'Xlsx'])('exports matching PSD rows across pages and totals each priority (%s)', async (format) => {
    const auth = { accountId: 'manager', permissions: ['DESIGN:READ'] };
    const task = (_id, asin, listingId, priority) => ({ _id, listingId, priority, shopId: 'shop-1',
      taskType: 'PSD_TEMPLATE', status: 'REQUESTED', listingSnapshot: { asin, sku: '=1+1', salesChannelCode: 'AMAZON' } });
    const tasks = [task('psd-1', 'B001', 'listing-1', 'URGENT'),
      task('psd-2', 'B001', 'listing-1', 'NORMAL'), task('psd-3', 'B002', 'listing-2', 'NORMAL')];
    repository.list.mockResolvedValue({ items: tasks, total: 3, page: 2, limit: 1 });
    repository.listAsinGroups.mockResolvedValue({ items: [
      { _id: 'B001', listings: [{ listingId: 'listing-1', shopId: 'shop-1' }] },
      { _id: 'B002', listings: [{ listingId: 'listing-2', shopId: 'shop-1' }] },
    ] });
    productionPublic.summarizeScaleFilesByListings.mockImplementation(async (groups) => groups.map(({ asin, listings }) => ({
      asin,
      totalFileCount: listings.length === 2 ? 7 : (['B001', 'URGENT'].includes(asin) ? 5 : 2),
      orderCount: 3,
      orderItemCount: listings.length === 2 ? 5 : (asin === 'B002' ? 1 : 4),
      pendingOrderItemCount: 1,
    })));

    const dateFrom = '2026-10-31T17:00:00.000Z';
    const dateTo = '2026-11-30T16:59:59.999Z';
    const report = await service['exportPsdTasks' + format]({ page: 2, limit: 1, search: 'SKU',
      status: 'REQUESTED', salesChannelCode: 'AMAZON', assignedDesignerId: 'designer',
      dateFrom, dateTo, requireAsin: true, sortBy: 'totalFileCount', sortOrder: 'asc' }, auth);

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({ taskType: 'PSD_TEMPLATE',
      search: 'SKU', status: 'REQUESTED', salesChannelCode: 'AMAZON', requireAsin: true,
      assignedDesignerId: 'designer' }), { paginate: false });
    if (format === 'Csv') {
      const lines = report.content.split('\r\n');
      expect(lines[1]).toContain('B002');
      expect(lines.filter((line) => line.includes('B001'))).toHaveLength(2);
      expect(lines).toEqual(expect.arrayContaining([
        'Priority,Total order items,Total orders,Items with no pending scale,Items pending scale,Total PSD tasks',
        'URGENT,4,3,3,1,1', 'NORMAL,5,3,4,1,2', 'ALL,5,3,4,1,3',
      ]));
    } else {
      expect(report.filename).toMatch(/^psd-tasks-\d{4}-\d{2}-\d{2}\.xlsx$/);
      expect(report.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const zip = await fromBufferPromise(report.content, { lazyEntries: true });
      const xml = new Map();
      for await (const entry of zip.eachEntry()) {
        if (/^xl\/(?:workbook|sharedStrings|worksheets\/sheet[12])\.xml$/.test(entry.fileName)) {
          xml.set(entry.fileName, await text(await zip.openReadStreamPromise(entry)));
        }
      }
      expect(xml.get('xl/workbook.xml')).toContain('name="PSD Tasks"');
      expect(xml.get('xl/workbook.xml')).toContain('name="Priority Summary"');
      const detail = xml.get('xl/worksheets/sheet1.xml');
      const summary = xml.get('xl/worksheets/sheet2.xml');
      expect(detail.match(/<row\b/g)).toHaveLength(4);
      expect(detail).toMatch(/<c\b[^>]*r="B2"[^>]*t="(?:inlineStr|s|str)"/);
      expect(detail).toMatch(/<c\b[^>]*r="D2"[^>]*><v>1<\/v>/);
      expect(detail + xml.get('xl/sharedStrings.xml')).toContain('=1+1');
      expect(detail).not.toMatch(/<f[ >]/);
      expect(summary).toMatch(/<c\b[^>]*r="B2"[^>]*><v>5<\/v>/);
      expect(summary).toMatch(/<c\b[^>]*r="C2"[^>]*><v>3<\/v>/);
      expect(summary).toMatch(/<c\b[^>]*r="F2"[^>]*><v>3<\/v>/);
      expect(summary).toMatch(/<c\b[^>]*r="B3"[^>]*><v>4<\/v>/);
      expect(summary + xml.get('xl/sharedStrings.xml')).toContain('Total PSD tasks');
    }
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenCalledWith([
      { asin: 'URGENT', listings: [{ listingId: 'listing-1', shopId: 'shop-1' }] },
    ], { sellerCode: undefined, dateFrom, dateTo, includeOrderCount: true });
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenCalledWith([
      { asin: 'B001', listings: [{ listingId: 'listing-1', shopId: 'shop-1' }] },
      { asin: 'B002', listings: [{ listingId: 'listing-2', shopId: 'shop-1' }] },
    ], { sellerCode: undefined, dateFrom, dateTo, includeOrderCount: true });
  });
  test('XLSX summarizes designers and platforms without counting shared listings twice in All', async () => {
    const auth = { permissions: ['DESIGN:READ'] };
    const dateFrom = '2026-10-31T17:00:00.000Z';
    const dateTo = '2026-11-30T16:59:59.999Z';
    const task = (_id, code, listingId, assignedDesignerId, salesChannelCode = 'AMAZON') => ({ _id, listingId, assignedDesignerId,
      shopId: 'shop-1', taskType: 'PSD_TEMPLATE', priority: 'NORMAL', status: 'REQUESTED',
      listingSnapshot: { salesChannelCode, [salesChannelCode === 'ETSY' ? 'etsyListingId' : 'asin']: code } });
    repository.list.mockResolvedValue({ items: [
      task('p1', 'B001', 'l1', 'bob'), task('p2', 'B001', 'l1', 'alice'),
      task('p3', 'B001', 'l1', 'alice'), task('p4', 'B001', 'l2', null, 'ETSY'),
    ] });
    repository.listAsinGroups.mockResolvedValue({ items: [
      { _id: 'B001', listings: [{ listingId: 'l1', shopId: 'shop-1' }] },
    ] });
    repository.listListingGroups.mockResolvedValue({ items: [
      { _id: 'B001', listings: [{ listingId: 'l2', shopId: 'shop-1' }] },
    ] });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([
      { accountId: 'bob', fullName: 'Bob' }, { accountId: 'alice', fullName: 'Alice' },
    ]);
    productionPublic.summarizeScaleFilesByListings.mockImplementation(async (groups, options) => {
      expect(options).toMatchObject({ dateFrom, dateTo, includeOrderCount: true });
      return groups.map(({ asin, listings }) => ({ asin,
        orderItemCount: listings.reduce((sum, { listingId }) => sum + (listingId === 'l1' ? 2 : 1), 0),
        pendingOrderItemCount: listings.filter(({ listingId }) => listingId === 'l1').length,
        totalFileCount: listings.reduce((sum, { listingId }) => sum + (listingId === 'l1' ? 4 : 2), 0),
        scaledFileCount: listings.reduce((sum, { listingId }) => sum + (listingId === 'l1' ? 3 : 1), 0),
      }));
    });

    const report = await service.exportPsdTasksXlsx({ dateFrom, dateTo }, auth);
    const zip = await fromBufferPromise(report.content, { lazyEntries: true });
    const xml = new Map();
    for await (const entry of zip.eachEntry()) {
      if (['xl/workbook.xml', 'xl/sharedStrings.xml', 'xl/worksheets/sheet3.xml', 'xl/worksheets/sheet4.xml'].includes(entry.fileName)) {
        xml.set(entry.fileName, await text(await zip.openReadStreamPromise(entry)));
      }
    }
    expect(xml.get('xl/workbook.xml')).toContain('name="Designer Summary"');
    const summary = xml.get('xl/worksheets/sheet3.xml');
    const rowNumbers = (sheet) => [...sheet.matchAll(/<row\b[^>]*>(.*?)<\/row>/g)].slice(1)
      .map(([, row]) => [...row.matchAll(/<c\b[^>]*r="[B-F]\d+"[^>]*><v>(\d+)<\/v>/g)].map(([, value]) => Number(value)));
    expect(rowNumbers(summary)).toEqual([[4, 2, 3, 2, 1], [2, 1, 2, 1, 1], [1, 1, 2, 1, 1], [1, 1, 1, 1, 0]]);
    expect(xml.get('xl/workbook.xml')).toContain('name="Platform Summary"');
    const platforms = xml.get('xl/worksheets/sheet4.xml');
    expect(rowNumbers(platforms)).toEqual([[4, 2, 3, 2, 1], [3, 1, 2, 1, 1], [1, 1, 1, 1, 0]]);
    for (const channel of ['AMAZON', 'ETSY']) {
      expect(platforms + (xml.get('xl/sharedStrings.xml') || '')).toContain('>' + channel + '<');
    }
    for (const designer of ['All', 'Alice', 'Bob', 'Unassigned']) {
      expect(summary + (xml.get('xl/sharedStrings.xml') || '')).toContain('>' + designer + '<');
    }
  });

  test('Etsy totals stay separate from identical Amazon ids and sort globally within seller scope', async () => {
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', permissions: ['DESIGN:READ'] }] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    catalogPublic.findListingIdsBySellerCode.mockResolvedValue(['own-listing']);
    const tasks = [
      { _id: 'amazon', taskType: 'PSD_TEMPLATE', listingSnapshot: { asin: '123', salesChannelCode: 'AMAZON' } },
      { _id: 'etsy', taskType: 'PSD_TEMPLATE', listingSnapshot: { etsyListingId: '123', salesChannelCode: 'ETSY' } },
    ];
    repository.list.mockResolvedValue({ items: tasks, page: 1, limit: 1, total: 2 });
    repository.listAsinGroups.mockResolvedValue({ items: [{ _id: '123', listings: [{ listingId: 'amazon', shopId: 'shop' }] }] });
    repository.listListingGroups.mockResolvedValue({ items: [{ _id: '123', listings: [{ listingId: 'etsy', shopId: 'shop' }] }] });
    productionPublic.summarizeScaleFilesByListings.mockImplementation(async (groups) => [{ asin: '123',
      totalFileCount: groups[0].listings[0].listingId === 'etsy' ? 8 : 2, scaledFileCount: 1 }]);
    const query = { taskType: 'PSD_TEMPLATE', sortBy: 'totalFileCount', sortOrder: 'desc', limit: 1 };
    const result = await service.listTasks(query, auth);
    expect(result.items[0]).toMatchObject({ id: 'etsy', scaleFileSummary: { totalFileCount: 8, scaledFileCount: 1, pendingFileCount: 7 } });
    expect(repository.listListingGroups).toHaveBeenCalledWith(expect.objectContaining({
      sellerRequestedByAccountId: 'seller-a', sellerListingIds: ['own-listing'],
    }), { paginate: false, salesChannelCode: 'ETSY', externalIds: ['123'] });
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenLastCalledWith([
      { asin: '123', listings: [{ listingId: 'etsy', shopId: 'shop' }] },
    ], { sellerCode: 'J2502' });
    expect((await service.listTasks({ ...query, sortOrder: 'asc' }, auth)).items[0])
      .toMatchObject({ id: 'amazon', scaleFileSummary: { totalFileCount: 2, pendingFileCount: 1 } });
    repository.list.mockResolvedValue({ items: tasks, page: 2, limit: 1, total: 2 });
    expect((await service.listTasks({ ...query, page: 2 }, auth)).items[0].id).toBe('amazon');
  });
  test('inline total file sort runs globally before pagination in both directions with stable ties', async () => {
    const tasks = ['B001', 'B003', 'B002'].map((asin, i) => ({ _id: `task-${i}`, taskType: 'PSD_TEMPLATE',
      listingSnapshot: { asin, salesChannelCode: 'AMAZON' } }));
    repository.list.mockResolvedValue({ items: tasks, total: 3, page: 1, limit: 1 });
    repository.listAsinGroups.mockResolvedValue({ items: tasks.map((task) => ({ _id: task.listingSnapshot.asin, listings: [] })) });
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([
      { asin: 'B001', totalFileCount: 2, scaledFileCount: 1 },
      { asin: 'B002', totalFileCount: 10, scaledFileCount: 1 },
      { asin: 'B003', totalFileCount: 10, scaledFileCount: 1 },
    ]);
    const auth = { accountId, permissions: ['DESIGN:READ'] };
    const query = { taskType: 'PSD_TEMPLATE', sortBy: 'totalFileCount', sortOrder: 'desc', limit: 1 };
    expect((await service.listTasks(query, auth)).items[0].listing.asin).toBe('B002');
    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({ sortBy: 'totalFileCount' }), { paginate: false });
    expect((await service.listTasks({ ...query, sortOrder: 'asc' }, auth)).items[0].listing.asin).toBe('B001');
    repository.list.mockResolvedValue({ items: tasks, total: 3, page: 2, limit: 1 });
    const page2 = await service.listTasks({ ...query, page: 2 }, auth);
    expect(page2.items[0].listing.asin).toBe('B003');
    expect(page2.pagination).toEqual({ page: 2, limit: 1, total: 3 });
  });
  test('PSD task rows include batched ASIN file totals across pages within seller scope', async () => {
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', permissions: ['DESIGN:READ'] }] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    catalogPublic.findListingIdsBySellerCode.mockResolvedValue(['own-listing']);
    repository.list.mockResolvedValue({ items: [{ _id: 'task', taskType: 'PSD_TEMPLATE',
      listingSnapshot: { asin: 'B001', salesChannelCode: 'AMAZON' } }], page: 2, limit: 1, total: 4 });
    repository.listAsinGroups.mockResolvedValue({ items: [{ _id: 'B001', taskCount: 3,
      listings: [{ listingId: 'own-listing', shopId: 'shop' }] }] });
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([
      { asin: 'B001', productionTaskCount: 3, totalFileCount: 6, scaledFileCount: 4 },
    ]);
    const result = await service.listTasks({ taskType: 'PSD_TEMPLATE', page: 2, limit: 1 }, auth);
    expect(result.items[0].scaleFileSummary).toEqual({ totalFileCount: 6, scaledFileCount: 4, pendingFileCount: 2 });
    expect(result.pagination).toEqual({ page: 2, limit: 1, total: 4 });
    expect(repository.listAsinGroups).toHaveBeenCalledWith(expect.objectContaining({
      asins: ['B001'], sellerRequestedByAccountId: 'seller-a', sellerListingIds: ['own-listing'],
    }), { paginate: false });
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenCalledWith([
      { asin: 'B001', listings: [{ listingId: 'own-listing', shopId: 'shop' }] },
    ], { sellerCode: 'J2502' });
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue(null);
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([]);
    await service.listTasks({ taskType: 'PSD_TEMPLATE' }, auth);
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenLastCalledWith(expect.any(Array), { sellerCode: '' });
  });
  test('non-Amazon PSD and other task rows do not request or expose file summaries', async () => {
    repository.list.mockResolvedValue({ items: [
      { _id: 'etsy', taskType: 'PSD_TEMPLATE', listingSnapshot: { asin: 'B001', salesChannelCode: 'ETSY' } },
      { _id: 'idea', taskType: 'IDEA', listingSnapshot: { asin: 'B001', salesChannelCode: 'AMAZON' } },
    ], page: 1, limit: 20, total: 2 });
    const result = await service.listTasks({}, { accountId, permissions: ['DESIGN:READ'] });
    expect(result.items.every((row) => row.scaleFileSummary === undefined)).toBe(true);
    expect(repository.listAsinGroups).not.toHaveBeenCalled();
    expect(productionPublic.summarizeScaleFilesByListings).not.toHaveBeenCalled();
  });
  test.each(['AMAZON', 'ETSY'])('%s inline totals cannot expose off-page production in an unauthorized shop', async (channel) => {
    const auth = { accountId, permissions: [], scopes: [
      { scopeType: 'shop', scopeId: shopId, permissions: ['DESIGN:READ'] },
      { scopeType: 'team', scopeId: designTeamId, permissions: ['DESIGN:WORK'] },
    ] };
    authPublic.canAccessScope.mockImplementation((_auth, _permission, scope) => String(scope.scopeId) === shopId);
    repository.list.mockResolvedValue({ items: [{ ...openTask, assignedDesignerId: accountId,
      listingSnapshot: { asin: 'B001', etsyListingId: 'B001', salesChannelCode: channel } }], page: 1, limit: 1, total: 2 });
    const groupRepository = channel === 'AMAZON' ? repository.listAsinGroups : repository.listListingGroups;
    groupRepository.mockResolvedValue({ items: [{ _id: 'B001', taskCount: 2,
      listings: [{ listingId, shopId }, { listingId: 'other-listing', shopId: 'other-shop' }] }] });
    await expect(service.listTasks({ taskType: 'PSD_TEMPLATE', limit: 1 }, auth)).rejects.toMatchObject({ statusCode: 403 });
    expect(groupRepository).toHaveBeenCalled();
    expect(productionPublic.summarizeScaleFilesByListings).not.toHaveBeenCalled();
  });
  test.each(['taskCount', 'productionTaskCount', 'totalFileCount', 'scaledFileCount', 'pendingFileCount'])('ASIN %s sorting is global, numeric and stable before pagination', async (sortBy) => {
    const auth = { accountId: 'worker', permissions: ['DESIGN:WORK'] };
    const groups = ['B001', 'B003', 'B002'].map((_id, index) => ({ _id, taskCount: index ? 10 : 2, listings: [] }));
    repository.listAsinGroups.mockResolvedValue({ items: groups, page: 1, limit: 1, total: 3 });
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue(groups.map((group) => ({ asin: group._id,
      productionTaskCount: group.taskCount, totalFileCount: group.taskCount * 2, scaledFileCount: group.taskCount,
    })));
    const result = await service.listAsinSummary({ sortBy, sortOrder: 'desc', limit: 1 }, auth);
    expect(result.items.map((item) => item.asin)).toEqual(['B002']);
    expect(result.pagination.total).toBe(3);
    expect(repository.listAsinGroups).toHaveBeenLastCalledWith(expect.objectContaining({ sortBy }), { paginate: false });
    expect((await service.listAsinSummary({ sortBy, sortOrder: 'asc', limit: 1 }, auth)).items[0].asin).toBe('B001');
    repository.listAsinGroups.mockResolvedValue({ items: groups, page: 2, limit: 1, total: 3 });
    expect((await service.listAsinSummary({ sortBy, sortOrder: 'desc', page: 2, limit: 1 }, auth)).items[0].asin).toBe('B003');
    expect((await service.listAsinSummary({ sortBy, sortOrder: 'asc', page: 2, limit: 1 }, auth)).items[0].asin).toBe('B002');
  });
  test('ASIN summary intersects requester and own assignment for explicit WORK mixed roles', async () => {
    repository.listAsinGroups.mockResolvedValue({ items: [], page: 1, limit: 20, total: 0 });
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([]);
    await service.listAsinSummary({}, { accountId: 'worker', permissions: ['DESIGN:WORK', 'DESIGN:PSD_REQUEST'] });
    expect(repository.listAsinGroups).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'PSD_TEMPLATE', assignedDesignerId: 'worker', requestedByAccountIds: ['worker'],
    }), { paginate: true });
  });
  test('ASIN summary preserves seller scope, forces PSD tasks and exposes only aggregate DTOs', async () => {
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', permissions: ['DESIGN:READ'] }] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    catalogPublic.findListingIdsBySellerCode.mockResolvedValue(['own-listing']);
    repository.listAsinGroups.mockResolvedValue({ page: 2, limit: 1, total: 3,
      items: [{ _id: 'B001', taskCount: 4, listings: [{ listingId: 'own-listing', shopId: 'shop' }] }] });
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([
      { asin: 'B001', productionTaskCount: 2, totalFileCount: 4, scaledFileCount: 1 },
    ]);
    expect(await service.listAsinSummary({ taskType: 'MOCKUP', page: 2, limit: 1, status: 'APPROVED' }, auth))
      .toEqual({ items: [{ asin: 'B001', taskCount: 4, productionTaskCount: 2,
        totalFileCount: 4, scaledFileCount: 1, pendingFileCount: 3 }], pagination: { page: 2, limit: 1, total: 3 } });
    expect(repository.listAsinGroups).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'PSD_TEMPLATE', sellerRequestedByAccountId: 'seller-a', sellerListingIds: ['own-listing'], status: 'APPROVED',
    }), { paginate: true });
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenCalledWith(expect.any(Array), { sellerCode: 'J2502' });
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue(null);
    productionPublic.summarizeScaleFilesByListings.mockResolvedValue([]);
    expect((await service.listAsinSummary({}, auth)).items[0]).toMatchObject({ taskCount: 4, totalFileCount: 0, pendingFileCount: 0 });
    expect(productionPublic.summarizeScaleFilesByListings).toHaveBeenLastCalledWith(expect.any(Array), { sellerCode: '' });
  });
  test('Seller PSD reads use own requester or owned listings, never the whole team', async () => {
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', permissions: ['DESIGN:READ', 'DESIGN:PSD_REQUEST'] }] };
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    catalogPublic.findListingIdsBySellerCode.mockResolvedValue(['own-listing']);
    repository.list.mockResolvedValue({ items: [], total: 0 });
    await service.listTasks({}, auth);
    expect(repository.list).toHaveBeenLastCalledWith(expect.objectContaining({
      sellerRequestedByAccountId: 'seller-a', sellerListingIds: ['own-listing'], taskType: 'PSD_TEMPLATE',
    }));
    repository.findById.mockResolvedValue({ _id: '660000000000000000510001', taskType: 'PSD_TEMPLATE', listingId: 'other-listing', requestedByAccountId: 'seller-b' });
    await expect(service.getTask('660000000000000000510001', auth)).rejects.toMatchObject({ statusCode: 403 });
    repository.findById.mockResolvedValue({ _id: '660000000000000000510001', taskType: 'PSD_TEMPLATE', listingId: 'own-listing', requestedByAccountId: 'seller-a', status: 'SUBMITTED', submittedAssetIds: ['asset'] });
    await expect(service.approveTask('660000000000000000510001', { approvedAssetId: 'asset' }, auth)).rejects.toMatchObject({ statusCode: 403 });
  });
  const taskId = '660000000000000000510001';
  const listingId = '660000000000000000510002';
  const shopId = '660000000000000000510003';
  const productTypeGroupId = '660000000000000000510004';
  const internalTemplateId = '660000000000000000510005';
  const accountId = '660000000000000000510006';
  const managerId = '660000000000000000510016';
  const assetId = '660000000000000000510007';
  const thumbnailAssetId = '660000000000000000510008';
  const sourceListingId = '660000000000000000510012';
  const listingVariantId = '660000000000000000510013';
  const designTeamId = '660000000000000000000102';

  function scopedShopAuth(account, permissions, scopedShopId = shopId) {
    return {
      accountId: account,
      permissions: [],
      scopes: [{ scopeType: 'shop', scopeId: scopedShopId, permissions }],
    };
  }

  function scopedTeamAuth(account, permissions, scopedTeamId = designTeamId, roles = []) {
    return {
      accountId: account,
      permissions: [],
      scopes: [{ scopeType: 'team', scopeId: scopedTeamId, permissions, roles }],
    };
  }

  const listing = {
    _id: listingId,
    shopId,
    sku: 'SKU-1',
    title: 'Listing',
    productTypeGroupId,
    internalTemplateId,
    psdStatus: 'MISSING',
  };

  const template = {
    _id: internalTemplateId,
    code: 'SHIRT_MAIN',
    name: 'Shirt Main',
    status: 'ACTIVE',
  };

  const openTask = {
    _id: taskId,
    listingId,
    listingVariantId,
    shopId,
    productTypeGroupId,
    internalTemplateId,
    taskType: 'PSD_TEMPLATE',
    priority: 'NORMAL',
    status: 'OPEN',
    listingSnapshot: { id: listingId, sku: 'SKU-1', asin: 'B0TESTASIN', title: 'Listing', psdStatus: 'MISSING' },
    internalTemplateSnapshot: { id: internalTemplateId, code: 'SHIRT_MAIN', name: 'Shirt Main', status: 'ACTIVE' },
    referenceAssetIds: [],
    submittedAssetIds: [],
  };

  test('writer directly replaces an approved PSD and retains previous submissions', async () => {
    const previous = { version: 1, assetIds: [thumbnailAssetId], status: 'APPROVED', approvedAssetId: thumbnailAssetId };
    const task = { ...openTask, listingVariantId: null, taskType: 'PSD_TEMPLATE', status: 'APPROVED', approvedAssetId: thumbnailAssetId, submissions: [previous] };
    repository.findById.mockResolvedValue(task);
    repository.updateById.mockImplementation(async (id, patch) => ({ ...task, ...patch }));
    mediaPublic.getAsset.mockResolvedValue({ originalFilename: 'replacement.psd' });
    const result = await service.replacePsdTaskAsset(taskId, { approvedAssetId: assetId }, { accountId: managerId, permissions: ['DESIGN:WRITE'] });
    expect(result.status).toBe('APPROVED');
    expect(catalogPublic.setListingPsdTemplateAsset).toHaveBeenCalledWith(listingId, assetId, expect.any(Object));
    expect(repository.updateById.mock.calls[0][1].submissions).toEqual([expect.objectContaining(previous), expect.objectContaining({ version: 2, approvedAssetId: assetId })]);
  });

  test('does not approve the task when catalog rejects the replacement', async () => {
    repository.findById.mockResolvedValue({ ...openTask, listingVariantId: null });
    mediaPublic.getAsset.mockResolvedValue({ originalFilename: 'replacement.psd' });
    catalogPublic.setListingPsdTemplateAsset.mockRejectedValue(new Error('Listing unavailable'));
    await expect(service.replacePsdTaskAsset(taskId, { approvedAssetId: assetId }, { permissions: ['DESIGN:WRITE'] })).rejects.toThrow('Listing unavailable');
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('review permission alone cannot directly replace PSD', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findById.mockResolvedValue({ ...openTask, taskType: 'PSD_TEMPLATE' });
    await expect(service.replacePsdTaskAsset(taskId, { approvedAssetId: assetId }, { permissions: ['DESIGN:REVIEW'] })).rejects.toMatchObject({ statusCode: 403 });
    expect(catalogPublic.setListingPsdTemplateAsset).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    catalogPublic.getListingsByIds.mockResolvedValue([]);
    authPublic.canAccessScope.mockReturnValue(true);
    authPublic.listAccountIdsByScopes.mockResolvedValue([accountId]);
    authPublic.listTeamScopedAccountIds.mockResolvedValue([accountId]);
    authPublic.hasTeamQueueScope.mockReturnValue(false);
    organizationPublic.listDesignTeams.mockResolvedValue([{ id: designTeamId, code: 'DES', name: 'Team Design' }]);
    organizationPublic.listTeamMembers.mockResolvedValue({
      leaders: [{ accountId }],
      members: [],
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([{
      accountId,
      fullName: 'Design User',
      avatarUrl: 'https://example.test/avatar.png',
    }]);
    hrPublic.listAssignableProfiles.mockResolvedValue([{
      id: 'profile-id',
      accountId,
      fullName: 'Design User',
      avatarUrl: 'https://example.test/avatar.png',
    }]);
    catalogPublic.getListingById.mockResolvedValue(listing);
    catalogPublic.getListingVariantById.mockResolvedValue({
      id: listingVariantId,
      listingId,
      productTypeGroup: { id: productTypeGroupId, name: 'Hoodie' },
      internalTemplate: { id: internalTemplateId, name: 'Hoodie template' },
      psdReadiness: { required: true, status: 'MISSING' },
      status: 'ACTIVE',
    });
    catalogPublic.getInternalTemplateById.mockResolvedValue(template);
    catalogPublic.listListings.mockResolvedValue({
      items: [{ id: listingId, psdStatus: 'MISSING' }],
      pagination: { total: 1, page: 1, limit: 100 },
    });
    catalogPublic.setListingPsdTemplateAsset.mockResolvedValue({ id: listingId, psdStatus: 'PRESENT' });
    catalogPublic.setListingVariantPsdTemplateAsset.mockResolvedValue({
      id: listingVariantId,
      psdReadiness: { status: 'PRESENT' },
    });
    mediaPublic.assertMediaAssetExists.mockResolvedValue({ _id: assetId });
    mediaPublic.getAsset.mockResolvedValue({ _id: assetId, originalFilename: 'design.psd', mimeType: 'image/vnd.adobe.photoshop' });
    mediaPublic.findAssetIdsByOriginalFilename.mockResolvedValue([]);
    mediaPublic.getAssetsByIds.mockResolvedValue([{
      _id: assetId,
      originalFilename: 'design.psd',
      mimeType: 'image/vnd.adobe.photoshop',
      size: 2048,
      localPath: 'C:\\tmp\\secret\\design.psd',
      relativeStoragePath: 'private/design.psd',
      providerAssetId: 'provider/secret/design.psd',
      createdAt: new Date('2026-07-10T00:00:00.000Z'),
    }, {
      _id: thumbnailAssetId,
      originalFilename: 'thumbnail.png',
      mimeType: 'image/png',
      size: 1024,
      localPath: 'C:\\tmp\\secret\\thumbnail.png',
      relativeStoragePath: 'private/thumbnail.png',
      providerAssetId: 'provider/secret/thumbnail.png',
      createdAt: new Date('2026-07-09T00:00:00.000Z'),
    }]);
    productionPublic.listPsdBlockedTasksByListing.mockResolvedValue([]);
    productionPublic.listPsdBlockedTasksByListings.mockResolvedValue([]);
    productionPublic.listPsdBlockedTasksByExternalOrderId.mockResolvedValue([]);
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({ id: '660000000000000000510010' });
    mappingPublic.recheckBlockedFulfillmentPlansForListingVariant.mockResolvedValue({ checked: 0, resolved: 0, blocked: 0 });
    shopPublic.findById.mockResolvedValue({ _id: shopId, name: 'Amazon US' });
    shopPublic.findByIds.mockResolvedValue([{ _id: shopId, name: 'Amazon US' }]);
    repository.findActiveByListingAndType.mockResolvedValue(null);
    repository.findActiveByListingVariantAndType.mockResolvedValue(null);
    repository.findActiveListingIdsByType.mockResolvedValue([]);
    repository.countActiveByDesigner.mockResolvedValue([{ assignedDesignerId: accountId, activeTaskCount: 3 }]);
    repository.create.mockImplementation(async (payload) => ({ _id: taskId, ...payload }));
    repository.findById.mockResolvedValue(openTask);
    scoreRepository.findBySubmissionIds.mockResolvedValue([]);
    workScorePublic.recordDesignSubmissionScore.mockResolvedValue(null);
    auditPublic.record.mockResolvedValue({ id: 'audit-1' });
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'notification-1' });
    repository.getWorkload.mockResolvedValue({
      totals: { activeCount: 1, submittedCount: 0, approvedCount: 0, rejectedCount: 0, unassignedCount: 0 },
      byDesigner: [{ assignedDesignerId: accountId, totalActive: 1, oldestActiveTaskAt: new Date('2026-07-01T00:00:00.000Z') }],
    });
    repository.list.mockResolvedValue({
      items: [{
        ...openTask,
        assignedDesignerId: accountId,
        referenceAssetIds: [thumbnailAssetId],
        submittedAssetIds: [assetId],
        priority: 'HIGH',
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    repository.listTaskFileLinks.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
    });
    scoreRepository.listPsdScoreRows.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
    });
    repository.updateById.mockImplementation(async (_id, patch) => ({ ...openTask, ...patch }));
  });

  test('rejects generic PSD task creation so Catalog Request PSD is the only entrypoint', async () => {
    await expect(service.createTask({
      listingId,
      taskType: 'PSD_TEMPLATE',
      note: 'Need PSD',
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('duplicate active task for same listing and type returns conflict', async () => {
    repository.findActiveByListingAndType.mockResolvedValueOnce(openTask);

    await expect(service.createTask({
      listingId,
      taskType: 'PSD_TEMPLATE',
    }, { permissions: ['DESIGN:WRITE'] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('IDEA task requires brief and stores reference assets', async () => {
    await expect(service.createTask({
      listingId,
      taskType: 'IDEA',
    }, { permissions: ['DESIGN:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });

    const result = await service.createTask({
      listingId,
      taskType: 'IDEA',
      brief: 'Create a graduation shirt idea',
      referenceAssetIds: [assetId, assetId],
      expectedOutputs: ['MOCKUP', 'PNG_ASSET'],
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(mediaPublic.assertMediaAssetExists).toHaveBeenCalledWith(assetId);
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'IDEA',
      brief: 'Create a graduation shirt idea',
      referenceAssetIds: [assetId],
      expectedOutputs: ['MOCKUP', 'PNG_ASSET'],
      targetListingId: listingId,
    }));
    expect(result).toMatchObject({
      taskType: 'IDEA',
      brief: 'Create a graduation shirt idea',
      referenceAssetCount: 1,
    });
  });

  test.each([
    ['MOCKUP', 'MOCKUP'],
    ['PNG_ASSET', 'PNG_ASSET'],
  ])('%s task fixes its expected output to %s', async (taskType, expectedOutput) => {
    await service.createTask({
      listingId,
      taskType,
      expectedOutputs: ['IDEA'],
    }, { permissions: ['DESIGN:WRITE'], accountId });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      taskType,
      expectedOutputs: [expectedOutput],
    }));
  });

  test('generic tasks reject PSD output', async () => {
    await expect(service.createTask({
      listingId,
      taskType: 'CLONE',
      sourceListingId,
      expectedOutputs: ['PSD_TEMPLATE'],
    }, { permissions: ['DESIGN:WRITE'], accountId })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('CLONE task requires source listing or template and validates source listing access', async () => {
    await expect(service.createTask({
      listingId,
      taskType: 'CLONE',
    }, { permissions: ['DESIGN:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });

    const sourceListing = {
      ...listing,
      _id: sourceListingId,
      sku: 'SOURCE-SKU',
    };
    catalogPublic.getListingById
      .mockResolvedValueOnce(listing)
      .mockResolvedValueOnce(sourceListing);

    const result = await service.createTask({
      listingId,
      taskType: 'CLONE',
      sourceListingId,
      brief: 'Clone source design for this target listing',
      expectedOutputs: ['MOCKUP'],
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.getListingById).toHaveBeenCalledWith(sourceListingId);
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'CLONE',
      sourceListingId,
      expectedOutputs: ['MOCKUP'],
    }));
    expect(result).toMatchObject({
      taskType: 'CLONE',
      sourceListingId,
      expectedOutputs: ['MOCKUP'],
    });
  });

  test('creates a PSD task scoped to the selected listing variant', async () => {
    const created = await service.createPsdTemplateTaskFromListingVariant(
      listingId,
      listingVariantId,
      { note: 'Need Hoodie PSD' },
      { permissions: ['DESIGN:WRITE'], accountId },
    );

    expect(repository.findActiveByListingVariantAndType).toHaveBeenCalledWith(
      listingVariantId,
      'PSD_TEMPLATE',
    );
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      listingId,
      listingVariantId,
      productTypeGroupId,
      internalTemplateId,
      taskType: 'PSD_TEMPLATE',
      note: 'Need Hoodie PSD',
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_PSD_TASK_REQUESTED',
      entityType: 'DESIGN_TASK',
      scopeId: shopId,
    }));
    expect(created).toMatchObject({
      listingVariantId,
      status: 'REQUESTED',
      listing: { productTypeName: 'Hoodie' },
    });
  });

  test('creates a variant PSD task with order provenance', async () => {
    const result = await service.createPsdTemplateTask({
      listingId,
      listingVariantId,
      orderId: '660000000000000000510091',
      orderItemId: '660000000000000000510092',
      requestedByAccountId: managerId,
      requestNote: 'Customer needs a new PSD',
    }, { permissions: ['DESIGN:WRITE'], accountId: managerId });

    expect(result).toMatchObject({
      created: true,
      task: {
        targetScope: 'LISTING_VARIANT',
        orderContext: {
          orderId: '660000000000000000510091',
          orderItemId: '660000000000000000510092',
          requestedByAccountId: managerId,
          requestNote: 'Customer needs a new PSD',
        },
      },
    });
  });

  test('creates a listing PSD task with order provenance when no variant is mapped', async () => {
    const result = await service.createPsdTemplateTask({
      listingId,
      orderId: '660000000000000000510093',
      orderItemId: '660000000000000000510094',
      requestedByAccountId: managerId,
      requestNote: 'Use the listing PSD',
    }, { permissions: ['DESIGN:WRITE'], accountId: managerId });

    expect(result).toMatchObject({
      created: true,
      task: {
        targetScope: 'LISTING',
        orderContext: {
          orderId: '660000000000000000510093',
          orderItemId: '660000000000000000510094',
          requestedByAccountId: managerId,
          requestNote: 'Use the listing PSD',
        },
      },
    });
  });

  test('reports an existing task when a concurrent create wins the unique index race', async () => {
    repository.create.mockRejectedValueOnce({ code: 11000 });
    repository.findActiveByListingAndType
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(openTask);

    const result = await service.createPsdTemplateTask({ listingId }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(result).toMatchObject({ created: false, task: { id: taskId } });
  });

  test('uses the selected priority for a listing-level PSD task', async () => {
    await service.createPsdTemplateTaskFromListing(
      listingId,
      { priority: 'URGENT' },
      { permissions: ['DESIGN:WRITE'], accountId },
    );

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      listingId,
      priority: 'URGENT',
      taskType: 'PSD_TEMPLATE',
    }));
  });

  test('submit validates media assets, creates next submission version, and moves task to submitted', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'IN_PROGRESS',
      assignedDesignerId: accountId,
      submissions: [{ version: 1, status: 'REJECTED', assetIds: ['660000000000000000510099'] }],
    });

    const result = await service.submitTask(taskId, {
      submittedAssetIds: [assetId],
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(mediaPublic.assertMediaAssetReady).toHaveBeenCalledWith(assetId);
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submittedBy: accountId,
      submittedAt: expect.any(Date),
      submissions: [
        expect.objectContaining({ version: 1, status: 'REJECTED', assetIds: ['660000000000000000510099'] }),
        {
          version: 2,
          status: 'SUBMITTED',
          assetIds: [assetId],
          submittedBy: accountId,
          submittedAt: expect.any(Date),
          note: null,
        },
      ],
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_SUBMITTED',
      entityId: taskId,
    }));
    expect(result.status).toBe('SUBMITTED');
  });

  test('does not let a design writer submit another designer\'s task', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'IN_PROGRESS',
      assignedDesignerId: accountId,
    });

    await expect(service.submitTask(taskId, {
      submittedAssetIds: [assetId],
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    })).rejects.toMatchObject({ statusCode: 403 });

    expect(mediaPublic.assertMediaAssetReady).not.toHaveBeenCalled();
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('same recipient is a no-op without audit or notifications', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: accountId });
    const result = await service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId: managerId,
    });
    expect(result).toMatchObject({ status: 'ASSIGNED', assignedDesignerId: accountId });
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  test('notifies the previous recipient but not the actor when self-assigning', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: managerId });
    repository.updateById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: accountId });
    await service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId,
    });
    expect(notificationPublic.notify).toHaveBeenCalledTimes(1);
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: managerId, type: 'DESIGN_TASK_REASSIGNED',
      relatedResource: { type: 'designTask', id: taskId },
    }));
  });

  test('notifies both recipients when a third-party leader reassigns the task', async () => {
    const previousDesignerId = '660000000000000000510099';
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: previousDesignerId });
    repository.updateById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: accountId });
    await service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId: managerId,
    });
    expect(notificationPublic.notify).toHaveBeenCalledTimes(2);
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: accountId, type: 'DESIGN_TASK_ASSIGNED',
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: previousDesignerId, type: 'DESIGN_TASK_REASSIGNED',
    }));
  });

  test('reassigns an unclaimed task and records the old and new recipients', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: managerId });
    repository.updateById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: accountId });
    const result = await service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId: managerId,
    });
    expect(result).toMatchObject({ status: 'ASSIGNED', assignedDesignerId: accountId });
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.any(Object), {
      status: 'ASSIGNED', assignedDesignerId: managerId, startedAt: null,
    });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      changes: { assignedDesignerId: { from: managerId, to: accountId } },
    }));
  });

  test('rejects reassignment after work starts', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'IN_PROGRESS', assignedDesignerId: managerId });
    await expect(service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId: managerId,
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('reassignment loses safely when the member has claimed the task', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: managerId });
    repository.updateById.mockResolvedValue(null);
    await expect(service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'], accountId: managerId,
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  test('claim loses safely when a manager has changed the recipient', async () => {
    repository.findById.mockResolvedValue({ ...openTask, status: 'ASSIGNED', assignedDesignerId: accountId });
    repository.updateById.mockResolvedValue(null);
    await expect(service.startTask(taskId, {}, scopedTeamAuth(accountId, ['DESIGN:WORK'])))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('assign and cancel accept requested tasks', async () => {
    repository.findById.mockResolvedValueOnce({ ...openTask, status: 'REQUESTED' });
    await service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    });
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      assignedDesignerId: accountId,
      status: 'ASSIGNED',
    }), { status: 'REQUESTED', assignedDesignerId: null, startedAt: null });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_ASSIGNED',
      entityId: taskId,
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: accountId,
      type: 'DESIGN_TASK_ASSIGNED',
      relatedResource: { type: 'designTask', id: taskId },
    }));

    repository.updateById.mockClear();
    repository.findById.mockResolvedValueOnce({ ...openTask, status: 'REQUESTED' });
    await service.cancelTask(taskId, { cancelReason: 'No longer needed' }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'CANCELLED',
      cancelledBy: accountId,
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_CANCELLED',
      entityId: taskId,
    }));
  });

  test('design writers can update an active task priority', async () => {
    const result = await service.updateTaskPriority(taskId, 'URGENT', {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    });

    expect(result).toMatchObject({ priority: 'URGENT' });
    expect(repository.updateById).toHaveBeenCalledWith(taskId, { priority: 'URGENT' });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_PRIORITY_UPDATED',
      entityId: taskId,
      changes: { priority: { from: 'NORMAL', to: 'URGENT' } },
    }));
  });

  test('Sales requester reads only PSD tasks they created', async () => {
    repository.list.mockResolvedValueOnce({
      items: [{ ...openTask, requestedByAccountId: accountId }],
      total: 1,
      page: 1,
      limit: 20,
    });

    await service.listTasks({ taskType: 'MOCKUP' }, {
      permissions: ['DESIGN:PSD_REQUEST'],
      accountId,
    });

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'PSD_TEMPLATE',
      requestedByAccountIds: [accountId],
    }));
  });

  test('Sales requester cannot read another Sales PSD task by direct ID', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      requestedByAccountId: managerId,
    });

    await expect(service.getTask(taskId, {
      permissions: ['DESIGN:PSD_REQUEST'],
      accountId,
    })).rejects.toMatchObject({ statusCode: 403 });
  });

  test('Sales Leader can reprioritize a team member PSD request', async () => {
    authPublic.listTeamScopedAccountIds.mockResolvedValueOnce([accountId, managerId]);
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      requestedByAccountId: managerId,
    });

    await service.updateTaskPriority(taskId, 'URGENT', scopedTeamAuth(accountId, ['DESIGN:PSD_REQUEST']));

    expect(repository.updateById).toHaveBeenCalledWith(taskId, { priority: 'URGENT' });
  });

  test('Design reviewer can approve their own PSD submission when authorized', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{
        _id: '660000000000000000510022',
        version: 1,
        status: 'SUBMITTED',
        submittedBy: accountId,
        assetIds: [assetId],
      }],
    });

    await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:REVIEW'],
      accountId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'APPROVED',
      approvedAssetId: assetId,
      approvedBy: accountId,
    }));
  });

  test('team-scoped designers can list their assigned tasks without shop scope', async () => {
    await service.listTasks({ page: 1, limit: 20 }, scopedTeamAuth(accountId, ['DESIGN:WORK']));

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerId: accountId,
    }));
    expect(repository.list.mock.calls.at(-1)[0]).not.toHaveProperty('shopIds');
  });

  test('team leader DESIGN:READ lists tasks from team designers, not all shops', async () => {
    const designerIds = ['660000000000000000520001'];
    authPublic.hasTeamQueueScope.mockReturnValueOnce(true);
    authPublic.listTeamScopedAccountIds.mockResolvedValueOnce([accountId, ...designerIds]);

    await service.listTasks({}, scopedTeamAuth(accountId, ['DESIGN:READ'], designTeamId, ['TEAM_LEADER']));

    expect(authPublic.listTeamScopedAccountIds).toHaveBeenCalledWith(expect.any(Object), expect.arrayContaining(['DESIGN:READ']));
    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerIds: [accountId, ...designerIds],
      includeUnassignedDesigner: true,
    }));
  });

  test('team-scoped designer read remains self-only', async () => {
    await service.listTasks({}, scopedTeamAuth(accountId, ['DESIGN:READ', 'DESIGN:WORK']));

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerId: accountId,
    }));
    expect(repository.list.mock.calls.at(-1)[0]).not.toHaveProperty('assignedDesignerIds');
    expect(repository.list.mock.calls.at(-1)[0]).not.toHaveProperty('includeUnassignedDesigner');
  });

  test('team-scoped DESIGN:READ with assignedDesignerId outside team returns empty list', async () => {
    authPublic.hasTeamQueueScope.mockReturnValueOnce(true);
    await expect(service.listTasks({
      assignedDesignerId: '660000000000000000999999',
    }, scopedTeamAuth(accountId, ['DESIGN:READ'], designTeamId, ['TEAM_LEADER']))).resolves.toBeTruthy();

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerIds: [],
    }));
  });

  test('team-scoped designers can start their assigned task without shop scope', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'ASSIGNED',
      assignedDesignerId: accountId,
    });

    await service.startTask(taskId, {}, scopedTeamAuth(accountId, ['DESIGN:WORK']));

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'IN_PROGRESS',
    }), { status: 'ASSIGNED', assignedDesignerId: accountId, startedAt: null });
  });

  test('team-scoped design writer can assign tasks without shop scope', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findById.mockResolvedValueOnce({ ...openTask, status: 'REQUESTED' });

    await service.assignTask(taskId, { assignedDesignerId: accountId }, scopedTeamAuth(accountId, ['DESIGN:WRITE']));

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      assignedDesignerId: accountId,
      status: 'ASSIGNED',
    }), { status: 'REQUESTED', assignedDesignerId: null, startedAt: null });
  });

  test('team-scoped design reviewer can approve submitted tasks without shop scope', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 1, status: 'SUBMITTED', assetIds: [assetId] }],
    });

    await service.approveTask(taskId, { approvedAssetId: assetId }, scopedTeamAuth(accountId, ['DESIGN:REVIEW']));

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'APPROVED',
      approvedAssetId: assetId,
      approvedBy: accountId,
    }));
  });

  test('approve PSD template task updates variant PSD through catalog public', async () => {
    const productionTaskId = '660000000000000000510010';
    const orderItemId = '660000000000000000510011';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      assignedDesignerId: accountId,
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 2, status: 'SUBMITTED', assetIds: [assetId] }],
    });
    productionPublic.listPsdBlockedTasksByListing.mockResolvedValueOnce([{
      id: productionTaskId,
      orderItemId,
      blockers: ['PSD_MISSING'],
    }]);

    const result = await service.approveTask(taskId, {
      approvedAssetId: assetId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.setListingVariantPsdTemplateAsset).toHaveBeenCalledWith(listingVariantId, assetId, expect.objectContaining({
      source: 'DESIGN_TASK',
      accountId,
    }));
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      system: true,
      source: 'DESIGN_TASK',
      accountId,
    }));
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'APPROVED',
      approvedAssetId: assetId,
      approvedBy: accountId,
      approvedAt: expect.any(Date),
    }));
    expect(result.status).toBe('APPROVED');
  });

  test('approve PSD template task updates the listing variant instead of the legacy listing', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      listingVariantId,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 1, status: 'SUBMITTED', assetIds: [assetId] }],
    });

    await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.setListingVariantPsdTemplateAsset).toHaveBeenCalledWith(
      listingVariantId,
      assetId,
      expect.objectContaining({ source: 'DESIGN_TASK', accountId }),
    );
    expect(catalogPublic.setListingPsdTemplateAsset).not.toHaveBeenCalled();
  });

  test('approve listing-level PSD template task updates listing default PSD', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      listingVariantId: null,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 1, status: 'SUBMITTED', assetIds: [assetId] }],
    });

    await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.setListingPsdTemplateAsset).toHaveBeenCalledWith(
      listingId,
      assetId,
      expect.objectContaining({ source: 'DESIGN_TASK', accountId }),
    );
    expect(catalogPublic.setListingVariantPsdTemplateAsset).not.toHaveBeenCalled();
  });

  test('approveTask scores the updated approved submission and returns its score', async () => {
    const submissionId = '660000000000000000510022';
    const score = {
      _id: '660000000000000000510023',
      taskId,
      submissionId,
      taskType: 'PSD_TEMPLATE',
      submissionVersion: 2,
      designerId: accountId,
      designerName: 'Design User',
      basePoints: 10,
      finalPoints: 10,
      scoreLevel: 'STANDARD',
      status: 'ACTIVE',
    };
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{
        _id: submissionId,
        version: 2,
        status: 'SUBMITTED',
        assetIds: [assetId],
        submittedBy: accountId,
      }],
    });
    scoreRepository.findBySubmissionIds.mockResolvedValueOnce([score]);
    workScorePublic.recordDesignSubmissionScore.mockResolvedValueOnce({
      id: score._id,
      submissionId,
      finalPoints: score.finalPoints,
    });
    const authContext = { permissions: ['DESIGN:WRITE'], accountId: managerId };

    const result = await service.approveTask(taskId, { approvedAssetId: assetId }, authContext);

    expect(workScorePublic.recordDesignSubmissionScore).toHaveBeenCalledWith(expect.objectContaining({
      designTaskId: taskId,
      submissionId,
      assetId,
      shopId,
      workerId: accountId,
    }));
    expect(scoreRepository.findBySubmissionIds).toHaveBeenCalledWith([submissionId]);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_APPROVED',
      entityId: taskId,
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: accountId,
      type: 'DESIGN_TASK_APPROVED',
      relatedResource: { type: 'designTask', id: taskId },
    }));
    expect(result.approvedSubmission.score).toMatchObject({
      id: score._id,
      submissionId,
      finalPoints: 10,
    });
  });

  test('bulk assign keeps successful tasks when another task fails', async () => {
    const missingTaskId = '660000000000000000510013';
    repository.findById
      .mockResolvedValueOnce({ ...openTask, status: 'REQUESTED' })
      .mockResolvedValueOnce(null);

    const result = await service.bulkAssignTasks({
      taskIds: [taskId, missingTaskId],
      assignedDesignerId: accountId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(result.assigned).toHaveLength(1);
    expect(result.failed).toEqual([
      expect.objectContaining({ taskId: missingTaskId, message: 'Design task not found' }),
    ]);
  });

  test('approveTask remains approved when Work Score creation fails', async () => {
    const submissionId = '660000000000000000510024';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [{ _id: submissionId, version: 1, status: 'SUBMITTED', assetIds: [assetId], submittedBy: accountId }],
    });
    workScorePublic.recordDesignSubmissionScore.mockRejectedValueOnce(new Error('database unavailable'));

    const result = await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    });

    expect(result.status).toBe('APPROVED');
    expect(result.warnings).toContainEqual({ code: 'SCORE_CREATION_FAILED' });
  });

  test('resolveActivePsdTaskForListing returns no-op when listing has no active PSD task', async () => {
    repository.findActiveByListingAndType.mockResolvedValueOnce(null);

    const result = await service.resolveActivePsdTaskForListing(listingId, assetId, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(mediaPublic.assertMediaAssetExists).toHaveBeenCalledWith(assetId);
    expect(repository.findActiveByListingAndType).toHaveBeenCalledWith(listingId, 'PSD_TEMPLATE');
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(result).toEqual({ resolved: false, reason: 'NO_ACTIVE_TASK' });
  });

  test('resolveActivePsdTaskForListing approves active PSD task from listing upload', async () => {
    repository.findActiveByListingAndType.mockResolvedValueOnce({
      ...openTask,
      status: 'REQUESTED',
      submissions: [],
      submittedAssetIds: [],
    });

    const result = await service.resolveActivePsdTaskForListing(listingId, assetId, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'APPROVED',
      submittedAssetIds: [assetId],
      submittedBy: accountId,
      submittedAt: expect.any(Date),
      approvedAssetId: assetId,
      approvedBy: accountId,
      approvedAt: expect.any(Date),
      submissions: [expect.objectContaining({
        version: 1,
        assetIds: [assetId],
        status: 'APPROVED',
        approvedAssetId: assetId,
        approvedBy: accountId,
        approvedAt: expect.any(Date),
      })],
    }));
    expect(result).toEqual({ resolved: true, taskId, status: 'APPROVED' });
    expect(workScorePublic.recordDesignSubmissionScore).not.toHaveBeenCalled();
  });

  test('approve selected submission version and mirrors approved fields', async () => {
    const oldAssetId = '660000000000000000510099';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submissions: [
        { _id: '660000000000000000510021', version: 1, status: 'REJECTED', assetIds: [oldAssetId] },
        { _id: '660000000000000000510022', version: 2, status: 'SUBMITTED', assetIds: [assetId] },
      ],
    });

    const result = await service.approveTask(taskId, {
      version: 2,
      approvedAssetId: assetId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'APPROVED',
      approvedAssetId: assetId,
      approvedBy: accountId,
      submissions: [
        expect.objectContaining({ _id: '660000000000000000510021', version: 1, status: 'REJECTED', assetIds: [oldAssetId] }),
        expect.objectContaining({
          _id: '660000000000000000510022',
          version: 2,
          status: 'APPROVED',
          approvedAssetId: assetId,
          approvedBy: accountId,
          approvedAt: expect.any(Date),
        }),
      ],
    }));
    expect(result.status).toBe('APPROVED');
  });

  test('approve CLONE PSD output updates target listing PSD through catalog public', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      taskType: 'CLONE',
      status: 'SUBMITTED',
      targetListingId: listingId,
      sourceListingId,
      expectedOutputs: ['PSD_TEMPLATE'],
      submittedAssetIds: [assetId],
    });

    const result = await service.approveTask(taskId, {
      approvedAssetId: assetId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.setListingVariantPsdTemplateAsset).toHaveBeenCalledWith(listingVariantId, assetId, expect.objectContaining({
      source: 'DESIGN_TASK',
      accountId,
    }));
    expect(mappingPublic.recheckBlockedFulfillmentPlansForListingVariant).toHaveBeenCalledWith(
      listingId,
      productTypeGroupId,
      expect.objectContaining({ system: true, source: 'DESIGN_TASK' }),
    );
    expect(result.status).toBe('APPROVED');
  });

  test('approve CLONE PSD-like asset updates target listing even without expected PSD output', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      taskType: 'CLONE',
      status: 'SUBMITTED',
      targetListingId: listingId,
      sourceListingId,
      expectedOutputs: ['MOCKUP'],
      submittedAssetIds: [assetId],
    });

    const result = await service.approveTask(taskId, {
      approvedAssetId: assetId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(mediaPublic.getAsset).toHaveBeenCalledWith(assetId);
    expect(catalogPublic.setListingVariantPsdTemplateAsset).toHaveBeenCalledWith(listingVariantId, assetId, expect.any(Object));
    expect(result.status).toBe('APPROVED');
  });

  test('approve IDEA does not update catalog PSD', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      taskType: 'IDEA',
      brief: 'Explore trend',
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
    });

    const result = await service.approveTask(taskId, {
      approvedAssetId: assetId,
    }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(catalogPublic.setListingPsdTemplateAsset).not.toHaveBeenCalled();
    expect(productionPublic.listPsdBlockedTasksByListing).not.toHaveBeenCalled();
    expect(result.status).toBe('APPROVED');
  });

  test('approve keeps task approved and returns warning when production recheck fails', async () => {
    const orderItemId = '660000000000000000510011';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      assignedDesignerId: accountId,
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 2, status: 'SUBMITTED', assetIds: [assetId] }],
    });
    productionPublic.listPsdBlockedTasksByListing.mockResolvedValueOnce([{
      id: '660000000000000000510010',
      orderItemId,
      blockers: ['PSD_MISSING'],
    }]);
    productionPublic.createOrRecheckTaskForOrderItem.mockRejectedValueOnce(new Error('not ready'));

    const result = await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(result.status).toBe('APPROVED');
    expect(result.warnings).toEqual([expect.objectContaining({
      code: 'PRODUCTION_RECHECK_FAILED',
      orderItemId,
      message: 'not ready',
    })]);
  });

  test('reject requires reason and moves submitted task to rejected', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      assignedDesignerId: accountId,
      submittedAssetIds: [assetId],
      submissions: [{ _id: '660000000000000000510022', version: 2, status: 'SUBMITTED', assetIds: [assetId] }],
    });

    await expect(service.rejectTask(taskId, { rejectReason: '' }, { permissions: ['DESIGN:WRITE'] }))
      .rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    const result = await service.rejectTask(taskId, { rejectReason: 'Wrong file' }, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'REJECTED',
      rejectReason: 'Wrong file',
      rejectedBy: managerId,
      rejectedAt: expect.any(Date),
      submissions: [expect.objectContaining({
        _id: '660000000000000000510022',
        version: 2,
        status: 'REJECTED',
        rejectReason: 'Wrong file',
        rejectedBy: managerId,
      })],
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_REJECTED',
      entityId: taskId,
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: accountId,
      type: 'DESIGN_TASK_REJECTED',
      relatedResource: { type: 'designTask', id: taskId },
    }));
    expect(result.status).toBe('REJECTED');
  });

  test('reviewer can reopen an approved task without replacing its approved submission history', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'APPROVED',
      assignedDesignerId: accountId,
      approvedAssetId: assetId,
      submissions: [{ _id: '660000000000000000510022', version: 1, status: 'APPROVED', assetIds: [assetId] }],
    });

    const result = await service.reopenTask(taskId, { reason: 'Update customer wording' }, {
      permissions: ['DESIGN:REVIEW'],
      accountId: managerId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'REJECTED',
      approvedAssetId: null,
      rejectReason: 'Update customer wording',
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_REOPENED',
      entityId: taskId,
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({
      recipientAccountId: accountId,
      type: 'DESIGN_TASK_REOPENED',
    }));
    expect(result.status).toBe('REJECTED');
  });

  test('writer deletes an unapproved task but preserves approved PSD history', async () => {
    repository.findById.mockResolvedValueOnce({ ...openTask, status: 'REJECTED' });
    repository.deleteById.mockResolvedValueOnce({ ...openTask, status: 'REJECTED' });

    await expect(service.deleteTask(taskId, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    })).resolves.toEqual({ id: taskId, deleted: true });
    expect(repository.deleteById).toHaveBeenCalledWith(taskId);
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DESIGN_TASK_DELETED',
      entityId: taskId,
    }));

    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'APPROVED',
      approvedAssetId: assetId,
    });
    await expect(service.deleteTask(taskId, {
      permissions: ['DESIGN:WRITE'],
      accountId: managerId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
  });

  test('removeSubmission marks unapproved submission as removed and rejects approved removal', async () => {
    const submissionId = '660000000000000000510022';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      submissions: [{ _id: submissionId, version: 2, status: 'SUBMITTED', assetIds: [assetId] }],
    });

    await service.removeSubmission(taskId, submissionId, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    });

    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      submissions: [expect.objectContaining({
        _id: submissionId,
        version: 2,
        status: 'REMOVED',
        removedBy: accountId,
        removedAt: expect.any(Date),
      })],
    }));

    repository.findById.mockResolvedValueOnce({
      ...openTask,
      submissions: [{ _id: submissionId, version: 2, status: 'APPROVED', assetIds: [assetId] }],
    });

    await expect(service.removeSubmission(taskId, submissionId, {
      permissions: ['DESIGN:WRITE'],
      accountId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
  });

  test('scoped user cannot access another shop task', async () => {
    authPublic.canAccessScope.mockReturnValueOnce(false);

    await expect(service.getTask(taskId, { permissions: [], scopes: [] }))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test('DESIGN:WORK lists only tasks assigned to current account', async () => {
    const result = await service.listTasks({}, {
      permissions: ['DESIGN:WORK'],
      accountId,
    });

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerId: accountId,
    }));
    expect(result.pagination.total).toBe(1);
  });

  test('DESIGN:READ is not restricted by also having DESIGN:WORK', async () => {
    repository.list.mockResolvedValueOnce({
      items: [{
        ...openTask,
        assignedDesignerId: '660000000000000000519999',
      }],
      total: 1,
      page: 1,
      limit: 20,
    });

    await expect(service.listTasks({}, {
      permissions: ['DESIGN:READ', 'DESIGN:WORK'],
      accountId,
    })).resolves.toMatchObject({
      pagination: { total: 1 },
    });
  });

  test('shop-scoped DESIGN:WORK lists assigned tasks without requiring shop filter', async () => {
    await service.listTasks({}, scopedShopAuth(accountId, ['DESIGN:WORK']));

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerId: accountId,
    }));
    expect(repository.list.mock.calls.at(-1)[0]).not.toHaveProperty('shopIds');
  });

  test('shop-scoped DESIGN:REVIEW can read review queue and task detail', async () => {
    await service.listTasks({}, scopedShopAuth(accountId, ['DESIGN:REVIEW']));

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      shopIds: [shopId],
    }));

    repository.list.mockClear();
    const result = await service.getTask(taskId, scopedShopAuth(accountId, ['DESIGN:REVIEW']));

    expect(result).toMatchObject({ id: taskId, shopId });
  });

  test('listTasks applies UI filters and enriches task rows', async () => {
    productionPublic.listPsdBlockedTasksByListings.mockResolvedValueOnce([{
      listingId,
      id: '660000000000000000510010',
      orderItemId: '660000000000000000510011',
      externalOrderId: '111-7980434-4279402',
      productImageUrl: 'https://m.media-amazon.com/images/S/main-listing.png',
      blockers: ['PSD_MISSING'],
    }]);

    const result = await service.listTasks({
      sellerId: shopId,
      search: 'B0TESTASIN',
      dateFrom: '2026-07-01',
      dateTo: '2026-07-14',
      priority: 'HIGH',
      psdStatus: 'MISSING',
      sortBy: 'createdAt',
      sortOrder: 'asc',
    }, {
      permissions: ['DESIGN:READ'],
      accountId,
    });

    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      search: 'B0TESTASIN',
      priority: 'HIGH',
      psdStatus: 'MISSING',
      sortBy: 'createdAt',
      sortOrder: 'asc',
    }));
    expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([accountId]);
    expect(shopPublic.findByIds).toHaveBeenCalledWith([shopId]);
    expect(shopPublic.findById).not.toHaveBeenCalled();
    expect(mediaPublic.getAssetsByIds).toHaveBeenCalledWith([thumbnailAssetId, assetId], { summary: false });
    expect(productionPublic.listPsdBlockedTasksByListings).toHaveBeenCalledWith([listingId]);
    expect(productionPublic.listPsdBlockedTasksByListing).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({
      externalOrderId: '111-7980434-4279402',
      priority: 'HIGH',
      assignedDesigner: {
        id: accountId,
        fullName: 'Design User',
        avatarUrl: 'https://example.test/avatar.png',
      },
      shop: { id: shopId, name: 'Amazon US' },
      seller: { id: shopId, name: 'Amazon US' },
      asinType: 'NORMAL',
      listing: expect.objectContaining({
        productImageUrl: 'https://m.media-amazon.com/images/S/main-listing.png',
      }),
      latestSubmittedAsset: {
        id: assetId,
        originalFilename: 'design.psd',
        mimeType: 'image/vnd.adobe.photoshop',
        size: 2048,
        downloadUrl: `/api/media/assets/${assetId}/download`,
      },
      thumbnailAsset: {
        id: thumbnailAssetId,
        originalFilename: 'thumbnail.png',
        mimeType: 'image/png',
        size: 1024,
        downloadUrl: `/api/media/assets/${thumbnailAssetId}/download`,
      },
      hasActivePsdTask: true,
    });
    expect(Object.prototype.hasOwnProperty.call(result.items[0].latestSubmission, 'score')).toBe(false);
    expect(JSON.stringify(result)).not.toContain('localPath');
    expect(JSON.stringify(result)).not.toContain('relativeStoragePath');
    expect(JSON.stringify(result)).not.toContain('providerAssetId');
  });

  test('listTasks batches distinct shops without changing row order', async () => {
    const otherShopId = '660000000000000000510019';
    repository.list.mockResolvedValueOnce({
      items: [openTask, { ...openTask, _id: '660000000000000000510020', shopId: otherShopId }],
      total: 2,
      page: 1,
      limit: 10,
    });
    shopPublic.findByIds.mockResolvedValueOnce([
      { _id: otherShopId, name: 'Etsy US' },
      { _id: shopId, name: 'Amazon US' },
    ]);

    const result = await service.listTasks({}, { permissions: ['DESIGN:READ'], accountId });

    expect(shopPublic.findByIds).toHaveBeenCalledTimes(1);
    expect(shopPublic.findByIds).toHaveBeenCalledWith([shopId, otherShopId]);
    expect(shopPublic.findById).not.toHaveBeenCalled();
    expect(result.items.map(({ shop }) => shop.name)).toEqual(['Amazon US', 'Etsy US']);
  });

  test('table mode enriches only the visible submission and leaves full history on detail', async () => {
    const oldAsset = '660000000000000000519991';
    const removedAsset = '660000000000000000519992';
    repository.list.mockResolvedValueOnce({ items: [{ ...openTask,
      submissions: [
        { version: 1, status: 'REJECTED', assetIds: [oldAsset] },
        { version: 2, status: 'SUBMITTED', assetIds: [assetId] },
        { version: 3, status: 'REMOVED', assetIds: [removedAsset] },
      ],
    }], total: 1, page: 1, limit: 50 });
    const result = await service.listTasks({ view: 'table' }, { permissions: ['DESIGN:READ'], accountId });
    const requested = mediaPublic.getAssetsByIds.mock.calls.at(-1)[0];
    expect(requested).toContain(assetId);
    expect(requested).not.toContain(oldAsset);
    expect(requested).not.toContain(removedAsset);
    expect(result.items[0]).not.toHaveProperty('history');
    expect(result.items[0].latestSubmission.version).toBe(2);
  });

  test('workbench keeps the visible row actions and batches the shop names', async () => {
    repository.list.mockResolvedValueOnce({ items: [{ ...openTask,
      submittedAssetIds: [assetId], note: 'legacy submission', approvedAssetId: assetId, submittedBy: accountId,
    }], total: 1, page: 1, limit: 100 });
    shopPublic.findByIds.mockResolvedValueOnce([{ _id: shopId, name: 'Amazon US' }]);
    const { items: [row] } = await service.listTasks({ view: 'workbench' }, { permissions: ['DESIGN:READ'], accountId });
    expect(shopPublic.findByIds).toHaveBeenCalledWith([shopId]);
    expect(row).toMatchObject({ approvedAssetId: assetId, shop: { name: 'Amazon US' },
      latestSubmission: { note: 'legacy submission', submittedByMe: true, assets: [{ id: assetId }] } });
    expect(row).not.toHaveProperty('history');
    expect(row).not.toHaveProperty('orderContext');
    expect(row.latestSubmission).not.toHaveProperty('submittedBy');
  });

  test('PSD task without a snapshot image uses the current Catalog image', async () => {
    repository.list.mockResolvedValue({ items: [{ ...openTask, listingId, listingSnapshot: { id: listingId, productImageUrl: null } }], total: 1, page: 1, limit: 20 });
    catalogPublic.getListingsByIds.mockResolvedValue([{ _id: listingId, productImageUrl: 'https://i.etsystatic.com/123/main.jpg' }]);
    productionPublic.listPsdBlockedTasksByListing.mockResolvedValue([]);
    productionPublic.listPsdBlockedTasksByListings.mockResolvedValue([]);
    const result = await service.listTasks({}, { permissions: ['DESIGN:READ'], accountId });
    expect(result.items[0].listing.productImageUrl).toBe('https://i.etsystatic.com/123/main.jpg');
  });

  test('current Catalog image takes precedence over the task snapshot for display', async () => {
    repository.list.mockResolvedValue({ items: [{ ...openTask, listingId, listingSnapshot: { id: listingId, productImageUrl: 'https://example.test/original.jpg' } }], total: 1, page: 1, limit: 20 });
    catalogPublic.getListingsByIds.mockResolvedValue([{ _id: listingId, productImageUrl: 'https://i.etsystatic.com/123/main.jpg' }]);
    const result = await service.listTasks({}, { permissions: ['DESIGN:READ'], accountId });
    expect(result.items[0].listing.productImageUrl).toBe('https://i.etsystatic.com/123/main.jpg');
  });

  test('lists PSD score records with Auth-resolved scorer and automated fallback', async () => {
    scoreRepository.listPsdScoreRows.mockResolvedValue({
      items: [{
        _id: '660000000000000000510024',
        task: openTask,
        submissionId: '660000000000000000510022',
        submissionVersion: 2,
        assetId,
        designerId: accountId,
        designerName: 'Design User',
        finalPoints: 3,
        scoreLevel: 'STANDARD',
        status: 'ACTIVE',
        scoredBy: accountId,
      }, {
        _id: '660000000000000000510025',
        task: openTask,
        submissionId: '660000000000000000510023',
        submissionVersion: 3,
        assetId,
        designerId: accountId,
        designerName: 'Design User',
        finalPoints: 3,
        scoreLevel: 'STANDARD',
        status: 'ACTIVE',
        scoredBy: null,
      }],
      total: 2,
      page: 1,
      limit: 20,
    });
    mediaPublic.getAssetsByIds.mockResolvedValue([{
      _id: assetId,
      originalFilename: 'master.psd',
      mimeType: 'application/octet-stream',
      size: 1024,
      relativeStoragePath: 'private/master.psd',
    }]);

    const result = await service.listSubmissionScores({}, {
      permissions: ['DESIGN:READ'],
      accountId,
    });

    expect(scoreRepository.listPsdScoreRows).toHaveBeenCalledWith(
      expect.objectContaining({ taskType: 'PSD_TEMPLATE' }),
    );
    expect(result.items[0].file).toEqual(
      expect.objectContaining({ originalFilename: 'master.psd', size: 1024 }),
    );
    expect(result.items.map((item) => item.score.scorer)).toEqual([
      { id: accountId, name: 'Design User' },
      { id: null, name: 'Automated' },
    ]);
    expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([accountId]);
    expect(JSON.stringify(result)).not.toContain('relativeStoragePath');
  });

  test('lists PSD file links through scoped shops and maps only PSD task rows', async () => {
    const submissionId = '660000000000000000510022';
    repository.listTaskFileLinks.mockResolvedValue({
      items: [{
        ...openTask,
        fileLinks: {
          assetId,
          role: 'SUBMISSION',
          submissionId,
          version: 2,
          linkedAt: new Date('2026-07-11T00:00:00.000Z'),
        },
        assignedDesignerId: accountId,
      }],
      total: 1,
      page: 1,
      limit: 20,
    });

    const result = await service.listPsdFiles(
      { search: ' master ', designerId: accountId },
      scopedShopAuth(accountId, ['DESIGN:READ']),
    );

    expect(mediaPublic.findAssetIdsByOriginalFilename).toHaveBeenCalledWith('master', 5001);
    expect(repository.listTaskFileLinks).toHaveBeenCalledWith(expect.objectContaining({
      assignedDesignerId: accountId,
      matchingAssetIds: [],
      shopIds: [shopId],
      taskType: 'PSD_TEMPLATE',
    }));
    expect(result.items).toEqual([
      expect.objectContaining({
        rowKey: `${assetId}:${taskId}:SUBMISSION:${submissionId}`,
        linkedAt: new Date('2026-07-11T00:00:00.000Z'),
        asset: expect.objectContaining({
          createdAt: new Date('2026-07-10T00:00:00.000Z'),
          downloadUrl: `/api/media/assets/${assetId}/download`,
        }),
        designer: { id: accountId, name: 'Design User' },
        task: expect.objectContaining({ taskType: 'PSD_TEMPLATE' }),
      }),
    ]);
    expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([accountId]);
    expect(result.items.every((row) => row.task.taskType === 'PSD_TEMPLATE')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('relativeStoragePath');
  });

  test('file reports cannot expand a PSD requester scope to Idea tasks', async () => {
    const auth = { accountId, permissions: ['DESIGN:PSD_REQUEST'] };
    await expect(service.listDesignFiles({ taskType: 'IDEA' }, auth))
      .resolves.toMatchObject({ items: [], total: 0 });
    const exportResult = await service.exportDesignFilesCsv({ taskType: 'IDEA' }, auth);
    expect(exportResult.content.split('\r\n')).toEqual(expect.arrayContaining(['Total file links,0', 'Total PSD files,0']));
    expect(repository.listTaskFileLinks).not.toHaveBeenCalled();
  });

  test('file CSV counts a PSD once even when it is linked to two tasks', async () => {
    const pngAssetId = '660000000000000000510028';
    const secondTaskId = '660000000000000000510029';
    repository.listTaskFileLinks.mockResolvedValueOnce({
      items: [
        { ...openTask, fileLinks: { assetId, role: 'SUBMISSION' } },
        { ...openTask, _id: secondTaskId, fileLinks: { assetId, role: 'APPROVED_PSD' } },
        { ...openTask, _id: secondTaskId, fileLinks: { assetId: pngAssetId, role: 'SUBMISSION' } },
      ],
    });
    mediaPublic.getAssetsByIds.mockResolvedValueOnce([
      { _id: assetId, originalFilename: 'master.PSD', mimeType: 'application/octet-stream' },
      { _id: pngAssetId, originalFilename: 'preview.png', mimeType: 'image/png' },
    ]);

    const report = await service.exportDesignFilesCsv({ taskType: 'PSD_TEMPLATE' }, scopedShopAuth(accountId, ['DESIGN:READ']));

    expect(report.content.split('\r\n')).toEqual(expect.arrayContaining([
      'Total files,2', 'Total PSD files,1', 'Total file links,3', 'Total design tasks,2',
      'SUBMISSION,2,2', 'APPROVED_PSD,1,1',
    ]));
  });

  test('listTasks filters by external order id through production readiness', async () => {
    productionPublic.listPsdBlockedTasksByExternalOrderId.mockResolvedValueOnce([{
      id: '660000000000000000510010',
      listingId,
      orderItemId: '660000000000000000510011',
      externalOrderId: '111-7980434-4279402',
      productImageUrl: 'https://m.media-amazon.com/images/S/main-listing.png',
      blockers: ['PSD_MISSING'],
    }]);

    await service.listTasks({ orderId: '111-7980434-4279402' }, {
      permissions: ['DESIGN:READ'],
      accountId,
    });

    expect(productionPublic.listPsdBlockedTasksByExternalOrderId)
      .toHaveBeenCalledWith('111-7980434-4279402');
    expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({
      listingIds: [listingId],
    }));
  });

  test('getTask returns submission history with synthetic fallback for old submitted tasks', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
      submittedBy: accountId,
      submittedAt: new Date('2026-07-10T00:00:00.000Z'),
    });

    const result = await service.getTask(taskId, {
      permissions: ['DESIGN:READ'],
      accountId,
    });

    expect(result).toMatchObject({
      submissionCount: 1,
      latestSubmission: {
        version: 1,
        status: 'SUBMITTED',
        assetIds: [assetId],
        assets: [expect.objectContaining({
          id: assetId,
          originalFilename: 'design.psd',
          downloadUrl: `/api/media/assets/${assetId}/download`,
        })],
      },
      submissions: [{
        version: 1,
        status: 'SUBMITTED',
        assetIds: [assetId],
        score: null,
      }],
    });
    expect(result.latestSubmission).toHaveProperty('score', null);
  });

  test('loads submission scores for detail responses but not task lists', async () => {
    const submissionId = '660000000000000000510022';
    const taskWithSubmission = {
      ...openTask,
      status: 'APPROVED',
      submissions: [{ _id: submissionId, version: 1, status: 'APPROVED', assetIds: [assetId], submittedBy: accountId }],
    };
    repository.findById.mockResolvedValue(taskWithSubmission);

    await service.listTasks({}, { permissions: ['DESIGN:READ'], accountId });
    expect(scoreRepository.findBySubmissionIds).not.toHaveBeenCalled();

    await service.getTask(taskId, { permissions: ['DESIGN:READ'], accountId });
    expect(scoreRepository.findBySubmissionIds).toHaveBeenCalledWith([submissionId]);

    scoreRepository.findBySubmissionIds.mockClear();
    await service.listSubmissions(taskId, { permissions: ['DESIGN:READ'], accountId });
    expect(scoreRepository.findBySubmissionIds).toHaveBeenCalledWith([submissionId]);
  });

  test('submission detail maps the score to its matching submission id', async () => {
    const firstSubmissionId = '660000000000000000510022';
    const secondSubmissionId = '660000000000000000510023';
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'APPROVED',
      submissions: [
        { _id: firstSubmissionId, version: 1, status: 'REJECTED', assetIds: [assetId], submittedBy: accountId },
        { _id: secondSubmissionId, version: 2, status: 'APPROVED', assetIds: [assetId], submittedBy: accountId },
      ],
    });
    scoreRepository.findBySubmissionIds.mockResolvedValueOnce([{
      _id: '660000000000000000510024',
      taskId,
      submissionId: secondSubmissionId,
      taskType: 'PSD_TEMPLATE',
      submissionVersion: 2,
      designerId: accountId,
      finalPoints: 15,
      scoreLevel: 'HARD',
      status: 'ACTIVE',
    }]);

    const result = await service.getTask(taskId, { permissions: ['DESIGN:READ'], accountId });

    expect(result.submissions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: firstSubmissionId, score: null }),
      expect.objectContaining({
        id: secondSubmissionId,
        score: expect.objectContaining({ finalPoints: 15, scoreLevel: 'HARD' }),
      }),
    ]));
  });

  test('getAssignees returns assignable account ids with active task counts', async () => {
    const result = await service.getAssignees({ taskType: 'PSD_TEMPLATE' }, {
      permissions: ['DESIGN:READ'],
    });

    expect(hrPublic.listAssignableProfiles).toHaveBeenCalledWith(expect.objectContaining({
      limit: 100,
      teamIds: [designTeamId],
    }));
    expect(repository.countActiveByDesigner).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'PSD_TEMPLATE',
    }));
    expect(result.items).toEqual([{
      id: accountId,
      fullName: 'Design User',
      avatarUrl: 'https://example.test/avatar.png',
      activeTaskCount: 3,
    }]);
  });

  test('assignTask rejects accounts outside Design Team assignable profiles', async () => {
    repository.findById.mockResolvedValue(openTask);
    hrPublic.listAssignableProfiles.mockResolvedValue([]);

    await expect(service.assignTask(taskId, { assignedDesignerId: accountId }, {
      permissions: ['DESIGN:WRITE'],
      scopes: [],
    })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Assigned designer is not eligible for design tasks',
    });

    expect(repository.updateById).not.toHaveBeenCalled();
    expect(hrPublic.listAssignableProfiles).toHaveBeenCalledWith(expect.objectContaining({
      accountIds: [accountId],
      teamIds: [designTeamId],
    }));
  });

  test('DESIGN:WORK cannot read or submit another designer task', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'IN_PROGRESS',
      assignedDesignerId: '660000000000000000519999',
    });

    await expect(service.getTask(taskId, {
      permissions: ['DESIGN:WORK'],
      accountId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });

    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'IN_PROGRESS',
      assignedDesignerId: '660000000000000000519999',
    });
    await expect(service.submitTask(taskId, {
      submittedAssetIds: [assetId],
    }, {
      permissions: ['DESIGN:WORK'],
      accountId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test('DESIGN:REVIEW can approve submitted task without DESIGN:WRITE', async () => {
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      status: 'SUBMITTED',
      submittedAssetIds: [assetId],
    });

    const result = await service.approveTask(taskId, { approvedAssetId: assetId }, {
      permissions: ['DESIGN:REVIEW'],
      accountId,
    });

    expect(result.status).toBe('APPROVED');
  });

  test('workload uses own-task filter for DESIGN:WORK', async () => {
    const result = await service.getWorkload({ taskType: 'PSD_TEMPLATE' }, {
      permissions: ['DESIGN:WORK'],
      accountId,
    });

    expect(repository.getWorkload).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'PSD_TEMPLATE',
      assignedDesignerId: accountId,
    }));
    expect(result.byDesigner).toHaveLength(1);
  });

  test('cancelAutoRequestedPsdTasksForListing cancels matching tasks under system context', async () => {
    const targetListingId = '660000000000000000000801';
    repository.findCancelableAutoRequestedPsdTasksByListing.mockResolvedValue([
      { ...openTask, _id: taskId, listingId: targetListingId, status: 'REQUESTED', orderId: 'order-1' },
    ]);
    repository.findById.mockResolvedValueOnce({
      ...openTask,
      _id: taskId,
      listingId: targetListingId,
      status: 'REQUESTED',
      orderId: 'order-1',
    });

    const cancelled = await service.cancelAutoRequestedPsdTasksForListing(
      targetListingId,
      { cancelReason: 'Associated order item cancelled' },
      { accountId },
    );

    expect(repository.findCancelableAutoRequestedPsdTasksByListing).toHaveBeenCalledWith(targetListingId);
    expect(repository.updateById).toHaveBeenCalledWith(taskId, expect.objectContaining({
      status: 'CANCELLED',
      cancelledBy: accountId,
      note: 'Associated order item cancelled',
    }));
    expect(cancelled).toHaveLength(1);
  });

  test('cancelAutoRequestedPsdTasksForListing returns empty array when no candidates match', async () => {
    repository.findCancelableAutoRequestedPsdTasksByListing.mockResolvedValue([]);

    const cancelled = await service.cancelAutoRequestedPsdTasksForListing('660000000000000000000802');

    expect(cancelled).toEqual([]);
    expect(repository.updateById).not.toHaveBeenCalled();
  });
});
