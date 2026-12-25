const Joi = require('joi');
const { hrEmployeeStatuses } = require('../constants/hr.constants');

const objectId = Joi.string().hex().length(24);

const importEmployeesBodySchema = Joi.object({
  defaultRoleId: objectId.allow(null, ''),
  dryRun: Joi.boolean().default(false),
});

const exportEmployeesQuerySchema = Joi.object({
  status: Joi.string().valid(...Object.values(hrEmployeeStatuses)),
  departmentId: objectId,
  teamId: objectId,
  q: Joi.string().trim().max(160),
  includeDeleted: Joi.boolean().default(false),
  includeSensitive: Joi.boolean().default(false),
  ids: Joi.alternatives().try(
    Joi.array().items(objectId).max(1000),
    Joi.string().trim().allow(''),
  ),
});

function validate(schema, payload) {
  const result = schema.validate(payload, {
    abortEarly: false,
    stripUnknown: true,
    convert: true,
  });
  return result.error
    ? {
      value: result.value,
      details: result.error.details.map(({ message, path, type }) => ({ message, path, type })),
    }
    : { value: result.value };
}

module.exports = {
  exportEmployeesQuerySchema,
  importEmployeesBodySchema,
  validate,
};
