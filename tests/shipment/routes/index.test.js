const http = require('http');
const express = require('express');
const shipmentRouter = require('../../../src/modules/shipment/routes');
const errorHandler = require('../../../src/middlewares/errorHandler');
const service = require('../../../src/modules/shipment/services/shipment.service');
const webhookService = require('../../../src/modules/shipment/services/shipmentWebhook.service');
const trackingSyncConfigService = require('../../../src/modules/shipment/services/trackingSyncConfig.service');
const trackingScheduler = require('../../../src/modules/shipment/services/vendorTrackingRecheckScheduler.service');

jest.mock('../../../src/modules/shipment/services/shipment.service');
jest.mock('../../../src/modules/shipment/services/shipmentWebhook.service');
jest.mock('../../../src/modules/shipment/services/trackingSyncConfig.service');
jest.mock('../../../src/modules/shipment/services/vendorTrackingRecheckScheduler.service');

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
      const grantedPermissions = [
        ...(req.auth.permissions || []),
        ...(req.auth.scopes || []).flatMap((scope) => scope.permissions || []),
      ];
      if (permissions.some((permission) => grantedPermissions.includes(permission))) return next();
      return next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
    },
  };
});

function createServer() {
  const app = express();
  app.use(express.json());
  app.use(shipmentRouter);
  app.use(errorHandler);
  return http.createServer(app);
}

function request(server, {
  method, path, headers = {}, body,
}) {
  return new Promise((resolve, reject) => {
    server.listen(0, () => {
      const payload = body ? JSON.stringify(body) : undefined;
      const req = http.request({
        method,
        port: server.address().port,
        path,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (res) => {
        let responseBody = '';
        res.on('data', (chunk) => { responseBody += chunk; });
        res.on('end', () => server.close(() => resolve({
          statusCode: res.statusCode,
          body: responseBody && res.headers['content-type']?.includes('application/json')
            ? JSON.parse(responseBody)
            : responseBody || null,
        })));
      });
      req.on('error', (error) => server.close(() => reject(error)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('shipment routes', () => {
  const shipmentId = '660000000000000000130001';
  const vendorSubmissionId = '660000000000000000130002';
  const orderItemId = '660000000000000000130004';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('manual endpoints require write, validate size and version, and strip untrusted fields', async () => {
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) };
    const patch = { method: 'PATCH', path: `/${shipmentId}/manual-tracking` };
    const options = { method: 'GET', path: '/manual-tracking/options' };
    const preview = { method: 'POST', path: '/manual-tracking/preview' };
    const xlsx = { method: 'POST', path: '/manual-tracking/xlsx' };
    for (const entry of [options, preview, patch, xlsx]) {
      expect((await request(createServer(), entry)).statusCode).toBe(403);
    }
    const result = await request(createServer(), { ...options, headers });
    expect(result.body.data.services['UPS Ground']).toBe('UPS');
    expect((await request(createServer(), { ...xlsx, headers })).statusCode).toBe(400);
    const row = { trackingNumber: '123456789', carrier: 'UPS', vendorShipMethod: 'UPS Ground' };
    const invalid = await request(createServer(), { ...preview, headers, body: { rows: Array(101).fill(row) } });
    expect(invalid.statusCode).toBe(400);
    expect((await request(createServer(), { ...patch, headers, body: row })).statusCode).toBe(400);
    service.previewManualTracking.mockResolvedValue({ items: [] });
    expect((await request(createServer(), { ...preview, headers, body: { rows: [{ ...row, shipDate: '' }] } })).statusCode).toBe(200);
    service.updateManualTracking.mockResolvedValue({ id: shipmentId });
    const body = { ...row, expectedUpdatedAt: '2025-04-23T17:30:00Z', status: 'SHIPPED', reportedShippedAt: '2020-01-01' };
    expect((await request(createServer(), { ...patch, headers, body })).statusCode).toBe(200);
    expect(service.updateManualTracking).toHaveBeenCalledWith(shipmentId,
      { ...row, expectedUpdatedAt: new Date(body.expectedUpdatedAt), replace: false }, expect.objectContaining({ source: 'HTTP' }));
  });

  test('confirmed tracking corrections require explicit consent, date and a trimmed reason on PATCH only', async () => {
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) };
    const patch = { method: 'PATCH', path: `/${shipmentId}/manual-tracking`, headers };
    const body = {
      trackingNumber: '1Z1234567891', carrier: 'UPS', vendorShipMethod: 'UPS Ground', shipDate: '2025-10-02',
      expectedUpdatedAt: '2025-10-02T17:30:00Z', replace: true, reopenConfirmed: true, note: '  Wrong label  ',
    };
    for (const change of [{ replace: false }, { replace: undefined }, { reopenConfirmed: 'true' },
      { note: '  ' }, { note: null }, { note: undefined }, { shipDate: '' }, { shipDate: undefined }]) {
      expect((await request(createServer(), { ...patch, body: { ...body, ...change } })).statusCode).toBe(400);
    }
    expect(service.updateManualTracking).not.toHaveBeenCalled();
    service.updateManualTracking.mockResolvedValue({ id: shipmentId });
    expect((await request(createServer(), { ...patch, body })).statusCode).toBe(200);
    expect(service.updateManualTracking).toHaveBeenCalledWith(shipmentId,
      { ...body, expectedUpdatedAt: new Date(body.expectedUpdatedAt), note: 'Wrong label' }, expect.anything());
    service.previewManualTracking.mockResolvedValue({ items: [] });
    await request(createServer(), { method: 'POST', path: '/manual-tracking/preview', headers, body: { rows: [body] } });
    expect(service.previewManualTracking.mock.calls[0][0].rows[0]).not.toHaveProperty('reopenConfirmed');
  });

  test('manual marketplace status requires write permission and validates input', async () => {
    const path = `/${shipmentId}/marketplace-confirmation`;
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) };
    const denied = await request(createServer(), { method: 'PATCH', path, headers, body: { status: 'CONFIRMED', expectedStatus: 'FAILED' } });
    expect(denied.statusCode).toBe(403);
    const writeHeaders = { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) };
    const invalid = await request(createServer(), { method: 'PATCH', path, headers: writeHeaders, body: { status: 'UNKNOWN', expectedStatus: 'FAILED' } });
    expect(invalid.statusCode).toBe(400);
    expect(service.updateMarketplaceConfirmationStatus).not.toHaveBeenCalled();
    service.updateMarketplaceConfirmationStatus.mockResolvedValue({ id: shipmentId, marketplaceConfirmationStatus: 'CONFIRMED' });
    const result = await request(createServer(), { method: 'PATCH', path, headers: writeHeaders, body: { status: 'CONFIRMED', expectedStatus: 'FAILED' } });
    expect(result.statusCode).toBe(200);
    expect(service.updateMarketplaceConfirmationStatus).toHaveBeenCalledWith(shipmentId, { status: 'CONFIRMED', expectedStatus: 'FAILED' }, expect.objectContaining({ permissions: ['SHIPMENTS:WRITE'] }));
  });

  test('manages tracking sync settings with SHIPMENTS:WRITE only', async () => {
    trackingSyncConfigService.get.mockResolvedValue({ enabled: false, intervalMinutes: 15, batchSize: 50 });
    trackingSyncConfigService.update.mockResolvedValue({ enabled: true, intervalMinutes: 30, batchSize: 25 });
    trackingScheduler.runOnce.mockResolvedValue({ checked: 1, applied: 1, skipped: 0, failed: 0 });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/tracking-sync/config',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const config = await request(createServer(), {
      method: 'PATCH',
      path: '/tracking-sync/config',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { enabled: true, intervalMinutes: 30, batchSize: 25 },
    });
    expect(config.statusCode).toBe(200);
    expect(trackingSyncConfigService.update).toHaveBeenCalledWith({
      enabled: true,
      intervalMinutes: 30,
      batchSize: 25,
    }, expect.objectContaining({ permissions: ['SHIPMENTS:WRITE'], source: 'HTTP' }));

    const run = await request(createServer(), {
      method: 'POST',
      path: '/tracking-sync/run',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
    });
    expect(run.statusCode).toBe(200);
    expect(trackingScheduler.runOnce).toHaveBeenCalledWith(expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP',
    }));
  });

  test('GET / requires SHIPMENTS:READ and passes query', async () => {
    service.listShipments.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/?status=shipped&page=1&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.listShipments).toHaveBeenCalledWith({
      status: 'SHIPPED',
      page: 1,
      limit: 20,
    }, { permissions: ['SHIPMENTS:READ'] });
  });

  test('GET /summary requires SHIPMENTS:READ', async () => {
    service.summarizeShipments.mockResolvedValue({ total: 0, byStatus: {}, byCarrier: [] });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/summary',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/summary?status=shipped&carrier=USPS',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.summarizeShipments).toHaveBeenCalledWith({
      status: 'SHIPPED',
      carrier: 'USPS',
    }, { permissions: ['SHIPMENTS:READ'] });
  });

  test('POST create from vendor submission requires SHIPMENTS:WRITE', async () => {
    service.createFromVendorSubmission.mockResolvedValue({ id: shipmentId, status: 'TRACKING_PENDING' });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: `/from-vendor-submissions/${vendorSubmissionId}`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: `/from-vendor-submissions/${vendorSubmissionId}`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
    });
    expect(allowed.statusCode).toBe(201);
    expect(service.createFromVendorSubmission).toHaveBeenCalledWith(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
      auditContext: expect.objectContaining({ requestId: null }),
      source: 'HTTP',
    });
  });

  test('POST vendor tracking recheck requires SHIPMENTS:WRITE and calls service', async () => {
    service.recheckVendorTracking.mockResolvedValue({
      applied: false,
      tracking: { provider: 'PRINTWAY', trackingNumber: '9214490416422001622522' },
    });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
      body: { provider: 'MERCHIZE', externalOrderId: '112-7237034-7096265' },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: {
        vendorSubmissionId: '660000000000000000130002',
        provider: 'printway',
        externalOrderId: '4095267035',
        dateFrom: '2026-06-01',
        dateTo: '2026-07-17',
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.recheckVendorTracking).toHaveBeenCalledWith({
      provider: 'PRINTWAY',
      externalOrderId: '4095267035',
      dateFrom: '2026-06-01',
      dateTo: '2026-07-17',
      vendorSubmissionId: '660000000000000000130002',
    }, expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP', auditContext: expect.objectContaining({ requestId: null }),
    }));
  });

  test('POST vendor tracking recheck rejects unsupported provider before service call', async () => {
    const response = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { provider: 'ONOSPOD', externalOrderId: '112-7237034-7096265' },
    });

    expect(response.statusCode).toBe(400);
    expect(service.recheckVendorTracking).not.toHaveBeenCalled();
  });

  test('POST selected recheck uses SHIPMENTS:WRITE and forwards the exact selection in order', async () => {
    const otherId = '6b1365d1e0c065641a3ae423';
    const items = [{ shipmentId, status: 'APPLIED' }, {
      shipmentId: otherId, status: 'SKIPPED', reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED',
    }];
    service.recheckSelectedShipments.mockResolvedValue({ items });
    const body = { shipmentIds: [shipmentId, otherId.toUpperCase()] };

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: '/recheck-selected',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
      body,
    });
    expect(forbidden.statusCode).toBe(403);
    expect(service.recheckSelectedShipments).not.toHaveBeenCalled();

    const allowed = await request(createServer(), {
      method: 'POST',
      path: '/recheck-selected',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { ...body, pendingProvider: 'merchize' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toEqual({ success: true, data: { items } });
    expect(service.recheckSelectedShipments).toHaveBeenCalledWith(
      [shipmentId, otherId], expect.objectContaining({ permissions: ['SHIPMENTS:WRITE'], source: 'HTTP' }), 'MERCHIZE',
    );
  });

  test.each([
    ['missing', undefined],
    ['empty', []],
    ['malformed', ['not-a-shipment-id']],
    ['duplicates', ['6b1365d1e0c065641a3ae423', '6B1365D1E0C065641A3AE423']],
    ['oversized', Array.from({ length: 101 }, (_, index) => index.toString(16).padStart(24, '0'))],
  ])('POST selected recheck rejects %s shipment IDs before calling the service', async (_, shipmentIds) => {
    const response = await request(createServer(), {
      method: 'POST',
      path: '/recheck-selected',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { shipmentIds },
    });
    expect(response.statusCode).toBe(400);
    expect(service.recheckSelectedShipments).not.toHaveBeenCalled();
  });

  test('POST submitted vendor tracking recheck requires SHIPMENTS:WRITE and caps limit', async () => {
    service.recheckSubmittedVendorTracking.mockResolvedValue({
      checked: 0,
      applied: 0,
      skipped: 0,
      failed: 0,
      items: [],
    });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck-submitted',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
      body: { provider: 'PRINTWAY', limit: 50 },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck-submitted',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { provider: 'printway', limit: 500 },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.recheckSubmittedVendorTracking).toHaveBeenCalledWith({
      provider: 'PRINTWAY',
      limit: 100,
      perVendor: false,
    }, expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP', auditContext: expect.objectContaining({ requestId: null }),
    }));

    const allowedPerVendor = await request(createServer(), {
      method: 'POST',
      path: '/vendor-tracking/recheck-submitted',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { limit: 25 },
    });
    expect(allowedPerVendor.statusCode).toBe(200);
    expect(service.recheckSubmittedVendorTracking).toHaveBeenCalledWith({
      limit: 25,
      perVendor: true,
    }, expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP', auditContext: expect.objectContaining({ requestId: null }),
    }));
  });

  test('GET by order item returns shipment for item', async () => {
    service.getShipmentByOrderItem.mockResolvedValue({ id: shipmentId, orderItemId });

    const response = await request(createServer(), {
      method: 'GET',
      path: `/order-items/${orderItemId}`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(service.getShipmentByOrderItem).toHaveBeenCalledWith(orderItemId, { permissions: ['SHIPMENTS:READ'] });
  });

  test('PATCH tracking validates required payload', async () => {
    const invalid = await request(createServer(), {
      method: 'PATCH',
      path: `/${shipmentId}/tracking`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { carrier: '', trackingNumber: '' },
    });

    expect(invalid.statusCode).toBe(400);
    expect(service.updateTracking).not.toHaveBeenCalled();
  });

  test('PATCH status validates allowed status and calls service', async () => {
    service.updateStatus.mockResolvedValue({ id: shipmentId, status: 'DELIVERED' });

    const response = await request(createServer(), {
      method: 'PATCH',
      path: `/${shipmentId}/status`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { status: 'delivered' },
    });

    expect(response.statusCode).toBe(200);
    expect(service.updateStatus).toHaveBeenCalledWith(shipmentId, { status: 'DELIVERED' }, expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP', auditContext: expect.objectContaining({ requestId: null }),
    }));
  });

  test('PATCH status accepts returned', async () => {
    service.updateStatus.mockResolvedValue({ id: shipmentId, status: 'RETURNED' });

    const response = await request(createServer(), {
      method: 'PATCH',
      path: `/${shipmentId}/status`,
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
      body: { status: 'RETURNED' },
    });

    expect(response.statusCode).toBe(200);
    expect(service.updateStatus).toHaveBeenCalledWith(shipmentId, { status: 'RETURNED' }, expect.objectContaining({
      permissions: ['SHIPMENTS:WRITE'], source: 'HTTP', auditContext: expect.objectContaining({ requestId: null }),
    }));
  });

  test('vendor webhook receive is public but requires webhook secret in service', async () => {
    webhookService.receiveVendorWebhook.mockResolvedValue({
      statusCode: 202,
      data: { reason: 'SUBMISSION_NOT_FOUND' },
    });

    const response = await request(createServer(), {
      method: 'POST',
      path: '/vendor-webhooks/printway',
      body: { trackingNumber: '9400111899223850000001' },
    });

    expect(response.statusCode).toBe(202);
    expect(webhookService.receiveVendorWebhook).toHaveBeenCalledWith('printway', expect.objectContaining({
      body: { trackingNumber: '9400111899223850000001' },
    }));
  });

  test('vendor webhook logs require SHIPMENTS:READ', async () => {
    webhookService.listWebhookLogs.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/vendor-webhooks/logs',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/vendor-webhooks/logs?provider=printway&outcome=success',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(webhookService.listWebhookLogs).toHaveBeenCalledWith({
      provider: 'PRINTWAY',
      outcome: 'SUCCESS',
    }, { permissions: ['SHIPMENTS:READ'] });
  });

  test('vendor webhook logs allow SHIPMENTS:WRITE', async () => {
    webhookService.listWebhookLogs.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });

    const response = await request(createServer(), {
      method: 'GET',
      path: '/vendor-webhooks/logs',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['SHIPMENTS:WRITE'] }) },
    });

    expect(response.statusCode).toBe(200);
    expect(webhookService.listWebhookLogs).toHaveBeenCalledWith({}, { permissions: ['SHIPMENTS:WRITE'] });
  });

  test('vendor webhook logs forwards scoped read authorization', async () => {
    webhookService.listWebhookLogs.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });
    const auth = {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: '660000000000000000130005',
        permissions: ['SHIPMENTS:READ'],
      }],
    };

    const response = await request(createServer(), {
      method: 'GET',
      path: '/vendor-webhooks/logs',
      headers: { 'X-Auth-Context': JSON.stringify(auth) },
    });

    expect(response.statusCode).toBe(200);
    expect(webhookService.listWebhookLogs).toHaveBeenCalledWith({}, auth);
  });

  test('vendor webhook logs forwards scoped write authorization', async () => {
    webhookService.listWebhookLogs.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });
    const auth = {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: '660000000000000000130005',
        permissions: ['SHIPMENTS:WRITE'],
      }],
    };

    const response = await request(createServer(), {
      method: 'GET',
      path: '/vendor-webhooks/logs',
      headers: { 'X-Auth-Context': JSON.stringify(auth) },
    });

    expect(response.statusCode).toBe(200);
    expect(webhookService.listWebhookLogs).toHaveBeenCalledWith({}, auth);
  });
});
