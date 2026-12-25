const Joi = require('joi');
const { extensionCommandStatuses, extensionCommandTypes } = require('../constants/extensionCommand.constants');
const objectId = Joi.string().hex().length(24);
const agentIdSchema = Joi.object({ agentId: objectId.required() }).required();
const pauseAgentSchema = Joi.object({ paused: Joi.boolean().strict().required() }).required();
const adsDate = Joi.date().iso().raw();
const financeDateCommandTypes = [extensionCommandTypes.IMPORT_ADS_SPEND, extensionCommandTypes.IMPORT_TRANSACTIONS];
const trackingItem = Joi.object({ orderId: Joi.string().trim().pattern(/^\d+$/).required(), trackingNumber: Joi.string().trim().min(1).max(120).required(), carrier: Joi.string().trim().max(120).allow('', null) });
const trackingResult = trackingItem.keys({ etsyStatus: Joi.string().valid('PENDING', 'ETSY_ACCEPTED', 'VERIFIED', 'FAILED').required(), acceptedAt: Joi.date().iso().allow(null), verifiedAt: Joi.date().iso().allow(null), errorMessage: Joi.string().trim().max(1000).allow('', null) });
const createCommandSchema = Joi.object({ maxOrders: Joi.number().integer().min(1).max(200), type: Joi.string().valid(extensionCommandTypes.IMPORT_NEW_ORDERS, extensionCommandTypes.IMPORT_ADS_SPEND, extensionCommandTypes.IMPORT_TRANSACTIONS, extensionCommandTypes.IMPORT_SETTLEMENTS, extensionCommandTypes.UPLOAD_TRACKING, extensionCommandTypes.TEST_CONNECTION).required(), shopId: objectId.required(), agentId: objectId.required(), items: Joi.array().items(trackingItem).min(1).max(200).when('type', { is: extensionCommandTypes.UPLOAD_TRACKING, then: Joi.required(), otherwise: Joi.forbidden() }), numDays: Joi.number().integer().valid(1, 2, 7, 15, 30).default(1), dateFrom: adsDate.when('type', { is: Joi.valid(...financeDateCommandTypes), then: Joi.required() }), dateTo: adsDate.when('type', { is: Joi.valid(...financeDateCommandTypes), then: Joi.required() }) }).custom((value, helpers) => {
  if (value.type === extensionCommandTypes.IMPORT_SETTLEMENTS && (!!value.dateFrom !== !!value.dateTo)) return helpers.error('any.invalid');
  if (!financeDateCommandTypes.includes(value.type) && !(value.type === extensionCommandTypes.IMPORT_SETTLEMENTS && value.dateFrom)) return value;
  const from = new Date(value.dateFrom);
  const to = new Date(value.dateTo);
  if (from > to || (to - from) / 86400000 > 119) return helpers.error('any.invalid');
  return value;
});
const heartbeatSchema = Joi.object({ provider: Joi.string().valid('ETSY'), protocolVersion: Joi.number().valid(1), clientId: Joi.string().trim().max(120).required(), label: Joi.string().trim().max(120).required(), version: Joi.string().trim().max(40).allow('', null), listingImageSync: Joi.boolean().default(false), apiBaseUrl: Joi.string().uri({ scheme: ['http', 'https'] }).max(300).allow('', null) }).custom((value, helpers) => {
  // Keep legacy Amazon agents compatible; Etsy protocol fields remain an all-or-nothing pair.
  if ((value.provider || value.protocolVersion) && !(value.provider === 'ETSY' && value.protocolVersion === 1)) return helpers.error('any.invalid');
  return value;
});
const manualOrderImportSchema = heartbeatSchema.keys({ numDays: Joi.number().integer().valid(1, 2, 7, 15, 30).default(1) });
const manualAdsImportSchema = heartbeatSchema.keys({ dateFrom: adsDate.required(), dateTo: adsDate.required() }).custom((value, helpers) => value.dateFrom === value.dateTo ? value : helpers.error('any.invalid'));
const commandIdSchema = Joi.object({ commandId: objectId.required() });
const leaseSchema = Joi.object({ leaseToken: Joi.string().trim().min(20).max(200).required() });
const renewSchema = leaseSchema.keys({ importJobId: objectId });
const completeSchema = leaseSchema.keys({ success: Joi.boolean().required(), importJobId: objectId.allow(null), importedCount: Joi.number().integer().min(0).max(1000000).default(0), failedCount: Joi.number().integer().min(0).max(1000000).default(0), errorMessage: Joi.string().trim().max(1000).allow('', null), trackingResults: Joi.array().items(trackingResult).max(200) });
const listSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  provider: Joi.string().trim().uppercase().valid('AMAZON', 'ETSY'),
  status: Joi.string().trim().uppercase().valid(...Object.values(extensionCommandStatuses), 'IN_PROGRESS', 'NEEDS_ATTENTION'),
  type: Joi.string().trim().uppercase().valid(...Object.values(extensionCommandTypes)),
  shopId: objectId,
  agentId: objectId,
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  search: Joi.string().trim().max(120).allow(''),
});
const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
const upsertOrderScheduleSchema = Joi.object({
  enabled: Joi.boolean().required(),
  scheduleType: Joi.string().valid('INTERVAL', 'FIXED_TIMES'),
  intervalMinutes: Joi.number().integer().valid(60, 120, 180, 240),
  fixedTimes: Joi.array().items(Joi.string().regex(timeRegex)).unique(),
  timezone: Joi.string().trim().max(100),
}).custom((value, helpers) => {
  if (value.scheduleType === 'FIXED_TIMES' && value.enabled && (!value.fixedTimes || !value.fixedTimes.length)) {
    return helpers.error('any.invalid');
  }
  return value;
});
const upsertFinanceScheduleSchema = Joi.object({
  enabled: Joi.boolean().required(),
  scheduleType: Joi.string().valid('INTERVAL', 'FIXED_TIMES'),
  fixedTimes: Joi.array().items(Joi.string().regex(timeRegex)).unique(),
  timezone: Joi.string().trim().max(100),
}).custom((value, helpers) => {
  if (value.scheduleType === 'FIXED_TIMES' && value.enabled && (!value.fixedTimes || !value.fixedTimes.length)) {
    return helpers.error('any.invalid');
  }
  return value;
});
const upsertTrackingScheduleSchema = Joi.object({
  enabled: Joi.boolean().required(),
  scheduleType: Joi.string().valid('INTERVAL', 'FIXED_TIMES'),
  intervalMinutes: Joi.number().integer().min(30).max(1440),
  fixedTimes: Joi.array().items(Joi.string().regex(timeRegex)).unique(),
  timezone: Joi.string().trim().max(100),
}).custom((value, helpers) => {
  if (value.scheduleType === 'FIXED_TIMES' && value.enabled && (!value.fixedTimes || !value.fixedTimes.length)) {
    return helpers.error('any.invalid');
  }
  return value;
});
function validate(schema, payload) { const result = schema.validate(payload, { abortEarly: false, stripUnknown: true }); return result.error ? { details: result.error.details } : { value: result.value }; }
module.exports = { agentIdSchema, pauseAgentSchema, createCommandSchema, heartbeatSchema, manualOrderImportSchema, manualAdsImportSchema, commandIdSchema, leaseSchema, renewSchema, completeSchema, listSchema, upsertOrderScheduleSchema, upsertFinanceScheduleSchema, upsertTrackingScheduleSchema, validate };
