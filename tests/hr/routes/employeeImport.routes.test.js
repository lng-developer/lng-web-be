const express = require('express');
const request = require('supertest');
const errorHandler = require('../../../src/middlewares/errorHandler');

jest.mock('../../../src/modules/auth/public', () => {
  const AppError = require('../../../src/shared/errors/appError');
  const errorCodes = require('../../../src/shared/constants/errorCodes');
  const httpStatus = require('../../../src/shared/constants/httpStatus');
  return {
    authenticate: (req, _res, next) => {
      req.auth = JSON.parse(req.headers['x-auth-context'] || '{"permissions":[]}');
      next();
    },
    authorizeAnyPermission: (...permissions) => (req, _res, next) => (
      permissions.some((permission) => [
        ...(req.auth.permissions || []),
        ...(req.auth.scopes || []).flatMap((scope) => scope.permissions || []),
      ].includes(permission))
        ? next()
        : next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR))
    ),
    authorizeAnyGlobalPermission: (...permissions) => (req, _res, next) => (
      permissions.some((permission) => (req.auth.permissions || []).includes(permission))
        ? next()
        : next(new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR))
    ),
    authorizeScopedPermission: () => (_req, _res, next) => next(),
  };
});

jest.mock('../../../src/modules/hr/services/employeeImport.service', () => ({
  exportEmployees: jest.fn(),
  generateImportTemplate: jest.fn(),
  importEmployees: jest.fn(),
}));

const service = require('../../../src/modules/hr/services/employeeImport.service');
const router = require('../../../src/modules/hr/routes');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use(errorHandler);
  return app;
}

describe('employee import routes', () => {
  beforeEach(() => jest.clearAllMocks());

  test('GET /employee-profiles/import/template requires HR_EMPLOYEES:WRITE and returns xlsx attachment', async () => {
    const app = createApp();
    const forbidden = await request(app).get('/employee-profiles/import/template');
    expect(forbidden.status).toBe(403);

    service.generateImportTemplate.mockResolvedValue({
      filename: 'employee-import-template.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: Buffer.from('PK-test'),
    });

    const auth = { permissions: ['HR_EMPLOYEES:WRITE'] };
    const allowed = await request(app)
      .get('/employee-profiles/import/template')
      .set('X-Auth-Context', JSON.stringify(auth));

    expect(allowed.status).toBe(200);
    expect(allowed.headers['content-disposition']).toContain('employee-import-template.xlsx');
    expect(service.generateImportTemplate).toHaveBeenCalledWith(auth);
  });

  test('GET /employee-profiles/export requires HR employee read and returns xlsx attachment', async () => {
    const app = createApp();
    const forbidden = await request(app).get('/employee-profiles/export');
    expect(forbidden.status).toBe(403);

    service.exportEmployees.mockResolvedValue({
      filename: 'Bang_quan_ly_nhan_vien_2026-12-23.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: Buffer.from('PK-export'),
    });

    const auth = { permissions: ['HR_EMPLOYEES:READ'] };
    const allowed = await request(app)
      .get('/employee-profiles/export?status=ACTIVE')
      .set('X-Auth-Context', JSON.stringify(auth));

    expect(allowed.status).toBe(200);
    expect(allowed.headers['content-disposition']).toContain('Bang_quan_ly_nhan_vien_2026-12-23.xlsx');
    expect(service.exportEmployees).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ACTIVE' }),
      auth,
    );
  });

  test('POST /employee-profiles/import validates file upload and forwards options to service', async () => {
    const app = createApp();
    const auth = { permissions: ['HR_EMPLOYEES:WRITE'] };

    const forbidden = await request(app).post('/employee-profiles/import');
    expect(forbidden.status).toBe(403);

    const missingFile = await request(app)
      .post('/employee-profiles/import')
      .set('X-Auth-Context', JSON.stringify(auth));
    expect(missingFile.status).toBe(400);

    service.importEmployees.mockResolvedValue({
      dryRun: true,
      summary: { totalRows: 1, createdCount: 1, updatedCount: 0, errorCount: 0 },
      created: [],
      updated: [],
      errors: [],
    });

    const roleId = '660000000000000000000005';
    const response = await request(app)
      .post('/employee-profiles/import')
      .set('X-Auth-Context', JSON.stringify(auth))
      .field('defaultRoleId', roleId)
      .field('dryRun', 'true')
      .attach('file', Buffer.from('Mã NV,Họ và tên\nNV001,Test\n', 'utf8'), 'staff.csv');

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(service.importEmployees).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultRoleId: roleId,
        dryRun: true,
        file: expect.objectContaining({ originalname: 'staff.csv' }),
      }),
      auth,
      expect.any(Object),
    );
  });
});
