const Joi = require('joi');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');

const date = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? helpers.error('any.invalid') : value;
});
const schemas = {
  schedule: Joi.object({ enabled: Joi.boolean().required(), time: Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).required() }).required(),
  manual: Joi.object({ fromDate: date.required(), toDate: date.required() }).required().custom((value, helpers) => {
    const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    return value.fromDate > value.toDate || value.toDate > today ? helpers.error('any.invalid') : value;
  }),
  cancel: Joi.object({ id: Joi.string().guid({ version: 'uuidv4' }).required() }).required(),
  lease: Joi.object({ id: Joi.string().guid({ version: 'uuidv4' }).required(), leaseToken: Joi.string().guid({ version: 'uuidv4' }).required() }).required(),
  result: Joi.object({ id: Joi.string().guid({ version: 'uuidv4' }).required(), leaseToken: Joi.string().guid({ version: 'uuidv4' }).required(),
    success: Joi.boolean().required(), count: Joi.number().integer().min(0).max(1000000).required(),
    inserted: Joi.number().integer().min(0).max(1000000).default(0), updated: Joi.number().integer().min(0).max(1000000).default(0),
    unchanged: Joi.number().integer().min(0).max(1000000).default(0), failed: Joi.number().integer().min(0).max(1000000).default(0),
    errorCode: Joi.string().valid('DEVICE_READ_FAILED', 'UPLOAD_FAILED').allow(null).optional(),
    failures: Joi.array().items(Joi.object({ employeeCode: Joi.string().pattern(/^J\d{1,16}$/).required(),
      reason: Joi.string().valid('PROFILE_NOT_FOUND', 'SCHEDULE_UNRESOLVED', 'IMPORT_FAILED').required() })).max(100).optional() }).required(),
};
const validate = (schema) => (req, _res, next) => {
  const { value, error } = schema.validate(req.body, { abortEarly: true });
  if (error) return next(new AppError('Invalid device control request', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR));
  req.body = value;
  return next();
};
module.exports = { validateSchedule: validate(schemas.schedule), validateManual: validate(schemas.manual),
  validateCancel: validate(schemas.cancel), validateLease: validate(schemas.lease), validateResult: validate(schemas.result) };
