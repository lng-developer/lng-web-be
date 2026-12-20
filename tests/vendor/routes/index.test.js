const http = require('http');
const express = require('express');
const vendorRouter = require('../../../src/modules/vendor/routes');
const errorHandler = require('../../../src/middlewares/errorHandler');
const vendorService = require('../../../src/modules/vendor/services/vendor.service');

jest.mock('../../../src/modules/vendor/services/vendor.service');

jest.mock('../../../src/modules/auth/public', () => {
  const AppError = require('../../../src/shared/errors/appError');
  const httpStatus = require('../../../src/shared/constants/httpStatus');
  const errorCodes = require('../../../src/shared/constants/errorCodes');

  return {
    canAction: (auth, code) => auth.actionGrants.permissions.includes(code),
    authenticate: (req, res, next) => {
      req.auth = req.headers['x-auth-context']
        ? JSON.parse(req.headers['x-auth-context'])
        : { permissions: [] };
      next();
    },
    authorizePermissions: (...permissions) => (req, res, next) => {
      if (permissions.every((permission) => (req.auth.permissions || []).includes(permission))) return next();
      return next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR));
    },
  };
});

function createServer() {
  const app = express();
  app.use(express.json());
  app.use(vendorRouter);
  app.use(errorHandler);
  return http.createServer(app);
}

function request(server, { method, path, headers = {}, body }) {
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
          body: responseBody && String(res.headers['content-type'] || '').includes('application/json')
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

describe('vendor routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    vendorService.deleteVendorIntegrationConfig.mockReset();
  });

  test('GET / requires VENDORS:READ and passes query', async () => {
    vendorService.listVendors.mockResolvedValue({
      items: [],
      pagination: { total: 0, page: 1, limit: 20 },
    });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const allowed = await request(createServer(), {
      method: 'GET',
      path: '/?id=660000000000000000000501&providerKey=printway&page=1&limit=20',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(allowed.statusCode).toBe(200);
    expect(vendorService.listVendors).toHaveBeenCalledWith({
      id: '660000000000000000000501',
      providerKey: 'PRINTWAY',
      page: 1,
      limit: 20,
    });
  });

  test.each([
    ['/options', 'listVendorOptions'],
    ['/products/options', 'listVendorProductOptions'],
    ['/migration/product-type-options', 'listVendorProductTypeOptions'],
  ])('GET %s requires a global grant and serves only the picker', async (path, method) => {
    const lookup = auth => request(createServer(), {
      method: 'GET', path, headers: { 'X-Auth-Context': JSON.stringify(auth) },
    });
    vendorService[method].mockResolvedValue({ items: [] });
    expect((await lookup({ scopes: [{ scopeType: 'vendor', permissions: ['VENDORS:WRITE'] }] })).statusCode).toBe(403);
    expect((await lookup({ permissions: ['VENDORS:WRITE'] })).body.data).toEqual({ items: [] });
    expect(vendorService[method]).toHaveBeenCalledTimes(1);
    expect(vendorService.listVendors).not.toHaveBeenCalled();
    expect(vendorService.listVendorProducts).not.toHaveBeenCalled();
  });

  test('product picker caps page size and ignores private filters', async () => {
    const lookup = path => request(createServer(), {
      method: 'GET', path, headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect((await lookup('/products/options?limit=101')).statusCode).toBe(400);
    expect((await lookup('/products/options?limit=50&page=2&status=INACTIVE&externalProductId=x')).statusCode).toBe(200);
    expect(vendorService.listVendorProductOptions).toHaveBeenCalledWith({ limit: 50, page: 2 });
    expect((await lookup('/products?missingProductTypeGroup=true')).statusCode).toBe(200);
    expect(vendorService.listVendorProducts).toHaveBeenCalledWith({ missingProductTypeGroup: true });
  });

  test('POST clone validates optional cost center fields before writing', async () => {
    const clone = body => request(createServer(), {
      method: 'POST', path: '/products/p/cost-centers/c/clone',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) }, body,
    });
    expect((await clone({ name: ' ' })).statusCode).toBe(400);
    expect((await clone({ code: 'q'.repeat(81) })).statusCode).toBe(400);
    expect(vendorService.cloneVendorCostCenter).not.toHaveBeenCalled();
    expect((await clone({ code: ' new ', name: ' Shirt ' })).statusCode).toBe(201);
    expect(vendorService.cloneVendorCostCenter).toHaveBeenCalledWith(
      'p', 'c', expect.any(Object), { code: 'NEW', name: 'Shirt' },
    );
    expect((await clone({})).statusCode).toBe(201);
  });

  test('POST / validates payload and requires VENDORS:WRITE', async () => {
    vendorService.createVendor.mockResolvedValue({
      id: '660000000000000000000501',
      code: 'PRINTWAY',
      fulfillmentType: 'POD',
    });

    const invalid = await request(createServer(), {
      method: 'POST',
      path: '/',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { code: 'printway', providerKey: 'BAD', fulfillmentType: 'pod' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(vendorService.createVendor).not.toHaveBeenCalled();

    const missingFulfillmentType = await request(createServer(), {
      method: 'POST',
      path: '/',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { code: 'printway', name: 'Printway', providerKey: 'printway' },
    });
    expect(missingFulfillmentType.statusCode).toBe(400);

    const valid = await request(createServer(), {
      method: 'POST',
      path: '/',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { code: 'printway', name: 'Printway', providerKey: 'printway', fulfillmentType: 'pod' },
    });
    expect(valid.statusCode).toBe(201);
    expect(vendorService.createVendor).toHaveBeenCalledWith({
      code: 'PRINTWAY',
      name: 'Printway',
      providerKey: 'PRINTWAY',
      fulfillmentType: 'POD',
    }, expect.objectContaining({
      permissions: ['VENDORS:WRITE'],
      source: 'HTTP',
      auditContext: expect.objectContaining({ requestId: null }),
    }));
  });

  test('POST /products rejects float baseCostAmount', async () => {
    const response = await request(createServer(), {
      method: 'POST',
      path: '/products',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: {
        vendorId: '660000000000000000000501',
        productTypeGroupId: '660000000000000000000301',
        code: 'SHIRT',
        name: 'Shirt',
        baseCostAmount: 12.34,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(vendorService.createVendorProduct).not.toHaveBeenCalled();
  });

  test('GET /products/export.csv requires VENDORS:READ and downloads every product status', async () => {
    vendorService.exportVendorCatalog.mockReturnValue((async function* exportRows() {
      yield 'vendorCode,productCode,status\nPRINTWAY,SHIRT,INACTIVE\n';
    })());

    const forbidden = await request(createServer(), {
      method: 'GET', path: '/products/export.csv', headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const response = await request(createServer(), {
      method: 'GET', path: '/products/export.csv', headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(response.statusCode).toBe(200);
    expect(vendorService.exportVendorCatalog).toHaveBeenCalledWith({});
  });

  test('export applies the same selection as products without pagination', async () => {
    vendorService.exportVendorCatalog.mockReturnValue((async function* exportRows() { yield 'header'; })());
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) };
    const vendorId = '660000000000000000000501';
    const response = await request(createServer(), {
      method: 'GET', headers,
      path: '/products/export.csv?vendorId=' + vendorId + '&q=tee&status=ACTIVE&missingProductTypeGroup=true&page=2&limit=10',
    });
    expect(response.statusCode).toBe(200);
    expect(vendorService.exportVendorCatalog).toHaveBeenCalledWith({
      vendorId, q: 'tee', status: 'ACTIVE', missingProductTypeGroup: true,
    });
    const invalid = await request(createServer(), { method: 'GET', headers, path: '/products/export.csv?vendorId=invalid' });
    expect(invalid.statusCode).toBe(400);
    expect(vendorService.exportVendorCatalog).toHaveBeenCalledTimes(1);
  });

  test.each(['/catalog-import', '/products/catalog-import', '/products/import'])('retired %s cannot write', async path => {
    const response = await request(createServer(), {
      method: 'POST', path, body: {}, headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
    });
    expect(response.statusCode).toBe(404);
  });

  test.each([
    [['VENDOR_PRODUCTS:IMPORT'], true, false, false, false],
    [['VENDOR_PRODUCTS:IMPORT_CATALOG'], false, true, false, false],
    [['VENDOR_PRODUCTS:IMPORT', 'VENDOR_COST_CENTERS:IMPORT'], true, false, true, false],
    [['VENDOR_PRODUCTS:IMPORT_CATALOG', 'VENDOR_COST_CENTERS:UPDATE'], false, true, false, true],
  ])('CSV import uses original grants %j instead of the projected VENDORS:WRITE alias',
    async (permissions, canCreate, canUpdate, canCreateCostCenters, canUpdateCostCenters) => {
      vendorService.importVendorProductCsv.mockResolvedValue({ total: 1, failed: [] });
      const rows = [{ vendorCode: 'ACME', productCode: 'TEE', productName: 'Tee' }];
      const response = await request(createServer(), {
        method: 'POST', path: '/products/import-csv', body: { rows, canUpdate: true, canCreate: true },
        headers: { 'X-Auth-Context': JSON.stringify({
          permissions: ['VENDORS:WRITE'], actionRbac: true, actionGrants: { permissions },
        }) },
      });
      expect(response.statusCode).toBe(200);
      expect(vendorService.importVendorProductCsv).toHaveBeenCalledWith(
        { rows, dryRun: true }, expect.objectContaining({ source: 'HTTP' }),
        { canCreate, canUpdate, canCreateCostCenters, canUpdateCostCenters },
      );
    });

  test('CSV import requires write permission and explicit false for apply', async () => {
    const body = { vendorId: '660000000000000000000501', dryRun: false, rows: [{ productCode: 'TEE', productName: 'Tee' }] };
    const path = '/products/import-csv';
    const headers = { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) };
    const denied = await request(createServer(), { method: 'POST', path, body });
    expect(denied.statusCode).toBe(403);
    for (const invalid of [{ ...body, rows: [] }, { ...body, dryRun: 'false' }, { ...body, rows: [null] }]) {
      expect((await request(createServer(), { method: 'POST', path, headers, body: invalid })).statusCode).toBe(400);
    }
    expect(vendorService.importVendorProductCsv).not.toHaveBeenCalled();
    const response = await request(createServer(), { method: 'POST', path, headers, body });
    expect(response.statusCode).toBe(200);
    expect(vendorService.importVendorProductCsv).toHaveBeenCalledWith(
      body, expect.objectContaining({ source: 'HTTP' }),
      { canCreate: true, canUpdate: true, canCreateCostCenters: true, canUpdateCostCenters: true },
    );
  });

  test('migration review routes enforce vendor permissions and validate bulk assignment', async () => {
    vendorService.listVendorMigrationReviews.mockResolvedValue({
      items: [], pagination: { total: 0, page: 1, limit: 20 }, summary: { pending: 0 },
    });
    vendorService.assignVendorMigrationProductTypeGroup.mockResolvedValue({ updated: 1 });

    const forbidden = await request(createServer(), {
      method: 'GET', path: '/migration/review', headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const listed = await request(createServer(), {
      method: 'GET', path: '/migration/review?page=1&limit=20&vendorId=660000000000000000000501&q=heavy%20tee',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(listed.statusCode).toBe(200);
    expect(vendorService.listVendorMigrationReviews).toHaveBeenCalledWith({
      page: 1, limit: 20, vendorId: '660000000000000000000501', q: 'heavy tee',
    });

    const invalid = await request(createServer(), {
      method: 'PATCH', path: '/migration/review/product-type-group',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { productIds: [], productTypeGroupId: 'bad' },
    });
    expect(invalid.statusCode).toBe(400);

    const assigned = await request(createServer(), {
      method: 'PATCH', path: '/migration/review/product-type-group',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { productIds: ['660000000000000000000601'], productTypeGroupId: '660000000000000000000301' },
    });
    expect(assigned.statusCode).toBe(200);
    expect(vendorService.assignVendorMigrationProductTypeGroup).toHaveBeenCalledWith(
      ['660000000000000000000601'], '660000000000000000000301', expect.objectContaining({ source: 'HTTP' }),
    );
  });

  test('vendor integration routes require vendor permissions and validate payload', async () => {
    vendorService.updateVendorIntegrationConfig.mockResolvedValue({
      id: '660000000000000000000801',
      vendorId: '660000000000000000000501',
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'CONNECTED',
      accessTokenConfigured: true,
      refreshTokenConfigured: true,
    });
    vendorService.getVendorIntegrationConfig.mockResolvedValue({
      id: '660000000000000000000801',
      vendorId: '660000000000000000000501',
      providerKey: 'PRINTWAY',
      baseUrl: 'https://apis.printway.io',
      authType: 'ACCESS_REFRESH',
      status: 'CONNECTED',
    });

    const forbidden = await request(createServer(), {
      method: 'PATCH',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
      body: { providerKey: 'PRINTWAY', baseUrl: 'https://apis.printway.io', authType: 'ACCESS_REFRESH' },
    });
    expect(forbidden.statusCode).toBe(403);

    const invalid = await request(createServer(), {
      method: 'PATCH',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: { providerKey: 'BAD', baseUrl: 'not-a-url', authType: 'ACCESS_REFRESH' },
    });
    expect(invalid.statusCode).toBe(400);

    const updated = await request(createServer(), {
      method: 'PATCH',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: {
        providerKey: 'printway',
        baseUrl: 'https://apis.printway.io',
        authType: 'access_refresh',
        accessToken: 'secret',
        refreshToken: 'refresh',
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(vendorService.updateVendorIntegrationConfig).toHaveBeenCalledWith(
      '660000000000000000000501',
      expect.objectContaining({
        providerKey: 'PRINTWAY',
        authType: 'ACCESS_REFRESH',
        accessToken: 'secret',
      }),
      expect.objectContaining({
        permissions: ['VENDORS:WRITE'],
        auditContext: expect.objectContaining({ requestId: null }),
      }),
    );

    const detail = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(detail.statusCode).toBe(200);
    expect(vendorService.getVendorIntegrationConfig).toHaveBeenCalledWith(
      '660000000000000000000501',
      expect.objectContaining({
        permissions: ['VENDORS:READ'], source: 'HTTP',
        auditContext: expect.objectContaining({ ipAddress: expect.stringMatching(/127\.0\.0\.1|::1/) }),
      }),
    );
  });

  test('DELETE /:vendorId/integration requires VENDORS:WRITE and removes the config', async () => {
    vendorService.deleteVendorIntegrationConfig.mockResolvedValue({ deleted: true });

    const forbidden = await request(createServer(), {
      method: 'DELETE',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const response = await request(createServer(), {
      method: 'DELETE',
      path: '/660000000000000000000501/integration',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ success: true, data: { deleted: true } });
    expect(vendorService.deleteVendorIntegrationConfig).toHaveBeenCalledWith(
      '660000000000000000000501',
      expect.objectContaining({ permissions: ['VENDORS:WRITE'], source: 'HTTP' }),
    );
  });

  test('POST /:vendorId/integration/test-connection requires VENDORS:WRITE', async () => {
    vendorService.testVendorIntegrationConnection.mockResolvedValue({
      providerKey: 'PRINTWAY', status: 'CONNECTED',
    });

    const forbidden = await request(createServer(), {
      method: 'POST',
      path: '/660000000000000000000501/integration/test-connection',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const response = await request(createServer(), {
      method: 'POST',
      path: '/660000000000000000000501/integration/test-connection',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: { providerKey: 'PRINTWAY', status: 'CONNECTED' },
    });
    expect(vendorService.testVendorIntegrationConnection).toHaveBeenCalledWith(
      '660000000000000000000501',
      expect.objectContaining({ permissions: ['VENDORS:WRITE'], source: 'HTTP' }),
    );
  });

  test('BeeFul reads require VENDORS:READ and validate queries', async () => {
    const base = '/660000000000000000000501/integration/beeful/';
    const get = (path, permissions = ['VENDORS:READ']) => request(createServer(), {
      method: 'GET', path: base + path, headers: { 'X-Auth-Context': JSON.stringify({ permissions }) },
    });
    expect((await get('products', [])).statusCode).toBe(403);
    expect((await get('products')).statusCode).toBe(200);
    expect(vendorService.getBeefulProducts).toHaveBeenCalledWith('660000000000000000000501');
    expect((await get('catalog', [])).statusCode).toBe(403);
    expect((await get('catalog?limit=0')).statusCode).toBe(400);
    expect((await get('catalog?page=1&q=shirt')).statusCode).toBe(200);
    expect(vendorService.getBeefulCatalog).toHaveBeenCalledWith('660000000000000000000501', { page: 1, q: 'shirt' });
    expect((await get('order')).statusCode).toBe(400);
    expect((await get('order?orderNumber=ABC-1')).statusCode).toBe(200);
    expect(vendorService.getBeefulOrder).toHaveBeenCalledWith('660000000000000000000501', 'ABC-1');
  });

  test('Lenful read endpoints require VENDORS:READ and validate their query', async () => {
    vendorService.getLenfulCatalog = jest.fn().mockResolvedValue({ items: [], pagination: { page: 1, limit: 20 } });
    vendorService.getLenfulTracking = jest.fn().mockResolvedValue({ externalOrderId: 'AMZ-1', trackingNumber: '9400' });
    vendorService.getLenfulOrder = jest.fn().mockResolvedValue({ orderNumber: 'AMZ-1', status: 'Pending' });

    const forbidden = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/catalog',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: [] }) },
    });
    expect(forbidden.statusCode).toBe(403);

    const catalog = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/catalog?page=1&limit=20&q=shirt',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(catalog.statusCode).toBe(200);
    expect(vendorService.getLenfulCatalog).toHaveBeenCalledWith(
      '660000000000000000000501',
      { page: 1, limit: 20, q: 'shirt' },
    );

    const invalidTracking = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/tracking',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(invalidTracking.statusCode).toBe(400);

    const tracking = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/tracking?externalOrderId=AMZ-1',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(tracking.statusCode).toBe(200);
    expect(vendorService.getLenfulTracking).toHaveBeenCalledWith('660000000000000000000501', 'AMZ-1');

    const invalidOrder = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/order',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(invalidOrder.statusCode).toBe(400);

    const order = await request(createServer(), {
      method: 'GET',
      path: '/660000000000000000000501/integration/lenful/order?orderNumber=AMZ-1',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:READ'] }) },
    });
    expect(order.statusCode).toBe(200);
    expect(vendorService.getLenfulOrder).toHaveBeenCalledWith('660000000000000000000501', 'AMZ-1');
  });

  test('cost center routes use productId from route', async () => {
    vendorService.createVendorCostCenter.mockResolvedValue({
      id: '660000000000000000000701',
      vendorProductId: '660000000000000000000601',
      code: 'BLACK_L',
      vendorSize: 'L',
      vendorColor: 'Black',
    });

    const response = await request(createServer(), {
      method: 'POST',
      path: '/products/660000000000000000000601/cost-centers',
      headers: { 'X-Auth-Context': JSON.stringify({ permissions: ['VENDORS:WRITE'] }) },
      body: {
        code: 'black_l',
        name: 'Black L',
        vendorSize: 'L',
        vendorColor: 'Black',
        standardSize: 'L',
        standardColor: 'Black',
        baseCostAmount: 1200,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(vendorService.createVendorCostCenter).toHaveBeenCalledWith(
      '660000000000000000000601',
      {
        code: 'BLACK_L',
        name: 'Black L',
        vendorSize: 'L',
        vendorColor: 'Black',
        standardSize: 'L',
        standardColor: 'Black',
        baseCostAmount: 1200,
      },
      expect.objectContaining({
        permissions: ['VENDORS:WRITE'],
        source: 'HTTP',
        auditContext: expect.objectContaining({ requestId: null }),
      }),
    );
  });
});
