const readLargePage = require('../../../shared/utils/readLargePage');
const shareInFlight = require('../../../shared/utils/shareInFlight');
const DesignTask = require('../models/designTask.model');
const mongoose = require('mongoose');
const {
  activeDesignTaskStatuses,
  designTaskStatuses,
  designTaskTypes,
} = require('../constants/design.constants');
const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');
const { buildCodePrefixRegex, escapeRegex, normalizeSearchTerm } = require('../../../shared/utils/search');

const SORT_FIELDS = Object.freeze(['createdAt', 'updatedAt', 'submittedAt', 'priority', 'status', 'dueAt', 'difficulty']);
const pendingIdeaPages = new Map();

function emptyFilter() {
  return { _id: null };
}

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function fileDateUpperBound(value) {
  const date = new Date(value);
  // Date-only clients use an inclusive UTC day. ISO timestamps already contain a boundary.
  if (date.toISOString().endsWith('T00:00:00.000Z')) date.setUTCHours(23, 59, 59, 999);
  return date;
}

function batchFilter({ field, values }) {
  if (field === 'listingId') {
    return { $or: [
      { 'listingSnapshot.etsyListingId': { $in: values } },
      { listingId: { $in: values.filter(value => mongoose.isObjectIdOrHexString(value)).map(toObjectId) } },
    ] };
  }
  return { [`listingSnapshot.${field}`]: { $in: values } };
}

// Compute matches only after the list's access, status and file filters are applied.
function matchStages({ field, values }) {
  const fields = field === 'listingId'
    ? ['$listingSnapshot.etsyListingId', { $toString: '$listingId' }]
    : [`$listingSnapshot.${field}`];
  return [
    { $project: { value: fields } },
    { $unwind: '$value' },
    { $match: { value: { $in: values } } },
    { $group: { _id: '$value' } },
  ];
}

function matchResult(batchSearch, matches = []) {
  if (!batchSearch) return {};
  const visible = new Set(matches.map(row => row._id));
  return { batchMatched: batchSearch.values.filter(value => visible.has(value)) };
}

function ideaAccessFilter(scope = {}) {
  if (scope.allDesign) return {};
  const grants = [];
  if (scope.requesterId) grants.push({ requestedByAccountId: toObjectId(scope.requesterId) });
  if (scope.ownerTeamIds?.length) grants.push({ ownerTeamId: { $in: scope.ownerTeamIds.map(toObjectId) } });
  if (scope.designTeamIds?.length) grants.push({ designTeamId: { $in: scope.designTeamIds.map(toObjectId) } });
  if (scope.workerId && scope.workerTeamIds?.length) grants.push({
    designTeamId: { $in: scope.workerTeamIds.map(toObjectId) },
    assignedDesignerId: toObjectId(scope.workerId),
  });
  return grants.length ? { $and: [{ $or: grants }] } : emptyFilter();
}

function buildFilter(query = {}) {
  const teamIdea = query.ideaScope === 'TEAM' && query.taskType === designTaskTypes.IDEA;
  const filter = teamIdea
    ? { ideaScope: 'TEAM', ...ideaAccessFilter(query.ideaAccess) }
    : { ideaScope: { $ne: 'TEAM' } };
  if (teamIdea && query.ownerTeamId) filter.ownerTeamId = toObjectId(query.ownerTeamId);
  if (teamIdea && query.designTeamId) filter.designTeamId = toObjectId(query.designTeamId);
  if (query.sellerRequestedByAccountId) filter.$and = [{ $or: [
    { requestedByAccountId: toObjectId(query.sellerRequestedByAccountId) },
    { listingId: { $in: (query.sellerListingIds || []).map(toObjectId) } },
  ] }];
  if (query.batchSearch) (filter.$and ??= []).push(batchFilter(query.batchSearch));
  if (query.status) filter.status = query.status;
  if (query.salesChannelCode) {
    // Earlier team Ideas have no channel and remain visible in both queues.
    if (teamIdea) filter.salesChannelCode = { $in: [query.salesChannelCode, null] };
    else filter['listingSnapshot.salesChannelCode'] = query.salesChannelCode;
  }
  if (query.taskType) filter.taskType = query.taskType;
  if (query.priority) filter.priority = query.priority;
  if (query.difficulty) {
    filter.difficulty = query.difficulty === 'NORMAL' ? { $in: ['NORMAL', null] } : query.difficulty;
  }
  if (query.psdStatus) filter['listingSnapshot.psdStatus'] = query.psdStatus;
  if (query.asin) filter['listingSnapshot.asin'] = query.asin;
  if (query.asins) filter['listingSnapshot.asin'] = { $in: query.asin ? query.asins.filter((asin) => asin === query.asin) : query.asins };
  if (query.requireAsin) (filter.$and ??= []).push({ 'listingSnapshot.asin': /\S/ });
  if (query.etsyListingId) filter['listingSnapshot.etsyListingId'] = query.etsyListingId;
  if (query.listingId) filter.listingId = toObjectId(query.listingId);
  if (query.listingIds) {
    if (!query.listingIds.length) return emptyFilter();
    filter.listingId = { $in: query.listingIds.map(toObjectId) };
  }
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds) {
    if (!query.shopIds.length) return emptyFilter();
    filter.shopId = { $in: query.shopIds.map(toObjectId) };
  }
  if (query.claimableBy) (filter.$and ??= []).push({ $or: [
    { assignedDesignerId: toObjectId(query.claimableBy) },
    { assignedDesignerId: null, status: { $in: [designTaskStatuses.REQUESTED, designTaskStatuses.OPEN] } },
  ] });
  if (query.scopedMemberIds) {
    if (!query.scopedMemberIds.length) return emptyFilter();
    const memberOids = query.scopedMemberIds.map(toObjectId);
    const sellerSkuRegex = buildCodePrefixRegex(query.scopedSellerCodes);
    (filter.$and ??= []).push({
      $or: [
        { assignedDesignerId: { $in: [...memberOids, ...(query.includeUnassignedDesigner ? [null] : [])] } },
        { requestedByAccountId: { $in: memberOids } },
        ...(sellerSkuRegex ? [{ 'listingSnapshot.sku': sellerSkuRegex }] : []),
      ],
    });
  }
  if (query.assignedDesignerId) filter.assignedDesignerId = toObjectId(query.assignedDesignerId);
  if (query.assignedDesignerIds) {
    if (!query.assignedDesignerIds.length) return emptyFilter();
    filter.assignedDesignerId = {
      $in: [
        ...query.assignedDesignerIds.map(toObjectId),
        ...(query.includeUnassignedDesigner ? [null] : []),
      ],
    };
  }
  if (query.unassigned) {
    if (query.assignedDesignerId || (query.assignedDesignerIds && !query.includeUnassignedDesigner)) return emptyFilter();
    filter.assignedDesignerId = null;
  }
  if (query.requestedByAccountId) filter.requestedByAccountId = toObjectId(query.requestedByAccountId);
  if (query.requestedByAccountIds) {
    if (!query.requestedByAccountIds.length) return emptyFilter();
    filter.requestedByAccountId = { $in: query.requestedByAccountIds.map(toObjectId) };
  }
  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) filter.createdAt.$gte = new Date(query.dateFrom);
    if (query.dateTo) filter.createdAt.$lte = new Date(query.dateTo);
  }
  const normalizedSearch = normalizeSearchTerm(query.search, { maxLength: 255 });
  if (teamIdea && normalizedSearch) {
    const pattern = new RegExp(escapeRegex(normalizedSearch), 'i');
    filter.$or = [{ title: pattern }, { brief: pattern }];
    if (mongoose.isObjectIdOrHexString(normalizedSearch)) filter.$or.push({ _id: toObjectId(normalizedSearch) });
    return filter;
  }
  const searchRegex = normalizedSearch && new RegExp('^' + escapeRegex(normalizedSearch), 'i');
  if (searchRegex) {
    filter.$or = [
      ...(mongoose.Types.ObjectId.isValid(normalizedSearch) ? [{ _id: toObjectId(normalizedSearch) }, { listingId: toObjectId(normalizedSearch) }] : []),
      { 'listingSnapshot.asin': searchRegex },
      { 'listingSnapshot.etsyListingId': searchRegex },
      { 'listingSnapshot.sku': searchRegex },
      { 'listingSnapshot.title': searchRegex },
    ];
  }
  return filter;
}

function buildSort(query = {}) {
  const isAllowedSort = SORT_FIELDS.includes(query.sortBy);
  const sortBy = isAllowedSort ? query.sortBy : 'updatedAt';
  if (!isAllowedSort) return { updatedAt: -1, _id: -1 };
  const direction = query.sortOrder === 'asc' ? 1 : -1;
  return { [sortBy]: direction, _id: direction };
}

async function create(payload) {
  const task = await DesignTask.create(payload);
  return task.toObject();
}

async function findById(taskId) {
  return DesignTask.findById(taskId).lean();
}

async function findActiveByListingAndType(listingId, taskType) {
  return DesignTask.findOne({
    listingId,
    taskType,
    status: { $in: activeDesignTaskStatuses },
  }).lean();
}

async function findActiveByListingVariantAndType(listingVariantId, taskType) {
  return DesignTask.findOne({
    listingVariantId,
    taskType,
    status: { $in: activeDesignTaskStatuses },
  }).lean();
}

async function findActiveListingIdsByType(listingIds = [], taskType) {
  const ids = [...new Set((listingIds || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  const tasks = await DesignTask.find({
    listingId: { $in: ids.map(toObjectId) },
    taskType,
    status: { $in: activeDesignTaskStatuses },
  }).select('listingId').lean();
  return [...new Set((tasks || []).map((task) => String(task.listingId)).filter(Boolean))];
}

const AUTO_CANCELABLE_PSD_TASK_STATUSES = [
  designTaskStatuses.REQUESTED,
  designTaskStatuses.OPEN,
  designTaskStatuses.ASSIGNED,
];

async function findCancelableAutoRequestedPsdTasksByListing(listingId) {
  if (!listingId) return [];
  return DesignTask.find({
    listingId: toObjectId(listingId),
    taskType: designTaskTypes.PSD_TEMPLATE,
    status: { $in: AUTO_CANCELABLE_PSD_TASK_STATUSES },
    $or: [
      { orderId: { $ne: null } },
      { orderItemId: { $ne: null } },
    ],
  }).lean();
}

// Only the visible submission is needed for the row preview, download and approval controls.
const submissions = { $ifNull: ['$submissions', []] };
const hasSubmissions = { $gt: [{ $size: submissions }, 0] };
const workbenchProjection = {
  submittedBy: 1, startedAt: 1, expectedOutputs: 1,
  taskType: 1, status: 1, priority: 1, listingId: 1, targetListingId: 1, shopId: 1,
  assignedDesignerId: 1, requestedByAccountId: 1, createdAt: 1, updatedAt: 1, approvedAssetId: 1,
  'listingSnapshot.sku': 1, 'listingSnapshot.title': 1, 'listingSnapshot.salesChannelCode': 1,
  'listingSnapshot.asin': 1, 'listingSnapshot.etsyListingId': 1, 'listingSnapshot.psdStatus': 1,
  'listingSnapshot.productImageUrl': 1, 'listingSnapshot.productTypeName': 1,
  brief: { $cond: [{ $eq: ['$taskType', 'IDEA'] }, '$brief', '$$REMOVE'] },
  referenceAssetIds: { $slice: [{ $ifNull: ['$referenceAssetIds', []] }, 1] },
  // Legacy tasks without versioned submissions store their note and files on the task.
  submittedAssetIds: { $cond: [hasSubmissions, '$$REMOVE', '$submittedAssetIds'] },
  submittedBy: { $cond: [hasSubmissions, '$$REMOVE', '$submittedBy'] },
  note: { $cond: [hasSubmissions, '$$REMOVE', '$note'] },
  submissions: { $let: {
    vars: { latest: { $reduce: {
      input: submissions, initialValue: null,
      in: { $cond: [{ $and: [
        { $ne: ['$$this.status', 'REMOVED'] },
        { $or: [{ $eq: ['$$value', null] }, { $gt: ['$$this.version', '$$value.version'] }] },
      ] }, '$$this', '$$value'] },
    } } },
    in: { $cond: ['$$latest', [{
      version: '$$latest.version', outputs: '$$latest.outputs', assetIds: '$$latest.assetIds', status: '$$latest.status',
      approvedAssetId: '$$latest.approvedAssetId', note: '$$latest.note', submittedBy: '$$latest.submittedBy',
    }], []] },
  } },
};

async function list(query = {}, { paginate = true, maxLimit = 100 } = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit });
  const filter = buildFilter(query);
  const urgency = query.sortBy === 'urgency';
  const dueSort = query.sortBy === 'dueAt';
  const difficultySort = query.sortBy === 'difficulty';
  const direction = query.sortOrder === 'asc' ? 1 : -1;
  const computedSort = urgency || dueSort || difficultySort;
  const workbench = query.view === 'workbench';
  const sortStages = urgency
    ? [
      { $set: { queueClosed: { $cond: [{ $in: ['$status', ['APPROVED', 'CANCELLED']] }, 1, 0] }, queuePriority: { $indexOfArray: [['URGENT', 'HIGH', 'NORMAL', 'LOW'], { $ifNull: ['$priority', 'NORMAL'] }] } } },
      { $sort: { queueClosed: 1, queuePriority: 1, createdAt: 1, _id: 1 } },
    ]
    : dueSort
      ? [
        { $set: { sortMissing: { $cond: [{ $eq: [{ $ifNull: ['$dueAt', null] }, null] }, 1, 0] } } },
        { $sort: { sortMissing: 1, dueAt: direction, createdAt: -1, _id: -1 } },
      ]
      : difficultySort
        ? [
          { $set: { sortRank: { $indexOfArray: [['EASY', 'NORMAL', 'HARD', 'SPECIAL'], { $ifNull: ['$difficulty', 'NORMAL'] }] } } },
          { $sort: { sortRank: direction, createdAt: -1, _id: -1 } },
        ]
        : [{ $sort: buildSort(query) }];
  const readPage = (fields = workbench ? workbenchProjection : undefined) => computedSort || workbench ? DesignTask.aggregate([
      { $match: filter },
      ...sortStages,
      ...(paginate ? [{ $skip: getPaginationOffset({ page, limit }) }, { $limit: limit }] : []),
      ...(fields ? [{ $project: fields }] : [{ $unset: ['queueClosed', 'queuePriority', 'sortMissing', 'sortRank'] }]),
    ]) : (fields ? DesignTask.find(filter, fields) : DesignTask.find(filter))
      .sort(buildSort(query))
      .skip(paginate ? getPaginationOffset({ page, limit }) : 0)
      .limit(paginate ? limit : 0)
      .lean();
  async function read() {
    const [items, total, matches] = await Promise.all([
      readLargePage(paginate ? limit : 0, readPage, ids => {
        const scoped = { $and: [filter, { _id: { $in: ids } }] };
        if (workbench) return DesignTask.aggregate([{ $match: scoped }, { $project: workbenchProjection }]);
        return computedSort ? DesignTask.aggregate([{ $match: scoped }]) : DesignTask.find(scoped).lean();
      }),
      DesignTask.countDocuments(filter),
      query.batchSearch && DesignTask.aggregate([{ $match: filter }, ...matchStages(query.batchSearch)]),
    ]);
    return { ...toPaginatedResult({ items, total, page, limit }), ...matchResult(query.batchSearch, matches) };
  }

  if (!paginate || query.taskType !== designTaskTypes.IDEA) return read();
  const key = mongoose.mongo.BSON.EJSON.stringify({
    filter, sort: buildSort(query), sortBy: query.sortBy || null, sortOrder: query.sortOrder || null, urgency, workbench, page, limit,
  });
  return shareInFlight(pendingIdeaPages, key, read);
}

function listAsinGroups(query = {}, options = {}) {
  return listListingGroups(query, options);
}

async function listListingGroups(query = {}, { paginate = true, salesChannelCode = 'AMAZON', externalIds } = {}) {
  const field = salesChannelCode === 'ETSY' ? 'etsyListingId' : 'asin';
  const identifierPath = `listingSnapshot.${field}`;
  const { page, limit } = normalizePagination(query);
  const filters = [
    { $match: buildFilter({ ...query, taskType: designTaskTypes.PSD_TEMPLATE }) },
    { $match: { [identifierPath]: { $type: 'string', $ne: '', ...(externalIds ? { $in: externalIds } : {}) },
      'listingSnapshot.salesChannelCode': salesChannelCode } },
  ];
  const [result] = await DesignTask.aggregate([
    ...filters,
    { $group: { _id: `$${identifierPath}`, taskCount: { $sum: 1 },
      listings: { $addToSet: { listingId: { $ifNull: ['$targetListingId', '$listingId'] }, shopId: '$shopId' } } } },
    { $sort: { _id: query.sortOrder === 'desc' ? -1 : 1 } },
    { $facet: { items: paginate ? [{ $skip: getPaginationOffset({ page, limit }) }, { $limit: limit }] : [],
      total: [{ $count: 'count' }] } },
  ]);
  const matches = query.batchSearch && await DesignTask.aggregate([...filters, ...matchStages(query.batchSearch)]);
  return { items: result?.items || [], page, limit, total: result?.total?.[0]?.count || 0,
    ...matchResult(query.batchSearch, matches) };
}

function countStatus(status) {
  return { $sum: { $cond: [{ $eq: ['$status', status] }, 1, 0] } };
}

async function getWorkload(query = {}) {
  const filter = buildFilter(query);
  const [result = {}] = await DesignTask.aggregate([
    { $match: filter },
    {
      $facet: {
        ...(query.ideaScope === 'TEAM' && {
          filters: [{ $group: {
            _id: null, ownerTeams: { $addToSet: '$ownerTeamId' }, designTeams: { $addToSet: '$designTeamId' },
            sellers: { $addToSet: '$requestedByAccountId' }, designers: { $addToSet: '$assignedDesignerId' },
          } }],
        }),
        statusCounts: [
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ],
        taskTypeCounts: [
          { $group: { _id: '$taskType', count: { $sum: 1 } } },
        ],
        byDesigner: [
          { $match: { assignedDesignerId: { $ne: null } } },
          {
            $group: {
              _id: '$assignedDesignerId',
              requested: countStatus(designTaskStatuses.REQUESTED),
              open: countStatus(designTaskStatuses.OPEN),
              inProgress: countStatus(designTaskStatuses.IN_PROGRESS),
              submitted: countStatus(designTaskStatuses.SUBMITTED),
              approved: countStatus(designTaskStatuses.APPROVED),
              rejected: countStatus(designTaskStatuses.REJECTED),
              totalActive: {
                $sum: {
                  $cond: [{ $in: ['$status', activeDesignTaskStatuses] }, 1, 0],
                },
              },
              oldestActiveTaskAt: {
                $min: {
                  $cond: [{ $in: ['$status', activeDesignTaskStatuses] }, '$createdAt', null],
                },
              },
            },
          },
          { $sort: { totalActive: -1, _id: 1 } },
        ],
        unassigned: [
          { $match: { assignedDesignerId: null } },
          { $count: 'count' },
        ],
      },
    },
  ]);

  const byStatus = Object.fromEntries((result.statusCounts || []).map((row) => [row._id, row.count]));
  const byTaskType = Object.fromEntries((result.taskTypeCounts || []).map((row) => [row._id, row.count]));
  const unassignedCount = result.unassigned?.[0]?.count || 0;

  return {
    ...(query.ideaScope === 'TEAM' && { filters: result.filters?.[0] || {} }),
    totals: {
      byStatus,
      byTaskType,
      unassignedCount,
      activeCount: activeDesignTaskStatuses.reduce((sum, status) => sum + (byStatus[status] || 0), 0),
      requestedCount: byStatus[designTaskStatuses.REQUESTED] || 0,
      submittedCount: byStatus[designTaskStatuses.SUBMITTED] || 0,
      approvedCount: byStatus[designTaskStatuses.APPROVED] || 0,
      rejectedCount: byStatus[designTaskStatuses.REJECTED] || 0,
    },
    byDesigner: (result.byDesigner || []).map((row) => ({
      assignedDesignerId: row._id === null || row._id === undefined ? null : String(row._id),
      requested: row.requested || 0,
      open: row.open || 0,
      inProgress: row.inProgress || 0,
      submitted: row.submitted || 0,
      approved: row.approved || 0,
      rejected: row.rejected || 0,
      totalActive: row.totalActive || 0,
      oldestActiveTaskAt: row.oldestActiveTaskAt || null,
    })),
  };
}

async function countActiveByDesigner(query = {}) {
  const { status, assignedDesignerId, unassigned, ...filterQuery } = query;
  const filter = {
    ...buildFilter(filterQuery),
    status: { $in: activeDesignTaskStatuses },
    assignedDesignerId: { $ne: null },
  };
  const rows = await DesignTask.aggregate([
    { $match: filter },
    { $group: { _id: '$assignedDesignerId', activeTaskCount: { $sum: 1 } } },
  ]);
  return (rows || []).map((row) => ({
    assignedDesignerId: row._id === null || row._id === undefined ? null : String(row._id),
    activeTaskCount: row.activeTaskCount || 0,
  }));
}

async function listTaskFileLinks(query = {}, { exportLimit } = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const { search, dateFrom, dateTo, ...taskQuery } = query;
  const taskMatch = buildFilter({
    ...taskQuery,
    status: query.taskStatus,
  });
  const normalizedSearch = normalizeSearchTerm(search, { maxLength: 255 });
  const searchRegex = normalizedSearch && new RegExp('^' + escapeRegex(normalizedSearch), 'i');
  const basePipeline = [
    { $match: taskMatch },
    {
      $project: {
        taskType: 1,
        status: 1,
        title: 1,
        listingId: 1,
        listingSnapshot: 1,
        assignedDesignerId: 1,
        createdAt: 1,
        fileLinks: {
          $concatArrays: [
            {
              $map: {
                input: { $ifNull: ['$referenceAssetIds', []] },
                as: 'assetId',
                in: {
                  assetId: '$$assetId',
                  role: 'REFERENCE',
                  submissionId: null,
                  version: null,
                  linkedAt: '$createdAt',
                },
              },
            },
            {
              $reduce: {
                input: {
                  $cond: [
                    { $gt: [{ $size: { $ifNull: ['$submissions', []] } }, 0] },
                    { $filter: { input: '$submissions', cond: { $ne: ['$$this.status', 'REMOVED'] } } },
                    [{
                      version: 1,
                      assetIds: '$submittedAssetIds',
                      submittedBy: '$submittedBy',
                      submittedAt: '$submittedAt',
                      approvedAssetId: '$approvedAssetId',
                      approvedAt: '$approvedAt',
                    }],
                  ],
                },
                initialValue: [],
                in: {
                  $concatArrays: [
                    '$$value',
                    {
                      $map: {
                        input: { $ifNull: ['$$this.assetIds', []] },
                        as: 'assetId',
                        in: {
                          assetId: '$$assetId',
                          role: 'SUBMISSION',
                          submissionId: { $ifNull: ['$$this._id', null] },
                          submittedBy: '$$this.submittedBy',
                          submittedAt: '$$this.submittedAt',
                          version: '$$this.version',
                          linkedAt: '$$this.submittedAt',
                        },
                      },
                    },
                    {
                      $cond: [
                        { $ne: [{ $ifNull: ['$$this.approvedAssetId', null] }, null] },
                        [{
                          assetId: '$$this.approvedAssetId',
                          role: 'APPROVED',
                          submissionId: { $ifNull: ['$$this._id', null] },
                          submittedBy: '$$this.submittedBy',
                          submittedAt: '$$this.submittedAt',
                          version: '$$this.version',
                          linkedAt: '$$this.approvedAt',
                        }],
                        [],
                      ],
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
    { $unwind: '$fileLinks' },
    ...(dateFrom || dateTo
      ? [{
          $match: {
            'fileLinks.linkedAt': {
              ...(dateFrom ? { $gte: new Date(dateFrom) } : {}),
              ...(dateTo ? { $lte: fileDateUpperBound(dateTo) } : {}),
            },
          },
        }]
      : []),
    ...(searchRegex
      ? [{
          $match: {
            $or: [
              ...(mongoose.Types.ObjectId.isValid(normalizedSearch)
                ? [{ _id: toObjectId(normalizedSearch) }, { listingId: toObjectId(normalizedSearch) }]
                : []),
              { 'fileLinks.assetId': { $in: (query.matchingAssetIds || []).map(toObjectId) } },
              { 'listingSnapshot.sku': searchRegex },
              { 'listingSnapshot.asin': searchRegex },
              { 'listingSnapshot.etsyListingId': searchRegex },
              { 'listingSnapshot.title': searchRegex },
              { title: searchRegex },
            ],
          },
        }]
      : []),
    {
      $set: {
        linkIdentity: {
          $concat: [
            { $toString: '$fileLinks.assetId' },
            ':',
            '$fileLinks.role',
            ':',
            { $ifNull: [{ $toString: '$fileLinks.submissionId' }, 'task'] },
          ],
        },
      },
    },
  ];
  const direction = query.sortOrder === 'asc' ? 1 : -1;
  const sort = { $sort: { 'fileLinks.linkedAt': direction, _id: direction, linkIdentity: direction } };
  const roleFilter = query.role ? [{ $match: { 'fileLinks.role': query.role } }] : [];
  const submitterFilter = query.submitterId ? [{
    $match: { 'fileLinks.submittedBy': toObjectId(query.submitterId) },
  }] : [];
  if (exportLimit) {
    const items = await DesignTask.aggregate([
      ...basePipeline, ...submitterFilter, ...roleFilter, sort, { $limit: exportLimit },
    ]);
    return { items };
  }
  const [result = {}] = await DesignTask.aggregate([
    ...basePipeline,
    {
      $facet: {
        items: [
          ...submitterFilter,
          ...roleFilter,
          sort,
          { $skip: getPaginationOffset({ page, limit }) },
          { $limit: limit },
        ],
        ...(query.batchSearch && { matches: [...submitterFilter, ...roleFilter, ...matchStages(query.batchSearch)] }),
        byRole: [...submitterFilter, { $group: { _id: '$fileLinks.role', count: { $sum: 1 } } }],
        submitters: [
          { $match: { 'fileLinks.submittedBy': { $exists: true, $ne: null } } },
          { $group: { _id: '$fileLinks.submittedBy' } },
        ],
      },
    },
  ]);
  const byRole = Object.fromEntries((result.byRole || []).map(({ _id, count }) => [_id, count]));
  return {
    items: result.items || [],
    ...matchResult(query.batchSearch, result.matches),
    byRole,
    submitterIds: (result.submitters || []).map(({ _id }) => _id),
    total: query.role ? byRole[query.role] || 0 : Object.values(byRole).reduce((sum, count) => sum + count, 0),
    page,
    limit,
  };
}

async function updateById(taskId, patch, expected = {}) {
  return DesignTask.findOneAndUpdate(
    { ...expected, _id: taskId },
    expected.ideaScope === 'TEAM' ? { $set: patch, $inc: { revision: 1 } } : { $set: patch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

function listApprovedForWorkScore(limit, designTaskId) {
  return DesignTask.find({ ...(designTaskId && { _id: designTaskId }), status: designTaskStatuses.APPROVED, approvedAssetId: { $ne: null } })
    .sort({ _id: 1 }).limit(limit).lean();
}

function findApprovedPsdTaskByAsset(assetId, query) {
  return DesignTask.findOne({
    ...buildFilter(query),
    taskType: designTaskTypes.PSD_TEMPLATE,
    status: designTaskStatuses.APPROVED,
    approvedAssetId: toObjectId(assetId),
  }).select('taskType shopId listingId assignedDesignerId requestedByAccountId').lean();
}

async function findIdeaAssetLinks(assetId, scope) {
  return DesignTask.find({
    taskType: 'IDEA', ideaScope: 'TEAM', ...ideaAccessFilter(scope),
    $or: [{ referenceAssetIds: assetId }, { 'submissions.assetIds': assetId }],
  }).select('status ownerTeamId designTeamId requestedByAccountId assignedDesignerId referenceAssetIds submissions.assetIds submissions.status').lean();
}

function findTaskReferencingAsset(assetId, query) {
  const filter = buildFilter(query);
  return DesignTask.findOne({ ...filter, $and: [...(filter.$and || []), { $or: [
    { referenceAssetIds: toObjectId(assetId) }, { submittedAssetIds: toObjectId(assetId) },
    { approvedAssetId: toObjectId(assetId) }, { 'submissions.assetIds': toObjectId(assetId) },
    { 'submissions.approvedAssetId': toObjectId(assetId) },
  ] }] }).select('_id').lean();
}

module.exports = {
  listAsinGroups,
  listListingGroups,
  findTaskReferencingAsset,
  findIdeaAssetLinks,
  findApprovedPsdTaskByAsset,
  buildFilter,
  buildSort,
  countActiveByDesigner,
  create,
  findActiveByListingAndType,
  findActiveByListingVariantAndType,
  findActiveListingIdsByType,
  findCancelableAutoRequestedPsdTasksByListing,
  findById,
  getWorkload,
  list,
  listApprovedForWorkScore,
  listTaskFileLinks,
  updateById,
};
