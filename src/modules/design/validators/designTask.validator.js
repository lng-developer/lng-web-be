const Joi = require('joi');
const {
  ideaOutputKinds,
  designScoreLevels,
  designScoreStatuses,
  designTaskOutputTypes,
  designTaskDifficulties,
  designTaskPriorities,
  designTaskStatuses,
  designTaskTypes,
} = require('../constants/design.constants');

const designBatchSchema = Joi.object({
  field: Joi.string().valid('sku', 'asin', 'listingId').required(),
  values: Joi.array().required(),
});

const objectId = Joi.string().hex().length(24);
const psdStatuses = Object.freeze(['MISSING', 'PRESENT']);
const taskSortFields = Object.freeze(['createdAt', 'updatedAt', 'submittedAt', 'priority', 'status', 'urgency']);

function validate(schema, payload) {
  const result = schema.validate(payload, {
    abortEarly: false,
    stripUnknown: true,
    convert: true,
  });

  if (!result.error) return { value: result.value };

  return {
    value: result.value,
    details: result.error.details.map((detail) => ({
      message: detail.message,
      path: detail.path,
      type: detail.type,
    })),
  };
}

function normalizeSellerAlias(value, helpers) {
  if (value.sellerId && value.shopId && value.sellerId !== value.shopId) {
    return helpers.error('any.custom', { message: 'sellerId must match shopId when both are provided' });
  }
  if (value.sellerId && !value.shopId) value.shopId = value.sellerId;
  delete value.sellerId;
  return value;
}

const taskFilterQuery = {
  orderId: Joi.string().trim().max(160),
  search: Joi.string().trim().max(255),
  asin: Joi.string().trim().max(100),
  requireAsin: Joi.boolean(),
  etsyListingId: Joi.string().trim().max(100),
  salesChannelCode: Joi.string().trim().uppercase().valid('AMAZON', 'ETSY'),
  status: Joi.string().trim().uppercase().valid(...Object.values(designTaskStatuses)),
  taskType: Joi.string().trim().uppercase().valid(...Object.values(designTaskTypes)),
  listingId: objectId,
  sellerId: objectId,
  shopId: objectId,
  assignedDesignerId: objectId,
  unassigned: Joi.boolean(),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  priority: Joi.string().trim().uppercase().valid(...Object.values(designTaskPriorities)),
  psdStatus: Joi.string().trim().uppercase().valid(...psdStatuses),
  sortBy: Joi.string().trim().valid(...taskSortFields),
  sortOrder: Joi.string().trim().lowercase().valid('asc', 'desc'),
};

const listTasksQuerySchema = Joi.object({
  ...taskFilterQuery,
  view: Joi.string().valid('table', 'workbench'),
  sortBy: Joi.string().trim().valid(...taskSortFields, 'totalFileCount'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
}).custom(normalizeSellerAlias);

const asinSummaryQuerySchema = listTasksQuerySchema.keys({
  sortBy: Joi.string().trim().valid('asin', 'taskCount', 'productionTaskCount', 'totalFileCount', 'scaledFileCount', 'pendingFileCount', 'urgency'),
});

const exportTasksQuerySchema = Joi.object({
  ...taskFilterQuery,
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(5000).default(5000),
}).custom(normalizeSellerAlias);

const workloadQuerySchema = Joi.object({
  ...taskFilterQuery,
}).custom(normalizeSellerAlias);

const assigneesQuerySchema = Joi.object({
  designTeamId: objectId,
  taskType: Joi.string().trim().uppercase().valid(...Object.values(designTaskTypes)),
  search: Joi.string().trim().max(200),
}).custom(normalizeSellerAlias);

const psdTemplateCandidatesQuerySchema = Joi.object({
  search: Joi.string().trim().max(200),
  sellerId: objectId,
  shopId: objectId,
  salesChannelCode: Joi.string().trim().uppercase(),
  marketplaceCode: Joi.string().trim().uppercase(),
  productTypeGroupId: objectId,
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
}).custom(normalizeSellerAlias);

const genericTaskTypes = [
  designTaskTypes.MOCKUP,
  designTaskTypes.PNG_ASSET,
  designTaskTypes.IDEA,
  designTaskTypes.CLONE,
];
const genericOutputTypes = Object.values(designTaskOutputTypes)
  .filter((type) => type !== designTaskOutputTypes.PSD_TEMPLATE);

const createTaskSchema = Joi.object({
  listingId: objectId.required(),
  targetListingId: objectId,
  sourceListingId: objectId,
  sourceInternalTemplateId: objectId,
  taskType: Joi.string().trim().uppercase().valid(...genericTaskTypes).required(),
  brief: Joi.string().trim().max(2000).allow(null, ''),
  referenceAssetIds: Joi.array().items(objectId).unique().default([]),
  expectedOutputs: Joi.array()
    .items(Joi.string().trim().uppercase().valid(...genericOutputTypes))
    .unique()
    .default([]),
  priority: Joi.string().trim().uppercase().valid(...Object.values(designTaskPriorities)),
  note: Joi.string().trim().max(1000).allow(null, ''),
}).custom((value, helpers) => {
  if (value.taskType === designTaskTypes.IDEA && !String(value.brief || '').trim()) {
    return helpers.error('any.custom', { message: 'brief is required for IDEA task' });
  }
  if (
    value.taskType === designTaskTypes.CLONE
    && !value.sourceListingId
    && !value.sourceInternalTemplateId
  ) {
    return helpers.error('any.custom', {
      message: 'sourceListingId or sourceInternalTemplateId is required for CLONE task',
    });
  }
  if ([designTaskTypes.MOCKUP, designTaskTypes.PNG_ASSET].includes(value.taskType)
    && !value.expectedOutputs.includes(value.taskType)) value.expectedOutputs.push(value.taskType);
  return value;
});

const strict = fields => Joi.object(fields).prefs({ stripUnknown: false }).required();
const ideaUploadSchema = strict({
  purpose: Joi.string().valid('IDEA_REFERENCE', 'IDEA_OUTPUT').required(),
  taskId: objectId.when('purpose', { is: 'IDEA_OUTPUT', then: Joi.required(), otherwise: Joi.forbidden() }),
});
const ideaDifficulty = Joi.string().trim().uppercase().valid(...Object.values(designTaskDifficulties));
const ideaQuery = {
  salesChannelCode: taskFilterQuery.salesChannelCode,
  taskType: Joi.string().trim().uppercase().valid('IDEA').required(),
  ideaScope: Joi.string().valid('TEAM').strip(), // Accept older clients without using their scope.
  ownerTeamId: objectId, designTeamId: objectId, requestedByAccountId: objectId, assignedDesignerId: objectId,
  search: taskFilterQuery.search, priority: taskFilterQuery.priority, difficulty: ideaDifficulty,
  dateFrom: taskFilterQuery.dateFrom, dateTo: taskFilterQuery.dateTo,
};
const ideaSummarySchema = strict(ideaQuery);
const ideaListSchema = strict({
  ...ideaQuery,
  status: taskFilterQuery.status,
  sortBy: Joi.string().trim().valid('dueAt', 'createdAt', 'difficulty'),
  sortOrder: Joi.string().trim().lowercase().valid('asc', 'desc'),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
});
const ideaFields = {
  title: Joi.string().trim().min(1).max(160), brief: Joi.string().trim().min(1).max(2000),
  productTypeGroupId: objectId, priority: taskFilterQuery.priority, difficulty: ideaDifficulty,
  requestedOutputs: Joi.array().items(Joi.string().valid(...ideaOutputKinds)).unique(),
  referenceAssetIds: Joi.array().items(objectId.lowercase()).unique().max(10),
  referenceLink: Joi.string().trim().uri({ scheme: ['https'] }).max(2048).allow(null),
  dueAt: Joi.date().iso().allow(null),
};
const revision = Joi.number().integer().min(0).required();
const createIdeaSchema = strict({
  salesChannelCode: taskFilterQuery.salesChannelCode,
  ...ideaFields, taskType: Joi.string().valid('IDEA').required(), ownerTeamId: objectId, designTeamId: objectId,
}).fork('brief', field => field.required());
const editIdeaSchema = strict({ revision, ...ideaFields }).min(2);

const ideaActions = {
  assign: strict({ revision, assignedDesignerId: objectId.required(), difficulty: ideaDifficulty }),
  start: strict({ revision }),
  submit: strict({
    revision,
    outputs: Joi.array().items(strict({
      kind: Joi.string().valid(...ideaOutputKinds).required(), assetId: objectId.lowercase().required(),
    })).unique('assetId').min(1).required(),
    note: Joi.string().trim().max(1000).allow(null, ''),
  }),
  approve: strict({ revision, submissionId: objectId.required(), approvedAssetId: objectId.required(), difficulty: ideaDifficulty }),
  reject: strict({ revision, submissionId: objectId.required(), rejectReason: Joi.string().trim().min(1).max(1000).required() }),
  cancel: strict({ revision, cancelReason: Joi.string().trim().min(1).max(1000).required() }),
};

const assignTaskSchema = Joi.object({
  assignedDesignerId: objectId.required(),
  note: Joi.string().trim().max(1000).allow(null, ''),
});

const bulkAssignTasksSchema = Joi.object({
  taskIds: Joi.array().items(objectId).unique().min(1).max(100).required(),
  assignedDesignerId: objectId.required(),
});

const noteOnlySchema = Joi.object({
  note: Joi.string().trim().max(1000).allow(null, ''),
});

const bulkCreatePsdTasksFromListingsSchema = Joi.object({
  listingIds: Joi.array().items(objectId).unique().min(1).max(100),
  filters: Joi.object({
    shopId: objectId,
    salesChannelCode: Joi.string().trim().uppercase(),
    marketplaceCode: Joi.string().trim().uppercase(),
    productTypeGroupId: objectId,
  }).min(1),
  limit: Joi.number().integer().min(1).max(100).default(100),
  note: Joi.string().trim().max(1000).allow(null, ''),
}).xor('listingIds', 'filters');

const submitTaskSchema = Joi.object({
  outputs: ideaActions.submit.extract('outputs').optional(),
  submittedAssetIds: Joi.array().items(objectId.lowercase()).unique().min(1).required(),
  note: Joi.string().trim().max(1000).allow(null, ''),
});

const approveTaskSchema = Joi.object({
  approvedAssetId: objectId.required(),
  submissionId: objectId,
  version: Joi.number().integer().min(1),
}).nand('submissionId', 'version');

const rejectTaskSchema = Joi.object({
  rejectReason: Joi.string().trim().min(1).max(1000).required(),
  submissionId: objectId,
  version: Joi.number().integer().min(1),
}).nand('submissionId', 'version');

const cancelTaskSchema = Joi.object({
  cancelReason: Joi.string().trim().min(1).max(1000).required(),
});

const updateTaskPrioritySchema = Joi.object({
  priority: Joi.string().trim().uppercase().valid(...Object.values(designTaskPriorities)).required(),
});

const scoreSummaryQuerySchema = Joi.object({
  designerId: objectId,
  teamId: objectId,
  departmentId: objectId,
  taskType: Joi.string().trim().uppercase().valid(...Object.values(designTaskTypes)),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
}).custom((value, helpers) => {
  if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
    return helpers.error('any.custom', { message: 'dateFrom must not be after dateTo' });
  }
  return value;
});

const submissionScoresQuerySchema = Joi.object({
  search: Joi.string().trim().max(200),
  designerId: objectId,
  scoreLevel: Joi.string()
    .trim()
    .uppercase()
    .valid(...Object.values(designScoreLevels)),
  scoreStatus: Joi.string()
    .trim()
    .uppercase()
    .valid('ALL', ...Object.values(designScoreStatuses))
    .default('ACTIVE'),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  sortBy: Joi.string().trim().valid('scoredAt', 'finalPoints', 'updatedAt'),
  sortOrder: Joi.string().trim().lowercase().valid('asc', 'desc'),
});

const psdFilesQuerySchema = Joi.object({
  search: Joi.string().trim().max(255),
  role: Joi.string().trim().uppercase().valid('REFERENCE', 'SUBMISSION', 'APPROVED'),
  designerId: objectId,
  submitterId: objectId,
  salesChannelCode: Joi.string().trim().uppercase().valid('AMAZON', 'ETSY'),
  taskStatus: Joi.string()
    .trim()
    .uppercase()
    .valid(...Object.values(designTaskStatuses)),
  dateFrom: Joi.date().iso(),
  dateTo: Joi.date().iso(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  sortBy: Joi.string().trim().valid('createdAt', 'submittedAt'),
  sortOrder: Joi.string().trim().lowercase().valid('asc', 'desc'),
});

const designFilesQuerySchema = psdFilesQuerySchema.keys({
  taskType: Joi.string().trim().uppercase().valid(...Object.values(designTaskTypes)),
});

const overrideSubmissionScoreParamsSchema = Joi.object({
  scoreId: objectId.required(),
});

const overrideSubmissionScoreSchema = Joi.object({
  points: Joi.number().min(0).required(),
  scoreLevel: Joi.string().trim().uppercase().valid(...Object.values(designScoreLevels)),
  overrideReason: Joi.string().trim().min(2).max(500).required(),
});

const voidSubmissionScoreParamsSchema = Joi.object({
  taskId: objectId.required(),
  submissionId: objectId.required(),
  assetId: objectId.required(),
});

const voidSubmissionScoreSchema = Joi.object({
  voidReason: Joi.string().trim().min(2).max(500).required(),
});

module.exports = {
  ideaUploadSchema, ideaActions,
  createIdeaSchema, editIdeaSchema, ideaListSchema, ideaSummarySchema,
  designBatchSchema,
  asinSummaryQuerySchema,
  approveTaskSchema,
  assigneesQuerySchema,
  assignTaskSchema,
  bulkAssignTasksSchema,
  bulkCreatePsdTasksFromListingsSchema,
  cancelTaskSchema,
  createTaskSchema,
  exportTasksQuerySchema,
  listTasksQuerySchema,
  noteOnlySchema,
  overrideSubmissionScoreParamsSchema,
  overrideSubmissionScoreSchema,
  psdFilesQuerySchema,
  designFilesQuerySchema,
  psdTemplateCandidatesQuerySchema,
  rejectTaskSchema,
  scoreSummaryQuerySchema,
  submissionScoresQuerySchema,
  submitTaskSchema,
  updateTaskPrioritySchema,
  validate,
  voidSubmissionScoreParamsSchema,
  voidSubmissionScoreSchema,
  workloadQuerySchema,
};
