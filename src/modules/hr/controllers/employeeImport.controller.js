const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const service = require('../services/employeeImport.service');
const {
  exportEmployeesQuerySchema,
  importEmployeesBodySchema,
  validate,
} = require('../validators/employeeImport.validator');

function assertValid(schema, payload) {
  const { value, details } = validate(schema, payload);
  if (details) {
    throw new AppError('Validation failed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
  }
  return value;
}

async function downloadTemplate(req, res) {
  const { filename, contentType, content } = await service.generateImportTemplate(req.auth);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(httpStatus.OK).send(content);
}

async function exportEmployees(req, res) {
  const query = assertValid(exportEmployeesQuerySchema, req.query || {});
  const { filename, contentType, content } = await service.exportEmployees(query, req.auth);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(httpStatus.OK).send(content);
}

async function importEmployees(req, res) {
  if (!req.file) {
    throw new AppError('Import file is required', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  }
  const options = assertValid(importEmployeesBodySchema, req.body || {});
  const httpContext = {
    requestId: req.id,
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent') || null,
  };
  const result = await service.importEmployees(
    {
      file: req.file,
      defaultRoleId: options.defaultRoleId || null,
      dryRun: Boolean(options.dryRun),
    },
    req.auth,
    httpContext,
  );
  res.status(httpStatus.OK).json({ success: true, data: result });
}

module.exports = {
  downloadTemplate,
  exportEmployees,
  importEmployees,
};
