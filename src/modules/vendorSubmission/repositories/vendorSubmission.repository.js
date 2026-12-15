const VendorSubmission = require('../models/vendorSubmission.model');
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');
const { rewriteStoredFields } = require('../../../shared/utils/rewriteStoredFields');
const mongoose = require('mongoose');
const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');
const { escapeRegex } = require('../../../shared/utils/search');
const { vendorSubmissionStatuses, twinklprintTerminalCostStatus } = require('../constants/vendorSubmission.constants');

const AUTOMATED_TRACKING_PROVIDERS = ['LENFUL', 'MERCHFOX', 'MERCHIZE', 'PRINTWAY', 'MANGOTEE', 'LNG_GROUP', 'BURGERPRINTS', 'TWINKLPRINT', 'BEEFUL'];
const packedSnapshotFields = ['fulfillmentOrder', 'fileChecks', 'vendorCostCenter'];

function packSnapshot(record) {
  const payloadSnapshot = packBsonFields(record.payloadSnapshot, packedSnapshotFields);
  return payloadSnapshot === record.payloadSnapshot ? record : { ...record, payloadSnapshot };
}

function packSubmissionSnapshot(record) {
  return process.env.VENDOR_SUBMISSION_PACKED_WRITE === 'true' ? packSnapshot(record) : record;
}

function readSubmissionSnapshot(record) {
  return record?.payloadSnapshot?._packedBson
    ? { ...record, payloadSnapshot: unpackBsonFields(record.payloadSnapshot) }
    : record;
}
function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function buildFilter(query = {}) {
  const filter = {};
  if (query.sellerOrderItemIds) filter.$and = [{ orderItemId: { $in: query.sellerOrderItemIds.map(toObjectId) } }];
  if (query.id) filter._id = toObjectId(query.id);
  if (query.status) filter.status = query.status;
  else filter.status = { $ne: vendorSubmissionStatuses.CANCELLED };
  if (query.productionTaskId) filter.productionTaskId = toObjectId(query.productionTaskId);
  if (query.orderId) filter.orderId = toObjectId(query.orderId);
  if (query.orderItemId) filter.orderItemId = toObjectId(query.orderItemId);
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds && query.shopIds.length) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.externalOrderId) {
    filter['payloadSnapshot.orderItem.externalOrderId'] = new RegExp(escapeRegex(String(query.externalOrderId).trim()), 'i');
  }
  if (query.vendorExternalOrderId) {
    const term = new RegExp(escapeRegex(String(query.vendorExternalOrderId).trim()), 'i');
    filter.$and = [...(filter.$and || []), { $or: [
      { vendorExternalOrderId: term }, { vendorOrderCode: term },
      { 'payloadSnapshot.merchizeExternalOrderId': term },
    ] }];
  }
  if (query.vendorId) {
    filter.$or = [
      { 'payloadSnapshot.vendorProduct.vendor.id': String(query.vendorId) },
      { 'payloadSnapshot.vendorProduct.vendor._id': String(query.vendorId) },
    ];
  }
  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) filter.createdAt.$gte = new Date(query.dateFrom);
    if (query.dateTo) {
      const value = query.dateTo;
      filter.createdAt.$lte = new Date(
        typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
          ? `${value}T23:59:59.999Z`
          : value,
      );
    }
  }
  return filter;
}

function buildTrackingFilter(query = {}) {
  const provider = String(query.provider || '').trim().toUpperCase();
  const allowedProviders = provider ? [provider] : AUTOMATED_TRACKING_PROVIDERS;
  const completeIdentity = {
    provider: { $in: allowedProviders },
    vendorExternalOrderId: { $nin: [null, ''] },
  };
  const legacyMangoteeIdentity = {
    provider: { $in: [null, ''] },
    vendorExternalOrderId: { $in: [null, ''] },
    'payloadSnapshot.vendorProduct.vendor.code': 'MANGOTEE',
    'payloadSnapshot.orderItem.externalOrderId': { $nin: [null, ''] },
  };
  const filter = {
    status: vendorSubmissionStatuses.SUBMITTED,
    'merchizeImport.stage': { $ne: 'HANDOFF' },
    $or: provider && provider !== 'MANGOTEE'
      ? [completeIdentity]
      : [completeIdentity, legacyMangoteeIdentity],
  };
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (query.shopIds && query.shopIds.length) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  return filter;
}

async function create(payload) {
  const submission = await VendorSubmission.create(packSubmissionSnapshot(payload));
  return readSubmissionSnapshot(submission.toObject());
}

const caseFields = 'replacesSubmissionId rematchRequested vendorProductId vendorCostCenterId _id orderId orderItemId shopId productionTaskId status submittedAt failedAt updatedAt selectionChangedAt '
  + 'payloadSnapshot.vendorClientOrderId payloadSnapshot.orderItem.externalOrderId payloadSnapshot.orderItemSnapshot.externalOrderId payloadSnapshot.externalOrderId '
  + 'provider vendorExternalOrderId submitAttemptCount payloadSnapshot.vendorProduct.vendor submittedResponse.errors.error submittedResponse.errors.code';

function latestForRematch(productionTaskId, session) {
  return VendorSubmission.findOne({ productionTaskId }).sort({ createdAt: -1, _id: -1 })
    .select(caseFields).session(session || null).lean();
}

async function listCaseDetails(submissionIds) {
  if (!submissionIds.length) return [];
  const rows = await VendorSubmission.find({ _id: { $in: submissionIds } })
    .select('_id orderId orderItemId shopId status payloadSnapshot.vendorProduct.code payloadSnapshot.vendorProduct.vendor').lean();
  return rows.map(({ payloadSnapshot, ...row }) => {
    const product = payloadSnapshot?.vendorProduct;
    const vendor = product?.vendor;
    return {
      ...row, vendorId: vendor?._id || vendor?.id || null, vendorName: vendor?.name || null,
      productCode: product?.code || null,
    };
  });
}

async function findCaseSubmission(id, { session } = {}) {
  const row = await VendorSubmission.findById(id).select(caseFields).session(session || null).lean();
  const vendor = row?.payloadSnapshot?.vendorProduct?.vendor;
  return row && { ...row, vendorId: vendor?._id || vendor?.id || null };
}

function listCaseSubmissions(orderId, { session } = {}) {
  return VendorSubmission.find({ orderId }).select(caseFields).session(session || null).lean();
}

async function ensureCaseDeadlineIndex({ apply = false } = {}) {
  const key = { status: 1, submittedAt: 1, _id: 1 };
  const name = 'case_submission_deadlines';
  if (apply === true) await VendorSubmission.collection.createIndex(key, { name });
  return { name, key, applied: apply === true };
}

function findTrackingDeadlineCandidates({ cutoff, cursor, limit }) {
  return VendorSubmission.find({
    status: vendorSubmissionStatuses.SUBMITTED,
    submittedAt: { $type: 'date', $lte: cutoff },
    ...(cursor && { $or: [
      { submittedAt: { $gt: cursor.submittedAt } },
      { submittedAt: cursor.submittedAt, _id: { $gt: cursor._id } },
    ] }),
  }).select('_id orderId orderItemId shopId submittedAt').sort({ submittedAt: 1, _id: 1 }).limit(limit).lean();
}

function recordSelectionChange(submission) {
  return VendorSubmission.findOneAndUpdate(
    { _id: submission._id, status: 'READY', __v: submission.__v ?? { $exists: false } },
    { $set: { selectionChangedAt: new Date() }, $inc: { __v: 1 } },
    { returnDocument: 'after' },
  ).select(caseFields).lean();
}

async function findById(submissionId) {
  return readSubmissionSnapshot(await VendorSubmission.findById(submissionId).lean());
}

// Polling needs vendor identity and BurgerPrints item allocation, not artwork or response history.
const trackingFields = {
  shopId: 1, orderId: 1, orderItemId: 1, status: 1, provider: 1,
  vendorExternalOrderId: 1, vendorOrderCode: 1,
  'payloadSnapshot.vendorProduct.vendor': 1,
  'payloadSnapshot.orderItem.externalOrderId': 1, 'payloadSnapshot.orderItem.quantity': 1,
  'payloadSnapshot.orderSnapshot.externalOrderId': 1, 'payloadSnapshot.orderItemSnapshot.externalOrderId': 1,
  'payloadSnapshot.externalOrderId': 1, 'payloadSnapshot.merchizeExternalOrderId': 1,
  'payloadSnapshot.vendorClientOrderId': 1, 'payloadSnapshot.bundledSubmissionIds': 1,
  'payloadSnapshot.fulfillQty': 1, 'payloadSnapshot.vendorCostCenter.sku': 1,
  // Older rows can have the SKU inside the packed cost center and the provider only in the snapshot.
  'payloadSnapshot._packedBson': { $cond: [
    { $in: ['$provider', AUTOMATED_TRACKING_PROVIDERS.filter(provider => provider !== 'BURGERPRINTS')] },
    '$$REMOVE', '$payloadSnapshot._packedBson',
  ] },
};

async function findTrackingContextById(submissionId) {
  return readSubmissionSnapshot(await VendorSubmission.findById(submissionId, trackingFields).lean());
}

async function listTrackingSiblingIds({ shopId, orderId, provider, vendorExternalOrderId }) {
  if (!shopId || !orderId || !provider || !vendorExternalOrderId) return [];
  const rows = await VendorSubmission.find({
    shopId, orderId, provider, vendorExternalOrderId, status: vendorSubmissionStatuses.SUBMITTED,
  }).select('_id').lean();
  return rows.map(row => String(row._id));
}

async function listCostBundle({ provider, vendorExternalOrderId, orderId, shopId }) {
  const items = await VendorSubmission.find({ provider, vendorExternalOrderId, orderId, shopId }).lean();
  return items.map(readSubmissionSnapshot);
}

function listPendingVendorCosts(limit, now, legacyCheckedBefore) {
  const eligibleProviders = [
    { provider: 'MANGOTEE' },
    { provider: { $in: ['BURGERPRINTS', 'MERCHIZE', 'TWINKLPRINT', 'BEEFUL'] }, 'payloadSnapshot.vendorClientOrderId': { $type: 'string', $ne: '' } },
  ];
  const terminalCost = { provider: 'TWINKLPRINT', 'submittedResponse.status': twinklprintTerminalCostStatus };
  return VendorSubmission.aggregate([
    { $match: {
      status: vendorSubmissionStatuses.SUBMITTED,
      vendorExternalOrderId: { $type: 'string', $nin: ['', /^ASAMPLE/i] },
      'vendorCost.totalAmount': null,
      $or: eligibleProviders,
      $nor: [terminalCost],
    } },
    { $group: {
      _id: { provider: '$provider', vendorExternalOrderId: '$vendorExternalOrderId', orderId: '$orderId', shopId: '$shopId' },
    } },
    { $lookup: {
      from: VendorSubmission.collection.name,
      localField: '_id.vendorExternalOrderId',
      foreignField: 'vendorExternalOrderId',
      let: { bundle: '$_id' },
      pipeline: [
        { $match: {
          status: vendorSubmissionStatuses.SUBMITTED,
          $or: eligibleProviders,
          $nor: [terminalCost],
          $expr: { $and: [
            { $eq: ['$provider', '$$bundle.provider'] },
            { $eq: ['$orderId', '$$bundle.orderId'] },
            { $eq: ['$shopId', '$$bundle.shopId'] },
          ] },
        } },
        { $sort: { _id: 1 } },
        { $limit: 1 },
        { $project: { provider: 1, vendorExternalOrderId: 1, orderId: 1, shopId: 1, status: 1,
          submittedAt: 1, vendorCostCheckedAt: 1, vendorCostNextCheckAt: 1, 'payloadSnapshot.vendorClientOrderId': 1,
        } },
      ],
      as: 'anchor',
    } },
    { $unwind: '$anchor' },
    { $match: { $or: [
      { 'anchor.vendorCostNextCheckAt': { $lte: now } },
      { 'anchor.vendorCostNextCheckAt': null, $or: [
        { 'anchor.vendorCostCheckedAt': null }, { 'anchor.vendorCostCheckedAt': { $lte: legacyCheckedBefore } },
      ] },
    ] } },
    { $sort: { 'anchor.vendorCostCheckedAt': 1, 'anchor.submittedAt': 1, 'anchor._id': 1 } },
    { $limit: limit },
    { $replaceWith: '$anchor' },
  ]);
}

function quarantineStaleClaim(id, claimedAt, now) {
  const reason = 'Worker stopped before the vendor outcome was recorded';
  return VendorSubmission.updateOne({ _id: id, status: 'SUBMITTING', submitClaimedAt: claimedAt || null,
    'merchizeImport.stage': { $ne: 'PENDING' } }, {
    $set: { status: 'NEEDS_REVIEW', failedAt: now, failureReason: reason },
    $push: { statusHistory: { status: 'NEEDS_REVIEW', at: now, reason } },
    $inc: { __v: 1 },
  });
}

function findQcDispatchState(productionTaskId) {
  return VendorSubmission.findOne({ productionTaskId, status: { $ne: 'CANCELLED' } })
    .select('_id orderId productionTaskId status submitClaimedAt merchizeImport').lean();
}

function findClaimedBundleOwner(submission, statuses = ['SUBMITTING', 'SUBMITTED', 'FAILED', 'NEEDS_REVIEW']) {
  return VendorSubmission.findOne({
    orderId: submission.orderId,
    $or: [
      { dispatchTaskIds: String(submission.productionTaskId) },
      ...(submission._id ? [{ 'payloadSnapshot.bundledSubmissionIds': String(submission._id) }] : []),
    ],
    submitClaimedAt: { $type: 'date' },
    status: { $in: statuses },
  }).select('_id status submitClaimedAt merchizeImport').lean();
}

async function listMerchizeImports(limit) {
  const rows = await VendorSubmission.find({
    provider: 'MERCHIZE',
    $or: [
      { status: 'SUBMITTING', 'merchizeImport.stage': 'PENDING', vendorOrderCode: null },
      { status: 'SUBMITTED', 'merchizeImport.stage': 'HANDOFF' },
    ],
    $expr: { $eq: ['$vendorExternalOrderId', '$merchizeImport.receiptId'] },
  }).sort({ updatedAt: 1, _id: 1 }).limit(limit).lean();
  return rows.map(readSubmissionSnapshot);
}

async function updateMerchizeImport(submission, patch) {
  const { receiptId, stage } = submission.merchizeImport;
  return readSubmissionSnapshot(await VendorSubmission.findOneAndUpdate({
    _id: submission._id,
    provider: 'MERCHIZE',
    status: submission.status,
    vendorExternalOrderId: receiptId,
    vendorOrderCode: submission.vendorOrderCode || null,
    'merchizeImport.receiptId': receiptId,
    'merchizeImport.stage': stage,
    ...(Number.isInteger(submission.__v) && { __v: submission.__v }),
  }, { $set: patch, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true }).lean());
}

async function findActiveByProductionTask(productionTaskId) {
  return readSubmissionSnapshot(await VendorSubmission.findOne({
    productionTaskId,
    status: { $ne: vendorSubmissionStatuses.CANCELLED },
  }).lean());
}

async function findByProductionTaskId(productionTaskId) {
  return readSubmissionSnapshot(await VendorSubmission.findOne({ productionTaskId }).sort({ updatedAt: -1 }).lean());
}

async function findByOrderItemId(orderItemId, { preferActive = false } = {}) {
  if (preferActive) {
    const active = await VendorSubmission.findOne({ orderItemId, status: { $ne: vendorSubmissionStatuses.CANCELLED } })
      .sort({ updatedAt: -1, _id: -1 }).lean();
    if (active) return readSubmissionSnapshot(active);
  }
  return readSubmissionSnapshot(await VendorSubmission.findOne({ orderItemId }).sort({ updatedAt: -1 }).lean());
}

async function listSubmittedHistoryForTracking(orderItemId) {
  const items = await VendorSubmission.find({
    orderItemId,
    $or: [
      { status: vendorSubmissionStatuses.SUBMITTED },
      { submittedAt: { $type: 'date' } },
      { vendorExternalOrderId: { $type: 'string', $ne: '' } },
    ],
  }).limit(2).lean();
  return items.map(readSubmissionSnapshot);
}

async function findByProviderExternalOrderId({ provider, vendorExternalOrderId, orderItemId }) {
  return readSubmissionSnapshot(await VendorSubmission.findOne({
    ...(orderItemId && { orderItemId }),
    provider: String(provider || '').trim().toUpperCase(),
    vendorExternalOrderId: String(vendorExternalOrderId || '').trim(),
    status: vendorSubmissionStatuses.SUBMITTED,
  }).sort({ updatedAt: -1 }).lean());
}

async function listLatestByProductionTaskIds(productionTaskIds = []) {
  const ids = [...new Set(productionTaskIds.map(toObjectId))];
  if (!ids.length) return [];
  const submissions = await VendorSubmission.find({ productionTaskId: { $in: ids } })
    .sort({ productionTaskId: 1, updatedAt: -1, _id: -1 })
    .select('_id productionTaskId status submittedAt failedAt failureReason updatedAt')
    .lean();
  const latestByTaskId = new Map();
  for (const submission of submissions) {
    const key = String(submission.productionTaskId);
    if (!latestByTaskId.has(key)) latestByTaskId.set(key, submission);
  }
  return [...latestByTaskId.values()];
}

async function list(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const filter = buildFilter(query);
  const [items, total] = await Promise.all([
    VendorSubmission.find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    VendorSubmission.countDocuments(filter),
  ]);
  return toPaginatedResult({ items: items.map(readSubmissionSnapshot), total, page, limit });
}

const fulfillmentFields = [
  'productionTaskId', 'orderId', 'orderItemId', 'shopId', 'fulfillmentPlanId', 'vendorProductId', 'vendorCostCenterId',
  'status', 'provider', 'submitClaimedAt', 'submitAttemptCount', 'vendorExternalOrderId', 'vendorOrderCode',
  'vendorCost', 'submittedBy', 'submittedAt', 'failedBy', 'failedAt', 'failureReason',
  'cancelledBy', 'cancelledAt', 'cancelReason', 'updatedAt',
  'payloadSnapshot.merchizeExternalOrderId', 'payloadSnapshot.vendorClientOrderId',
  'payloadSnapshot.orderSnapshot.externalOrderId', 'payloadSnapshot.externalOrderId', 'payloadSnapshot._packedBson',
  'payloadSnapshot.vendorProduct.name', 'payloadSnapshot.vendorProduct.code', 'payloadSnapshot.vendorProduct.vendorName',
  'payloadSnapshot.vendorProduct.vendor.id', 'payloadSnapshot.vendorProduct.vendor._id', 'payloadSnapshot.vendorProduct.vendor.name',
  'payloadSnapshot.vendorCostCenter.code', 'payloadSnapshot.vendorCostCenter.sku',
  ...['orderItem', 'orderItemSnapshot', 'listing', 'listingSnapshot'].flatMap((key) =>
    ['externalOrderId', 'title', 'sku'].map((field) => `payloadSnapshot.${key}.${field}`)),
];

const fulfillmentTableFields = [
  'orderId', 'orderItemId', 'shopId', 'status', 'provider', 'vendorExternalOrderId',
  'vendorOrderCode', 'submittedAt', 'failureReason', 'updatedAt',
  'payloadSnapshot.vendorProduct.vendor.name', 'payloadSnapshot.vendorProduct.vendorName',
];

function fulfillmentResponse(statuses) {
  const errors = (field) => ({ $cond: [{ $isArray: field }, { $slice: [field, 10] }, null] });
  return { $cond: [
    { $and: [{ $in: ['$status', statuses] }, { $ne: [{ $ifNull: ['$submittedResponse', null] }, null] }] },
    { message: '$submittedResponse.message', errors: errors('$submittedResponse.errors'),
      data: { errors: errors('$submittedResponse.data.errors') } },
    { $cond: [
      { $and: [{ $eq: ['$provider', 'TWINKLPRINT'] }, { $eq: ['$status', 'SUBMITTED'] },
        { $eq: [{ $ifNull: ['$vendorCost.totalAmount', null] }, null] },
        { $gt: ['$submittedResponse.awaitingPaymentAmount', 0] }] },
      { awaitingPaymentAmount: '$submittedResponse.awaitingPaymentAmount' },
      '$REMOVE',
    ] },
  ] };
}

const fulfillmentTableSnapshotFields = {
  ...Object.fromEntries(fulfillmentTableFields.filter((field) => !field.includes('.')).map((field) => [field, `$${field}`])),
  _id: '$_id',
  payloadSnapshot: { vendorProduct: {
    vendorName: '$payloadSnapshot.vendorProduct.vendorName',
    vendor: { name: '$payloadSnapshot.vendorProduct.vendor.name' },
  } },
  submittedResponse: fulfillmentResponse([vendorSubmissionStatuses.FAILED, vendorSubmissionStatuses.NEEDS_REVIEW]),
};

async function findFulfillmentRecords(ids, { table } = {}) {
  const items = await VendorSubmission.aggregate([
    { $match: { _id: { $in: ids.map(toObjectId) } } },
    { $project: {
      ...Object.fromEntries((table ? fulfillmentTableFields : fulfillmentFields).map((path) => [path, 1])),
      submittedResponse: fulfillmentResponse([vendorSubmissionStatuses.FAILED, vendorSubmissionStatuses.NEEDS_REVIEW]),
    } },
  ]);
  return table ? items : items.map(readSubmissionSnapshot);
}

function findCancelledFulfillmentRecords(ids) {
  const validIds = ids.filter((id) => mongoose.isObjectIdOrHexString(id));
  if (!validIds.length) return [];
  return VendorSubmission.find({ _id: { $in: validIds }, status: vendorSubmissionStatuses.CANCELLED })
    .select('shopId orderItemId').lean();
}

async function listSubmittedForTracking(query = {}, orderCollection) {
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  return VendorSubmission.aggregate([
    { $match: { ...buildTrackingFilter(query), ...(query.submissionIds && { _id: { $in: query.submissionIds } }) } },
    {
      $lookup: {
        from: 'shipments',
        localField: '_id',
        foreignField: 'vendorSubmissionId',
        as: 'trackingShipment',
      },
    },
    // A submission can have cancelled shipment history. Evaluate only the most recent record.
    { $set: { trackingShipment: { $slice: [
      { $sortArray: { input: '$trackingShipment', sortBy: { updatedAt: -1, _id: -1 } } }, 1,
    ] } } },
    { $unwind: { path: '$trackingShipment', preserveNullAndEmptyArrays: true } },
    {
      $match: {
        $or: [
          { trackingShipment: { $exists: false } },
          {
            $or: [
              { 'trackingShipment.trackingNumber': { $in: [null, ''] } },
              { 'trackingShipment.carrier': { $in: [null, ''] } },
              {
                'trackingShipment.observedDispatchedAt': null,
                'trackingShipment.reportedShippedAt': null,
                'trackingShipment.marketplaceConfirmationStatus': { $ne: 'CONFIRMED' },
              },
              { 'trackingShipment.status': 'TRACKING_PENDING' },
            ],
            'trackingShipment.status': {
              $nin: ['DELIVERED', 'RETURNED', 'CANCELLED'],
            },
          },
        ],
      },
    },
    // A local cancellation can precede the submission and shipment updates.
    { $lookup: {
      from: orderCollection, localField: 'orderId', foreignField: '_id', as: 'cancelledOrder',
      pipeline: [{ $match: { status: 'CANCELLED' } }, { $project: { _id: 1 } }],
    } },
    { $match: { 'cancelledOrder.0': { $exists: false } } },
    { $sort: { 'trackingShipment.lastCheckedAt': 1, updatedAt: 1, _id: 1 } },
    { $limit: limit },
    {
      $project: {
        _id: 1,
        shopId: 1,
        orderItemId: 1,
        provider: {
          $cond: [{ $in: ['$provider', [null, '']] }, '$payloadSnapshot.vendorProduct.vendor.code', '$provider'],
        },
        vendorExternalOrderId: {
          $cond: [
            { $in: ['$vendorExternalOrderId', [null, '']] },
            '$payloadSnapshot.orderItem.externalOrderId',
            '$vendorExternalOrderId',
          ],
        },
      },
    },
  ]);
}

async function listTrackingDiscoveryPage({ provider, limit, afterId }, orderCollection) {
  const filter = buildTrackingFilter({ provider });
  if (afterId) filter._id = { $gt: toObjectId(afterId) };
  const page = await VendorSubmission.find(filter).sort({ _id: 1 }).limit(limit).select('_id').lean();
  const rows = page.length ? await listSubmittedForTracking({
    provider, limit, submissionIds: page.map(row => row._id),
  }, orderCollection) : [];
  return { ids: rows.map(row => String(row._id)), afterId: page.length === limit ? String(page[limit - 1]._id) : null };
}

async function summarizePerformance(query = {}) {
  const filter = buildFilter(query);
  return VendorSubmission.aggregate([
    ...performancePipeline(filter),
  ]);
}

async function summarize(query = {}) {
  const filter = buildFilter(query);
  const orderKeyExpr = {
    $ifNull: [
      '$payloadSnapshot.orderItem.externalOrderId',
      { $toString: '$orderId' },
    ],
  };
  const [result = {}] = await VendorSubmission.aggregate([
    { $match: filter },
    {
      $addFields: {
        vendorRef: {
          $ifNull: [
            '$payloadSnapshot.vendorProduct.vendor.id',
            { $ifNull: ['$payloadSnapshot.vendorProduct.vendor._id', '$vendorProductId'] },
          ],
        },
        orderKey: orderKeyExpr,
      },
    },
    {
      $group: {
        _id: '$orderKey',
        status: { $max: '$status' },
        shopId: { $first: '$shopId' },
        vendorRef: { $first: '$vendorRef' },
        vendorCode: { $first: '$payloadSnapshot.vendorProduct.vendor.code' },
        vendorName: { $first: '$payloadSnapshot.vendorProduct.vendor.name' },
      },
    },
    {
      $facet: {
        total: [{ $count: 'count' }],
        byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        byShop: [{ $group: { _id: '$shopId', count: { $sum: 1 } } }],
        byVendor: [
          {
            $group: {
              _id: '$vendorRef',
              vendorCode: { $first: '$vendorCode' },
              vendorName: { $first: '$vendorName' },
              count: { $sum: 1 },
            },
          },
          { $sort: { count: -1, vendorCode: 1 } },
        ],
      },
    },
  ]);

  const mapRows = (rows = []) => Object.fromEntries(
    rows.filter((row) => row._id !== null && row._id !== undefined).map((row) => [String(row._id), row.count || 0]),
  );

  return {
    total: result.total?.[0]?.count || 0,
    byStatus: mapRows(result.byStatus),
    byShop: (result.byShop || []).map((row) => ({ shopId: String(row._id), count: row.count || 0 })),
    byVendor: (result.byVendor || []).map((row) => ({
      vendorId: row._id === null || row._id === undefined ? null : String(row._id),
      vendorCode: row.vendorCode || null,
      vendorName: row.vendorName || null,
      count: row.count || 0,
    })),
  };
}

function performancePipeline(filter) {
  return [
    { $match: filter },
    {
      $addFields: {
        vendorRef: {
          $ifNull: [
            '$payloadSnapshot.vendorProduct.vendor.id',
            { $ifNull: ['$payloadSnapshot.vendorProduct.vendor._id', '$vendorProductId'] },
          ],
        },
        processingMs: {
          $cond: [
            { $and: ['$submittedAt', '$createdAt'] },
            { $subtract: ['$submittedAt', '$createdAt'] },
            null,
          ],
        },
      },
    },
    {
      $group: {
        _id: '$vendorRef',
        vendorCode: { $first: '$payloadSnapshot.vendorProduct.vendor.code' },
        vendorName: { $first: '$payloadSnapshot.vendorProduct.vendor.name' },
        orderItemIds: { $addToSet: '$orderItemId' },
        readyCount: { $sum: { $cond: [{ $eq: ['$status', vendorSubmissionStatuses.READY] }, 1, 0] } },
        submittedCount: { $sum: { $cond: [{ $eq: ['$status', vendorSubmissionStatuses.SUBMITTED] }, 1, 0] } },
        failedCount: { $sum: { $cond: [{ $eq: ['$status', vendorSubmissionStatuses.FAILED] }, 1, 0] } },
        cancelledCount: { $sum: { $cond: [{ $eq: ['$status', vendorSubmissionStatuses.CANCELLED] }, 1, 0] } },
        avgProcessingMs: { $avg: '$processingMs' },
      },
    },
    { $sort: { submittedCount: -1, failedCount: -1, vendorCode: 1 } },
  ];
}

async function summarizePerformancePage(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 100, maxLimit: 500 });
  const filter = buildFilter(query);
  const [result = {}] = await VendorSubmission.aggregate([
    ...performancePipeline(filter),
    {
      $facet: {
        items: [
          { $skip: getPaginationOffset({ page, limit }) },
          { $limit: limit },
        ],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  return toPaginatedResult({
    items: result.items || [],
    total: result.total?.[0]?.count || 0,
    page,
    limit,
  });
}

async function updateById(submissionId, patch) {
  return readSubmissionSnapshot(await VendorSubmission.findByIdAndUpdate(
    submissionId,
    { $set: packSubmissionSnapshot(patch), $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

let dispatchIndex;
function ensureDispatchIndex() {
  if (!dispatchIndex) {
    const [keys, options] = VendorSubmission.schema.indexes().find(([key]) => key.dispatchTaskIds);
    dispatchIndex = VendorSubmission.collection.createIndex(keys, options).catch(error => {
      dispatchIndex = null;
      throw error;
    });
  }
  return dispatchIndex;
}

async function claimReadyForSubmit(submissionId, { provider, operationKey, claimedAt, taskIds, version }) {
  await ensureDispatchIndex();
  try {
    return readSubmissionSnapshot(await VendorSubmission.findOneAndUpdate(
      { _id: submissionId, status: vendorSubmissionStatuses.READY, __v: version ?? { $exists: false } },
      {
        $set: {
          status: vendorSubmissionStatuses.SUBMITTING, provider,
          submitOperationKey: operationKey, submitClaimedAt: claimedAt, dispatchTaskIds: taskIds,
        },
        $inc: { __v: 1, submitAttemptCount: 1 },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean());
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.dispatchTaskIds) return null;
    throw error;
  }
}

function transitionClaim(row, patch) {
  return transitionStatus(row._id, [vendorSubmissionStatuses.SUBMITTING], patch, null, {
    submitAttemptCount: row.submitAttemptCount, submitClaimedAt: row.submitClaimedAt, provider: row.provider,
  });
}

async function transitionStatus(submissionId, fromStatuses, patch, session, expected = {}) {
  return readSubmissionSnapshot(await VendorSubmission.findOneAndUpdate(
    { _id: submissionId, status: { $in: fromStatuses }, ...expected },
    { $set: packSubmissionSnapshot(patch), $inc: { __v: 1 } },
    { returnDocument: 'after', runValidators: true, ...(session && { session }) },
  ).lean());
}

function twinklprintPaymentFilter(row) {
  return {
    orderId: row.orderId, shopId: row.shopId, provider: 'TWINKLPRINT', status: vendorSubmissionStatuses.SUBMITTED,
    vendorExternalOrderId: row.vendorExternalOrderId, 'payloadSnapshot.vendorClientOrderId': row.vendorExternalOrderId,
    'submittedResponse.placed': false, 'submittedResponse.awaitingPaymentAmount': row.submittedResponse.awaitingPaymentAmount,
  };
}

async function claimTwinklprintPlace(anchor, now) {
  // All lines in one vendor order contend on the same document, even without Redis.
  const result = await VendorSubmission.updateOne({
    ...twinklprintPaymentFilter(anchor), _id: anchor._id, 'vendorCost.totalAmount': null,
    $or: [{ 'submittedResponse.placeClaimedAt': null },
      { 'submittedResponse.placeClaimedAt': { $lt: new Date(now.getTime() - 120000) } }],
  }, { $set: { 'submittedResponse.placeClaimedAt': now }, $inc: { __v: 1 } });
  return result.modifiedCount === 1;
}

async function finishTwinklprintPlace(members, paidStatus) {
  const result = await VendorSubmission.updateMany({
    ...twinklprintPaymentFilter(members[0]), _id: { $in: members.map(row => row._id) },
  }, {
    $unset: { 'submittedResponse.placeClaimedAt': 1, ...(paidStatus && { 'submittedResponse.awaitingPaymentAmount': 1 }) },
    ...(paidStatus && { $set: {
      'submittedResponse.placed': true, 'submittedResponse.status': paidStatus,
      vendorCostNextCheckAt: new Date(), vendorCostCheckedAt: null, vendorCostAttempts: 0,
    } }),
    $inc: { __v: 1 },
  });
  return result.matchedCount;
}

function recordTwinklprintReadback(members, status, amount) {
  const { orderId, shopId, vendorExternalOrderId } = members[0];
  const awaitingPaymentAmount = amount ?? null;
  return VendorSubmission.updateMany({
    _id: { $in: members.map(row => row._id) },
    orderId, shopId, vendorExternalOrderId, provider: 'TWINKLPRINT', status: vendorSubmissionStatuses.SUBMITTED,
    'payloadSnapshot.vendorClientOrderId': vendorExternalOrderId,
    'vendorCost.totalAmount': null, 'submittedResponse.placed': { $ne: true },
    'submittedResponse.placeClaimedAt': null,
    $or: [
      { 'submittedResponse.order_id': { $ne: vendorExternalOrderId } },
      { 'submittedResponse.status': { $ne: status } },
      { 'submittedResponse.placed': { $ne: false } },
      { 'submittedResponse.awaitingPaymentAmount': { $ne: awaitingPaymentAmount } },
    ],
  }, [{
    $set: {
      submittedResponse: { $mergeObjects: ['$submittedResponse', { $literal: {
        order_id: vendorExternalOrderId, status, placed: false, awaitingPaymentAmount,
      } }] },
      __v: { $add: [{ $ifNull: ['$__v', 0] }, 1] },
    },
  }], { updatePipeline: true });
}

async function recordVendorCostCheck(submissionId, { provider, vendorExternalOrderId, previousCheckedAt, checkedAt, nextCheckAt }) {
  return readSubmissionSnapshot(await VendorSubmission.findOneAndUpdate(
    {
      _id: submissionId,
      status: vendorSubmissionStatuses.SUBMITTED,
      provider,
      vendorExternalOrderId,
      vendorCostCheckedAt: previousCheckedAt,
      $or: [{ vendorCostNextCheckAt: null }, { vendorCostNextCheckAt: { $lte: checkedAt } }],
    },
    { $set: { vendorCostCheckedAt: checkedAt, vendorCostNextCheckAt: nextCheckAt }, $inc: { vendorCostAttempts: 1 } },
    { returnDocument: 'after', runValidators: true, timestamps: false },
  ).lean());
}

async function saveSubmittedVendorCost({ submissionId, orderItemId, provider, vendorExternalOrderId, vendorCost, previousCost, cancelledVendorOrderId }, session) {
  if (cancelledVendorOrderId) {
    const prior = await VendorSubmission.findOne({ orderItemId, provider, vendorExternalOrderId: cancelledVendorOrderId,
      status: vendorSubmissionStatuses.CANCELLED }).select('_id').session(session).lean();
    if (!prior || cancelledVendorOrderId === vendorExternalOrderId) return false;
  }
  const result = await VendorSubmission.updateOne({
    _id: submissionId,
    orderItemId,
    status: vendorSubmissionStatuses.SUBMITTED,
    provider,
    vendorExternalOrderId,
    ...(previousCost ? {
      'vendorCost.totalAmount': previousCost.totalAmount, 'vendorCost.capturedAt': previousCost.capturedAt,
      'vendorCost.source': previousCost.source, 'vendorCost.currency': previousCost.currency,
    } : { $or: [{ 'vendorCost.totalAmount': null }, {
      'vendorCost.totalAmount': vendorCost.totalAmount,
      'vendorCost.source': vendorCost.source,
      'vendorCost.capturedAt': vendorCost.capturedAt ?? null,
    }] }),
  }, { $set: { vendorCost }, $inc: { __v: 1 } }, { session, runValidators: true });
  return result.matchedCount === 1;
}

async function guardSubmittedTrackingWrite(submissionId, { provider, vendorExternalOrderId }, session) {
  const result = await VendorSubmission.updateOne(
    {
      _id: submissionId,
      status: vendorSubmissionStatuses.SUBMITTED,
      provider: provider || { $in: [null, ''] },
      vendorExternalOrderId: vendorExternalOrderId || { $in: [null, ''] },
    },
    { $inc: { __v: 1 } },
    { session, timestamps: false },
  );
  return result.matchedCount === 1;
}

async function recordVendorOrderCode(submissionId, shopId, externalId, code, session) {
  return readSubmissionSnapshot(await VendorSubmission.findOneAndUpdate(
    { _id: submissionId, shopId, provider: 'MERCHIZE', vendorExternalOrderId: externalId,
      $or: [{ vendorOrderCode: null }, { vendorOrderCode: code }] },
    { $set: { vendorOrderCode: code } },
    { returnDocument: 'after', runValidators: true, session },
  ).lean());
}

function rewritePayloadStorage({ mode, ...options }) {
  const pack = mode === 'pack';
  return rewriteStoredFields(VendorSubmission.collection, {
    ...options,
    mode,
    filter: pack ? {
      'payloadSnapshot._packedBson': { $exists: false },
      $or: packedSnapshotFields.map((field) => ({ [`payloadSnapshot.${field}`]: { $exists: true } })),
    } : { 'payloadSnapshot._packedBson': { $exists: true } },
    fields: ['payloadSnapshot'],
    transform: pack ? packSnapshot : readSubmissionSnapshot,
  });
}

module.exports = {
  latestForRematch,
  listCaseDetails,
  ensureCaseDeadlineIndex,
  transitionClaim,
  findCaseSubmission,
  listCaseSubmissions,
  findTrackingDeadlineCandidates,
  recordSelectionChange,
  fulfillmentTableSnapshotFields,
  rewritePayloadStorage,
  fulfillmentCollection: VendorSubmission.collection.name,
  findFulfillmentRecords,
  findCancelledFulfillmentRecords,
  listTrackingSiblingIds,
  findTrackingContextById,
  listCostBundle,
  listPendingVendorCosts,
  claimTwinklprintPlace,
  finishTwinklprintPlace,
  recordTwinklprintReadback,
  recordVendorCostCheck,
  saveSubmittedVendorCost,
  recordVendorOrderCode,
  guardSubmittedTrackingWrite,
  buildFilter,
  claimReadyForSubmit,
  create,
  findActiveByProductionTask,
  findClaimedBundleOwner,
  findQcDispatchState,
  quarantineStaleClaim,
  listMerchizeImports,
  updateMerchizeImport,
  findById,
  findByOrderItemId,
  findByProviderExternalOrderId,
  findByProductionTaskId,
  listLatestByProductionTaskIds,
  listSubmittedForTracking,
  listSubmittedHistoryForTracking,
  listTrackingDiscoveryPage,
  list,
  summarize,
  summarizePerformance,
  summarizePerformancePage,
  transitionStatus,
  updateById,
};
