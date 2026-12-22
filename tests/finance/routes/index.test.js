const http = require('http');
const express = require('express');
const financeRouter = require('../../../src/modules/finance/routes');
const errorHandler = require('../../../src/middlewares/errorHandler');
const requestContext = require('../../../src/middlewares/requestContext');
const service = require('../../../src/modules/finance/services/financeSnapshot.service');
const importService = require('../../../src/modules/finance/services/financeImport.service');
const settlementService = require('../../../src/modules/finance/services/financeSettlement.service');
const cashFlowService = require('../../../src/modules/finance/services/financeCashFlow.service');
const conflicts = require('../../../src/modules/finance/services/financeRefundConflict.service');
jest.mock('../../../src/modules/finance/services/financeRefundConflict.service');
const forecastService = require('../../../src/modules/finance/services/financeForecast.service');

jest.mock('../../../src/modules/finance/services/financeSnapshot.service');
jest.mock('../../../src/modules/finance/services/financeImport.service');
jest.mock('../../../src/modules/finance/services/financeSettlement.service');
jest.mock('../../../src/modules/finance/services/financeCashFlow.service');
jest.mock('../../../src/modules/finance/services/financeForecast.service');

jest.mock('../../../src/modules/auth/public', () => {
  const AppError = require('../../../src/shared/errors/appError');
  const httpStatus = require('../../../src/shared/constants/httpStatus');
  const errorCodes = require('../../../src/shared/constants/errorCodes');

  return {
    authenticate: (req, res, next) => {
      req.auth = req.headers['x-auth-context']
        ? JSON.parse(req.headers['x-auth-context'])
        : { permissions: [] };
      next();
    },
    authorizeAnyPermission: (...permissions) => (req, res, next) => {
      if (permissions.some((permission) => (req.auth.permissions || []).includes(permission))) return next();
      return next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
    },
  };
});

function createServer() {
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use(financeRouter);
  app.use(errorHandler);
  return http.createServer(app);
}

function request(server, {
  method, path, headers = {}, body, rawBody,
}) {
  return new Promise((resolve, reject) => {
    server.listen(0, () => {
      const payload = rawBody || (body ? JSON.stringify(body) : undefined);
      const req = http.request({
        method,
        port: server.address().port,
        path,
        headers: {
          ...(payload && body ? { 'Content-Type': 'application/json' } : {}),
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (res) => {
        let responseBody = '';
        res.on('data', (chunk) => { responseBody += chunk; });
        res.on('end', () => server.close(() => resolve({
          statusCode: res.statusCode,
          body: responseBody ? JSON.parse(responseBody) : null,
        })));
      });
      req.on('error', (error) => server.close(() => reject(error)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('finance routes', () => {
  const orderId = '660000000000000000140001';
  const orderItemId = '660000000000000000140002';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('refund decisions require write access, a reason and distinct item IDs, and discard supplied money', async () => {
    const body = { shopId: orderId, marketplaceCode: 'US', batchId: orderId, conflictId: 'a'.repeat(64),
      revision: 0, decision: 'DUPLICATE', itemIds: [orderItemId], note: 'Checked' };
    const send = (extra, permission = 'FINANCE:WRITE') => request(createServer(), {
      method: 'POST', path: '/refund-conflicts/resolve', body: { ...body, ...extra },
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [permission] }) },
    });
    expect((await send({}, 'FINANCE:READ')).statusCode).toBe(403);
    expect((await send({ note: '  ' })).statusCode).toBe(400);
    expect((await send({ itemIds: [orderItemId, orderItemId] })).statusCode).toBe(400);
    expect((await send({ decision: 'PENDING' })).statusCode).toBe(400);
    expect((await send({ net: 99999 })).statusCode).toBe(200);
    expect(conflicts.resolve).toHaveBeenCalledTimes(1);
    expect(conflicts.resolve).toHaveBeenCalledWith(body, expect.objectContaining({ permissions: ['FINANCE:WRITE'] }));
  });

  test('GET /cash-flow requires FINANCE:READ and reaches the service with validated query', async () => {
    cashFlowService.getCashFlow.mockResolvedValue({
      summaryByCurrency: [],
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
    });

    const forbidden = await request(createServer(), { method: 'GET', path: '/cash-flow' });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/cash-flow?status=UNLINKED&page=2&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(cashFlowService.getCashFlow).toHaveBeenCalledWith(
      { status: 'UNLINKED', page: 2, limit: 20 },
      expect.objectContaining({ permissions: ['FINANCE:READ'], source: 'HTTP' }),
    );
  });

  test('GET /cash-flow/forecast scopes and validates drill-down queries independently of posted dates', async () => {
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) };
    const get = (params, auth) => request(createServer(), {
      method: 'GET', path: `/cash-flow/forecast?${params}`, headers: auth,
    });
    expect((await get('')).statusCode).toBe(403);
    for (const params of ['bucket=ALL', 'timeZone=UTC', 'reason=bogus', 'limit=101', 'shopId=bad', 'releaseDate=2026-02-30']) {
      expect((await get(params, headers)).statusCode).toBe(400);
    }
    expect(forecastService.getForecast).not.toHaveBeenCalled();
    forecastService.getForecast.mockResolvedValue({ items: [] });
    const res = await get('releaseDate=2026-12-20&limit=1&dateFrom=2026-12-18&shopIds=bad&currency=usd', headers);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.items).toEqual([]);
    expect(forecastService.getForecast).toHaveBeenCalledWith(
      { releaseDate: '2026-12-20', limit: 1, currency: 'USD' },
      expect.objectContaining({ permissions: ['FINANCE:READ'] }),
    );
  });

  test('GET /snapshots requires FINANCE:READ and validates query', async () => {
    service.listSnapshots.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/snapshots',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: `/snapshots?orderId=${orderId}&snapshotStatus=estimated&page=1&limit=20`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.listSnapshots).toHaveBeenCalledWith({
      orderId,
      snapshotStatus: 'ESTIMATED',
      page: 1,
      limit: 20,
    }, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }));
  });

  test('GET /filter-options requires FINANCE:READ', async () => {
    service.listFilterOptions.mockResolvedValue({ channels: ['AMAZON'] });

    const response = await request(createServer(), {
      method: 'GET',
      path: '/filter-options',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(service.listFilterOptions).toHaveBeenCalledWith(expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
    }));
  });

  test('POST recalculate requires FINANCE:WRITE', async () => {
    service.recalculateOrderItem.mockResolvedValue({ orderItemId, snapshotStatus: 'ESTIMATED' });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/order-items/${orderItemId}/recalculate`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/order-items/${orderItemId}/recalculate`,
      headers: {
        'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }),
        'X-Request-Id': 'x'.repeat(201),
        'User-Agent': 'u'.repeat(600),
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.recalculateOrderItem).toHaveBeenCalledWith(orderItemId, {
      permissions: ['FINANCE:WRITE'],
    }, {
      requestId: expect.any(String), ipAddress: '::1', userAgent: 'u'.repeat(500),
    });
    const forwarded = service.recalculateOrderItem.mock.calls[0][2];
    expect(forwarded.requestId).not.toBe('x'.repeat(201));
    expect(forwarded.requestId.length).toBeLessThanOrEqual(200);
  });

  test('POST recalculate order requires FINANCE:WRITE', async () => {
    service.recalculateOrder.mockResolvedValue({
      orderId,
      itemCount: 2,
      recalculatedCount: 2,
      missingCostCount: 0,
      summary: { revenueAmount: 1000, baseCostAmount: 400, grossProfitAmount: 500 },
    });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/orders/${orderId}/recalculate`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/orders/${orderId}/recalculate`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.recalculateOrder).toHaveBeenCalledWith(orderId, {
      permissions: ['FINANCE:WRITE'],
    }, {
      requestId: expect.any(String), ipAddress: '::1', userAgent: null,
    });
  });

  test('POST recalculate order rejects invalid order id', async () => {
    const response = await request(createServer(), {
      method: 'POST',
      path: '/orders/not-an-object-id/recalculate',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) },
    });

    expect(response.statusCode).toBe(400);
    expect(service.recalculateOrder).not.toHaveBeenCalled();
  });

  test('GET snapshot by order item and order summary use read permission', async () => {
    service.getSnapshotByOrderItem.mockResolvedValue({ orderItemId });
    service.getOrderSummary.mockResolvedValue({ orderId, itemCount: 1 });

    const snapshot = await request(createServer(), {
      method: 'GET',
      path: `/order-items/${orderItemId}/snapshot`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    const summary = await request(createServer(), {
      method: 'GET',
      path: `/orders/${orderId}/summary`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });

    expect(snapshot.statusCode).toBe(200);
    expect(summary.statusCode).toBe(200);
    expect(service.getSnapshotByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }));
    expect(service.getOrderSummary).toHaveBeenCalledWith(orderId, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }), {});
  });

  test('POST import transactions requires FINANCE:WRITE and accepts multipart file', async () => {
    importService.importTransactionsFromFile.mockResolvedValue({
      dryRun: true,
      processedRows: 1,
      validRows: 1,
      skippedRows: 0,
      upserted: {},
      unlinkedRows: 0,
      errors: [],
    });
    const shopId = '660000000000000000140003';
    const boundary = '----financetest';
    const rawBody = Buffer.from([
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="transaction.csv"',
      'Content-Type: text/csv',
      '',
      '"date/time","settlement id","type","order id","sku","selling fees"',
      '"Apr 15, 2026 3:48:00 AM PDT","262","Order","114-1","SKU-1","-3.25"',
      `--${boundary}--`,
      '',
    ].join('\r\n'));

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/imports/transactions?shopId=${shopId}&salesChannelCode=AMAZON&marketplaceCode=AMAZON_US`,
      headers: {
        'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      rawBody,
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/imports/transactions?shopId=${shopId}&salesChannelCode=AMAZON&marketplaceCode=AMAZON_US&dryRun=true`,
      headers: {
        'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      rawBody,
    });
    expect(allowed.statusCode).toBe(200);
    expect(importService.importTransactionsFromFile).toHaveBeenCalledWith(expect.objectContaining({
      path: expect.stringMatching(/transaction|lng-finance-imports/),
      originalname: 'transaction.csv',
      mimetype: 'text/csv',
    }), {
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      dryRun: true,
      sourceRef: 'transaction.csv',
    }, { permissions: ['FINANCE:WRITE'] }, {
      requestId: expect.any(String), ipAddress: '::1', userAgent: null,
    });
  });

  test('POST import transactions rejects unsupported file extensions', async () => {
    const boundary = '----financeinvalidfile';
    const rawBody = Buffer.from([
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="payload.exe"',
      'Content-Type: application/octet-stream',
      '',
      'not finance data',
      `--${boundary}--`,
      '',
    ].join('\r\n'));

    const response = await request(createServer(), {
      method: 'POST',
      path: '/imports/transactions?shopId=660000000000000000140003&salesChannelCode=AMAZON&marketplaceCode=AMAZON_US',
      headers: {
        'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      rawBody,
    });

    expect(response.statusCode).toBe(400);
    expect(importService.importTransactionsFromFile).not.toHaveBeenCalled();
  });

  test('POST import transactions returns 202 for an idempotent queued import', async () => {
    importService.importTransactionsFromFile.mockResolvedValue({
      importBatchId: '660000000000000000140011', status: 'QUEUED',
    });
    const boundary = '----financeasync';
    const rawBody = Buffer.from([
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="transaction.csv"',
      'Content-Type: text/csv',
      '',
      'date/time,total',
      '"Apr 15, 2026 3:48:00 AM PDT",48.03',
      `--${boundary}--`,
      '',
    ].join('\r\n'));

    const response = await request(createServer(), {
      method: 'POST',
      path: '/imports/transactions?shopId=660000000000000000140003&salesChannelCode=AMAZON&marketplaceCode=AMAZON_US',
      headers: {
        'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }),
        'Idempotency-Key': 'sha256:transaction-key',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      rawBody,
    });

    expect(response.statusCode).toBe(202);
    expect(importService.importTransactionsFromFile).toHaveBeenCalledWith(
      expect.objectContaining({ originalname: 'transaction.csv' }),
      expect.objectContaining({ shopId: '660000000000000000140003' }),
      { permissions: ['FINANCE:WRITE'] },
      expect.any(Object),
      { async: true, idempotencyKey: 'sha256:transaction-key' },
    );
  });

  test('GET import batches requires FINANCE:READ and forwards validated pagination filters', async () => {
    importService.listImportBatches.mockResolvedValue({
      items: [], total: 0, page: 2, limit: 10,
    });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/import-batches',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/import-batches?sourceType=ads&status=completed&page=2&limit=10',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body.data).toEqual({
      items: [], total: 0, page: 2, limit: 10,
    });
    expect(importService.listImportBatches).toHaveBeenCalledWith({
      sourceType: 'ADS', status: 'COMPLETED', page: 2, limit: 10,
    }, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }));
  });

  test('POST open statement accepts cents and passes only validated values and trusted auth', async () => {
    const body = { startDate: '2024-12-20', observedAt: '2024-12-21T12:00:00Z', currency: 'USD',
      beginningBalance: 0, sales: 204370, refunds: -1618, expenses: -71352, others: 0, payout: 131400 };
    const auth = { tokenType: 'EXTENSION', permissions: ['FINANCE:WRITE'], scopes: [{ scopeType: 'shop', scopeId: orderId }] };
    const send = (extra, context = auth) => request(createServer(), {
      method: 'POST', path: '/imports/settlements/open', body: { ...body, ...extra },
      headers: { 'X-Auth-Context': JSON.stringify(context) },
    });
    settlementService.saveOpenStatement.mockResolvedValue({ updated: true });
    expect((await send({}, { permissions: ['FINANCE:READ'] })).statusCode).toBe(403);
    expect((await send({ payout: 131401 })).statusCode).toBe(400);
    expect((await send({ sales: '204370' })).statusCode).toBe(400);
    expect((await send({ shopId: orderItemId, raw: 'ignored' })).statusCode).toBe(200);
    expect(settlementService.saveOpenStatement).toHaveBeenCalledTimes(1);
    expect(settlementService.saveOpenStatement).toHaveBeenCalledWith({ ...body, observedAt: new Date(body.observedAt) }, auth);
  });

  test('GET settlements requires FINANCE:READ and returns cash-flow summaries', async () => {
    settlementService.listSettlements.mockResolvedValue({
      items: [{ id: '660000000000000000140010', settlementId: 'S-1' }],
      total: 1,
      page: 1,
      limit: 20,
      summaryByCurrency: [],
    });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/settlements',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/settlements?dateFrom=2026-09-01&dateTo=2026-09-30&page=1&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(settlementService.listSettlements).toHaveBeenCalledWith({
      dateFrom: new Date('2026-09-01'),
      dateTo: new Date('2026-09-30'),
      page: 1,
      limit: 20,
    }, { permissions: ['FINANCE:READ'] });
  });

  test.each(['PERIOD_END', 'DEPOSIT'])('accepts %s as a settlement date basis', async dateBasis => {
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) };
    const response = await request(createServer(), { method: 'GET', path: '/settlements?dateBasis=' + dateBasis, headers });
    expect(response.statusCode).toBe(200);
    expect(settlementService.listSettlements).toHaveBeenCalledWith({ dateBasis }, { permissions: ['FINANCE:READ'] });
  });

  test('GET settlement detail returns ledger movement', async () => {
    const settlementId = '660000000000000000140010';
    settlementService.getSettlement.mockResolvedValue({
      settlement: { id: settlementId, settlementId: 'S-1' },
      ledger: { items: [], total: 0, page: 1, limit: 20, summary: {} },
    });

    const response = await request(createServer(), {
      method: 'GET',
      path: `/settlements/${settlementId}`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(settlementService.getSettlement).toHaveBeenCalledWith(
      settlementId,
      {},
      { permissions: ['FINANCE:READ'] },
    );
  });

  test('POST settlement reconciliation requires FINANCE:WRITE and validates a review note', async () => {
    const settlementId = '660000000000000000140010';
    settlementService.reconcileSettlement.mockResolvedValue({
      settlement: { id: settlementId, reconciliation: { status: 'NEEDS_REVIEW', note: 'Ledger amount differs' } },
      ledger: { items: [], total: 0, page: 1, limit: 20, summary: {} },
    });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/settlements/${settlementId}/reconcile`,
      body: { status: 'NEEDS_REVIEW', note: 'Ledger amount differs' },
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const invalid = await request(createServer(), {
      method: 'POST',
      path: `/settlements/${settlementId}/reconcile`,
      body: { status: 'NEEDS_REVIEW' },
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) },
    });
    expect(invalid.statusCode).toBe(400);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/settlements/${settlementId}/reconcile`,
      body: { status: 'NEEDS_REVIEW', note: 'Ledger amount differs' },
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(settlementService.reconcileSettlement).toHaveBeenCalledWith(
      settlementId,
      { status: 'NEEDS_REVIEW', note: 'Ledger amount differs' },
      expect.objectContaining({ permissions: ['FINANCE:WRITE'] }),
      expect.any(Object),
    );
  });

  test('GET order reconciliation validates filters and forwards finance read scope', async () => {
    const id = '660000000000000000140010';
    const path = `/settlements/${id}/order-reconciliation`;
    const auth = { permissions: ['FINANCE:READ'] };
    const headers = { 'X-Auth-Context': JSON.stringify(auth) };
    settlementService.getSettlementOrderReconciliation.mockResolvedValue({
      items: [], pagination: { total: 0, page: 1, limit: 10 }, counts: { MATCHED: 0, NEEDS_REVIEW: 0, WAITING_TRANSACTION: 0 },
    });
    expect((await request(createServer(), { method: 'GET', path })).statusCode).toBe(403);
    expect((await request(createServer(), { method: 'GET', path: `${path}?status=UNKNOWN`, headers })).statusCode).toBe(400);
    expect((await request(createServer(), { method: 'GET', path: `${path}?status=NEEDS_REVIEW&limit=10`, headers })).statusCode).toBe(200);
    expect(settlementService.getSettlementOrderReconciliation).toHaveBeenCalledWith(
      id, { status: 'NEEDS_REVIEW', limit: 10 }, auth,
    );
  });

  test('GET import batch detail requires FINANCE:READ', async () => {
    const batchId = '660000000000000000140004';
    importService.getImportBatch.mockResolvedValue({ id: batchId, status: 'COMPLETED' });

    const response = await request(createServer(), {
      method: 'GET',
      path: `/import-batches/${batchId}`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(importService.getImportBatch).toHaveBeenCalledWith(batchId, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }));
  });

  test('POST import batch reprocess requires FINANCE:WRITE', async () => {
    const batchId = '660000000000000000140005';
    importService.retryImportBatch.mockResolvedValue({ id: '660000000000000000140006', status: 'COMPLETED' });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/import-batches/${batchId}/reprocess`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/import-batches/${batchId}/reprocess`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(importService.retryImportBatch).toHaveBeenCalledWith(
      batchId,
      { permissions: ['FINANCE:WRITE'] },
      { requestId: expect.any(String), ipAddress: '::1', userAgent: null },
    );
  });

  test('GET imported data validates source type and returns paginated source rows', async () => {
    importService.listImportedData.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });

    const invalid = await request(createServer(), {
      method: 'GET',
      path: '/imported-data/invalid',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(invalid.statusCode).toBe(400);
    expect(importService.listImportedData).not.toHaveBeenCalled();

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/imported-data/transactions?shopId=660000000000000000140003&importBatchId=660000000000000000140011&transactionType=Order&transactionStatus=Released&externalOrderId=114-123&page=1&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body.data).toEqual({
      items: [], total: 0, page: 1, limit: 20,
    });
    expect(importService.listImportedData).toHaveBeenCalledWith('transactions', {
      shopId: '660000000000000000140003', importBatchId: '660000000000000000140011', transactionType: 'Order', transactionStatus: 'Released', externalOrderId: '114-123', page: 1, limit: 20,
    }, expect.objectContaining({
      permissions: ['FINANCE:READ'], source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: expect.any(String), ipAddress: '::1' }),
    }));
  });

  test('GET import batch and source data routes accept FINANCE:WRITE', async () => {
    importService.listImportBatches.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });
    importService.listImportedData.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['FINANCE:WRITE'] }) };

    const batches = await request(createServer(), {
      method: 'GET', path: '/import-batches', headers,
    });
    const sourceData = await request(createServer(), {
      method: 'GET', path: '/imported-data/ads', headers,
    });

    expect(batches.statusCode).toBe(200);
    expect(sourceData.statusCode).toBe(200);
  });
});
