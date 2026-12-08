jest.mock('../../../src/modules/design/services/designTask.service');
jest.mock('../../../src/modules/design/services/designSubmissionScore.service');
jest.mock('../../../src/modules/media/public', () => ({ storeUploadedFile: jest.fn() }));

const mediaPublic = require('../../../src/modules/media/public');
const controller = require('../../../src/modules/design/controllers/designTask.controller');
const service = require('../../../src/modules/design/services/designTask.service');

test.each(['listTasks', 'summarizeTasks'])('%s forwards the opt-in ASIN filter', async (action) => {
  const req = { auth: { accountId: 'account-1' }, query: { requireAsin: 'true' } };
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };

  await controller[action](req, res);

  expect(service[action]).toHaveBeenCalledWith({ requireAsin: true }, req.auth);
});

test('PSD Excel export returns a binary attachment and forwards the validated filters', async () => {
  const req = { auth: { accountId: 'account-1' }, query: { requireAsin: 'true', assignedDesignerId: '660000000000000000000901' } };
  const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };
  const content = Buffer.from('workbook');
  const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  service.exportPsdTasksXlsx.mockResolvedValue({ filename: 'psd-tasks-2026-12-04.xlsx', contentType, content });
  await controller.exportPsdTasksXlsx(req, res);
  expect(service.exportPsdTasksXlsx).toHaveBeenCalledWith({ requireAsin: true, assignedDesignerId: '660000000000000000000901' }, req.auth);
  expect(res.setHeader).toHaveBeenCalledWith('Content-Type', contentType);
  expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="psd-tasks-2026-12-04.xlsx"');
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.send).toHaveBeenCalledWith(content);
});

test('uploadAsset returns the canonical media Location for the created asset', async () => {
  mediaPublic.storeUploadedFile.mockResolvedValue({
    _id: '660000000000000000000901',
    originalFilename: 'design.psd',
    mimeType: 'application/octet-stream',
    size: 8,
  });
  const req = { auth: { accountId: 'account-1' }, file: { originalname: 'design.psd' } };
  const res = {
    json: jest.fn(),
    location: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
  };

  await controller.uploadAsset(req, res);

  expect(res.location).toHaveBeenCalledWith('/api/media/assets/660000000000000000000901');
  expect(res.status).toHaveBeenCalledWith(201);
});
