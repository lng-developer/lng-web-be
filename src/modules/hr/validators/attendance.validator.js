const Joi = require('joi');
const { hrAttendanceExceptions, hrAttendanceStatuses } = require('../constants/hr.constants');

const objectId = Joi.string().hex().length(24);
const dateKeyPattern = /^\d{4}-\d{2}-\d{2}$/;

function validate(schema, payload) {
  const result = schema.validate(payload, {
    abortEarly: false,
    stripUnknown: false,
    convert: true,
  });
  return result.error
    ? { value: result.value, details: result.error.details.map(({ message, path, type }) => ({ message, path, type })) }
    : { value: result.value };
}

function validDateKey(value, helpers) {
  if (!dateKeyPattern.test(value || '')) return helpers.error('any.invalid');
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? value
    : helpers.error('any.invalid');
}

const dateKey = Joi.string().trim().custom(validDateKey);
const instant = Joi.string().isoDate();

const attendanceEventSchema = Joi.object({
  occurredAt: instant.required(),
}).unknown(false);

const listFields = {
  status: Joi.string().valid(...Object.values(hrAttendanceStatuses)),
  dateFrom: dateKey,
  dateTo: dateKey,
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(1000),
};
const dateRangeRule = (value, helpers) => (
  value.dateFrom && value.dateTo && value.dateTo < value.dateFrom
    ? helpers.error('any.invalid')
    : value
);
const listAttendanceSchema = Joi.object({
  ...listFields,
  profileId: objectId,
  teamId: objectId,
  departmentId: objectId,
  exception: Joi.string().valid(...Object.values(hrAttendanceExceptions)),
  exceptionsOnly: Joi.boolean(),
})
  .custom(dateRangeRule)
  .unknown(false);
const listMyAttendanceSchema = Joi.object(listFields)
  .custom(dateRangeRule)
  .unknown(false);
const monthPeriod = {
  year: Joi.number().integer().min(2000).max(2100).required(),
  month: Joi.number().integer().min(1).max(12).required(),
};
const myAttendanceSummarySchema = Joi.object(monthPeriod).unknown(false);
const monthMatrixSchema = Joi.object({
  ...monthPeriod,
  teamId: objectId,
  departmentId: objectId,
  shiftId: objectId,
  q: Joi.string().trim().max(100),
  exceptionsOnly: Joi.boolean(),
  lateOnly: Joi.boolean(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
}).unknown(false);

const adjustAttendanceSchema = Joi.object({
  status: Joi.string().valid(...Object.values(hrAttendanceStatuses)),
  workDayValue: Joi.number().min(0).max(1),
  checkInAt: instant.allow(null),
  checkOutAt: instant.allow(null),
  deductAnnualLeave: Joi.boolean(),
  reason: Joi.string().trim().min(1).max(500).required(),
}).custom((value, helpers) => (
  ['status', 'workDayValue', 'checkInAt', 'checkOutAt', 'deductAnnualLeave'].some((key) => Object.hasOwn(value, key))
    ? value
    : helpers.error('object.missing')
)).unknown(false);

const manualAttendanceSchema = Joi.object({
  profileId: objectId.required(),
  workDateKey: dateKey.required(),
  status: Joi.string().valid(...Object.values(hrAttendanceStatuses)).required(),
  workDayValue: Joi.number().min(0).max(1),
  checkInAt: instant.allow(null),
  checkOutAt: instant.allow(null),
  deductAnnualLeave: Joi.boolean(),
  reason: Joi.string().trim().min(1).max(500).required(),
}).unknown(false);

const attendanceIdParamsSchema = Joi.object({ attendanceId: objectId.required() }).unknown(false);

module.exports = {
  adjustAttendanceSchema,
  attendanceEventSchema,
  attendanceIdParamsSchema,
  listAttendanceSchema,
  manualAttendanceSchema,
  monthMatrixSchema,
  listMyAttendanceSchema,
  myAttendanceSummarySchema,
  validate,
};
