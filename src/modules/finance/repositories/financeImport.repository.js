const { escapeRegex } = require('../../../shared/utils/search');
const AdsSpendDaily = require('../models/adsSpendDaily.model');
const { withDateRange } = require('./importDateRange');
const FinanceImportBatch = require('../models/financeImportBatch.model');
const mongoose = require('mongoose');
const MarketplaceFeeLine = require('../models/marketplaceFeeLine.model');
const MarketplaceSettlement = require('../models/marketplaceSettlement.model');
const MarketplaceSettlementLedgerLine = require('../models/marketplaceSettlementLedgerLine.model');
const RefundRecord = require('../models/refundRecord.model');
const { getPaginationOffset, normalizePagination, toPaginatedResult } = require('../../../shared/utils/pagination');

const importedDataSources = Object.freeze({
  ads: { dateField: 'reportDate', model: AdsSpendDaily },
  settlements: { dateField: 'depositAt', model: MarketplaceSettlement },
  transactions: { dateField: 'postedAt', model: MarketplaceSettlementLedgerLine },
});

const transactionFeeTypes = Object.freeze(['SELLING_FEES', 'FBA_FEES', 'OTHER_TRANSACTION_FEES']);

function listForecastEvidence(batch) {
  return MarketplaceSettlementLedgerLine.find({
    shopId: batch.shopId, salesChannelCode: 'AMAZON', marketplaceCode: batch.marketplaceCode, currency: 'USD',
    importBatchId: batch._id, ledgerCategory: 'TRANSACTION',
  }).select('rawReference -_id').limit(batch.processedRows + 1).lean();
}

function listForecastBatches(shopIds, batchIds) {
  return FinanceImportBatch.find({
    shopId: { $in: shopIds }, _id: { $in: batchIds }, salesChannelCode: 'AMAZON',
    sourceType: 'TRANSACTIONS', dryRun: false,
  }).select('shopId marketplaceCode sourceAssetId contentHash sourceRef status processedRows validRows skippedRows errorCount').lean();
}

function toObjectId(value) {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  if (typeof value === 'string' && mongoose.Types.ObjectId.isValid(value)) {
    return new mongoose.Types.ObjectId(value);
  }
  return null;
}

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function cleanNulls(payload) {
  return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
}

function upsert(model, filter, payload, overwrite = false, returnDocument = 'after', session) {
  return model.findOneAndUpdate(
    filter,
    overwrite ? { $set: cleanNulls(payload) } : { $setOnInsert: cleanNulls(payload) },
    {
      returnDocument,
      session,
      runValidators: true,
      setDefaultsOnInsert: true,
      timestamps: false,
      upsert: true,
    },
  ).lean();
}

async function createImportBatch(payload) {
  return FinanceImportBatch.create(payload);
}

async function findImportBatchById(batchId) {
  return FinanceImportBatch.findById(batchId).lean();
}

async function findImportBatchByIdempotency({ shopId, sourceType, idempotencyKey }) {
  return FinanceImportBatch.findOne({
    shopId: toObjectId(shopId),
    sourceType,
    idempotencyKey,
  }).lean();
}

async function findImportBatchByContentHash({ shopId, sourceType, contentHash }) {
  return FinanceImportBatch.findOne({
    shopId: toObjectId(shopId),
    sourceType,
    contentHash,
  }).sort({ createdAt: -1, _id: -1 }).lean();
}

async function findActiveImportBatch({ shopId, sourceType }) {
  return FinanceImportBatch.findOne({
    shopId: toObjectId(shopId),
    sourceType,
    status: { $in: ['QUEUED', 'PROCESSING'] },
  }).lean();
}

async function initializeImportBatchRecalculation(batchId, total, options) {
  const filter = { _id: batchId, ...(options?.session ? { recalculationStatus: 'NOT_REQUIRED' } : {}) };
  return FinanceImportBatch.findOneAndUpdate(filter, {
    $set: {
      recalculationStatus: total > 0 ? 'PROCESSING' : 'NOT_REQUIRED',
      recalculationTotal: total,
      recalculationCompleted: 0,
      recalculationFailed: 0,
      recalculationErrors: [],
    },
  }, { returnDocument: 'after', runValidators: true, ...options }).lean();
}

async function markImportBatchRecalculationCompleted(batchId, orderItemId, options) {
  const batch = await FinanceImportBatch.findOneAndUpdate({ _id: batchId, recalculationFinishedItemIds: { $ne: String(orderItemId) } }, {
    $addToSet: { recalculationFinishedItemIds: String(orderItemId) },
    $inc: { recalculationCompleted: 1 },
  }, { returnDocument: 'after', runValidators: true, ...options }).lean();
  if (batch) return (await finalizeImportBatchRecalculation(batch, options)) || batch;
  return FinanceImportBatch.findOne({
    _id: batchId,
    recalculationFinishedItemIds: String(orderItemId),
    'recalculationErrors.orderItemId': { $ne: String(orderItemId) },
  }, { _id: 1 }, options).lean();
}

async function markImportBatchRecalculationFailed(batchId, orderItemId, error, options) {
  const batch = await FinanceImportBatch.findOneAndUpdate({ _id: batchId, recalculationFinishedItemIds: { $ne: String(orderItemId) } }, {
    $addToSet: { recalculationFinishedItemIds: String(orderItemId) },
    $inc: { recalculationFailed: 1 },
    $push: { recalculationErrors: { orderItemId: String(orderItemId), message: error?.message || String(error) } },
  }, { returnDocument: 'after', runValidators: true, ...options }).lean();
  return finalizeImportBatchRecalculation(batch, options);
}

async function finalizeImportBatchRecalculation(batch, options) {
  if (!batch || batch.recalculationStatus === 'NOT_REQUIRED') return batch;
  const processed = (batch.recalculationCompleted || 0) + (batch.recalculationFailed || 0);
  if (processed < (batch.recalculationTotal || 0)) return batch;
  return FinanceImportBatch.findOneAndUpdate({
    _id: batch._id,
    recalculationStatus: 'PROCESSING',
  }, {
    $set: { recalculationStatus: batch.recalculationFailed ? 'PARTIAL_FAILED' : 'COMPLETED' },
  }, { returnDocument: 'after', runValidators: true, ...options }).lean();
}

async function claimQueuedImportBatch(batchId) {
  return FinanceImportBatch.findOneAndUpdate(
    { _id: batchId, status: 'QUEUED' },
    { $set: { status: 'PROCESSING' } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

function updateImportProgress(batchId, progress) {
  return FinanceImportBatch.updateOne(
    { _id: batchId, status: 'PROCESSING' },
    { $set: { processedRows: progress.processedRows, validRows: progress.validRows, skippedRows: progress.skippedRows, errorCount: progress.errorCount } },
    { runValidators: true },
  );
}

async function failImportBatch(batchId, summary) {
  return FinanceImportBatch.findOneAndUpdate({
    _id: batchId,
    status: { $in: ['QUEUED', 'PROCESSING'] },
  }, {
    $set: {
      status: 'FAILED',
      processedRows: summary.processedRows || 0,
      validRows: summary.validRows || 0,
      skippedRows: summary.skippedRows || 0,
      unlinkedRows: summary.unlinkedRows || 0,
      upserted: summary.upserted || {},
      errorCount: summary.errors?.length || 0,
      errors: summary.errors || [],
      finishedAt: new Date(),
    },
    $unset: { activeKey: 1 },
  }, { returnDocument: 'after', runValidators: true }).lean();
}

async function findCompletedImportBatchBySourceRef(sourceType, sourceRef) {
  return FinanceImportBatch.findOne({ sourceType, sourceRef, status: 'COMPLETED' }).lean();
}

async function findCompletedSettlementImport({ shopId, referenceId }) {
  return FinanceImportBatch.findOne({
    shopId,
    sourceType: 'SETTLEMENTS',
    sourceRef: `settlements-${referenceId}.txt`,
    status: 'COMPLETED',
  }).lean();
}

async function listSourceReferencesByOrderItem(orderItemId) {
  const filter = { orderItemId: toObjectId(orderItemId) };
  const [ledgerLines, feeLines, refunds] = await Promise.all([
    MarketplaceSettlementLedgerLine.find(filter)
      .select('sourceRef importBatchId sourceType postedAt settlementId amount').sort({ postedAt: -1, _id: -1 }).lean(),
    MarketplaceFeeLine.find({ $or: [filter, { 'allocations.orderItemId': toObjectId(orderItemId) }] })
      .select('sourceRef importBatchId sourceType postedAt settlementId feeType totalFeeAmount allocationMethod allocations').sort({ postedAt: -1, _id: -1 }).lean(),
    RefundRecord.find(filter)
      .select('sourceRef importBatchId sourceType refundedAt externalRefundId totalRefundAmount').sort({ refundedAt: -1, _id: -1 }).lean(),
  ]);
  return [
    ...ledgerLines.map((row) => ({ sourceKind: 'LEDGER', sourceRef: row.sourceRef || null, importBatchId: toId(row.importBatchId), occurredAt: row.postedAt || null, settlementId: row.settlementId || null, amount: row.amount || 0 })),
    ...feeLines.map((row) => ({ sourceKind: 'FEE', sourceRef: row.sourceRef || null, importBatchId: toId(row.importBatchId), occurredAt: row.postedAt || null, settlementId: row.settlementId || null, category: row.feeType || null, allocationMethod: row.allocationMethod || null, amount: row.allocations?.length ? row.allocations.filter(entry => toId(entry.orderItemId) === String(orderItemId)).reduce((sum, entry) => sum + entry.amount, 0) : row.totalFeeAmount || 0 })),
    ...refunds.map((row) => ({ sourceKind: 'REFUND', sourceRef: row.sourceRef || null, importBatchId: toId(row.importBatchId), occurredAt: row.refundedAt || null, externalReference: row.externalRefundId || null, amount: row.totalRefundAmount || 0 })),
  ];
}

async function linkUnlinkedFinanceRowsForOrderItem({
  shopId, salesChannelCode, marketplaceCode, externalOrderId, externalItemId, sku, orderId, orderItemId, listingId,
}, { session } = {}) {
  const identity = { shopId, salesChannelCode, marketplaceCode, orderItemId: null };
  const matches = [];
  if (externalItemId) matches.push({ externalItemId });
  if (externalOrderId && sku) matches.push({ externalOrderId, sku });
  if (!matches.length) return { linkedCount: 0 };
  identity.$or = matches;
  const update = { $set: { orderId, orderItemId, listingId: listingId || null } };
  const writes = [
    () => MarketplaceSettlementLedgerLine.updateMany(identity, update, { session }),
    () => MarketplaceFeeLine.updateMany({ ...identity, 'allocations.0': { $exists: false } }, update, { session }),
    () => RefundRecord.updateMany(identity, update, { session }),
  ];
  const results = [];
  if (session) {
    for (const write of writes) results.push(await write());
  } else {
    results.push(...await Promise.all(writes.map((write) => write())));
  }
  return { linkedCount: results.reduce((sum, result) => sum + (result.matchedCount ?? result.n ?? 0), 0) };
}

async function listUnlinkedLedgerRows({ dateFrom, dateTo, ledgerCategory, limit = 1000 } = {}) {
  const filter = {
    orderId: null,
    orderItemId: null,
    externalOrderId: { $type: 'string', $ne: '' },
  };
  if (ledgerCategory) filter.ledgerCategory = ledgerCategory;
  if (dateFrom || dateTo) {
    filter.postedAt = {};
    if (dateFrom) filter.postedAt.$gte = dateFrom;
    if (dateTo) filter.postedAt.$lte = dateTo;
  }
  return MarketplaceSettlementLedgerLine.find(filter)
    .select('_id shopId salesChannelCode marketplaceCode externalOrderId externalItemId sku')
    .sort({ postedAt: 1, _id: 1 })
    .limit(Math.min(Math.max(Number(limit) || 1000, 1), 5000))
    .lean();
}

async function linkLedgerRowToOrderItem({ ledgerLineId, orderId, orderItemId, listingId }) {
  const row = await MarketplaceSettlementLedgerLine.findOneAndUpdate(
    { _id: toObjectId(ledgerLineId), orderItemId: null },
    { $set: { orderId, orderItemId, listingId: listingId || null } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  return { linked: Boolean(row) };
}

async function linkLedgerRowToOrder({ ledgerLineId, orderId }) {
  const row = await MarketplaceSettlementLedgerLine.findOneAndUpdate(
    { _id: toObjectId(ledgerLineId), orderId: null, orderItemId: null },
    { $set: { orderId } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  return { linked: Boolean(row) };
}

function buildScopeFilter(query = {}) {
  const filter = {};
  if (query.importBatchId) filter.importBatchId = toObjectId(query.importBatchId);
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  if (Array.isArray(query.shopIds)) filter.shopId = { $in: query.shopIds.map(toObjectId) };
  if (query.salesChannelCode) filter.salesChannelCode = query.salesChannelCode;
  if (query.marketplaceCode) filter.marketplaceCode = query.marketplaceCode;
  return filter;
}

async function withTransactionFeeSummaries(items) {
  const scopeKey = (row = {}) => [row.shopId, row.salesChannelCode, row.marketplaceCode].map((value) => String(value || '')).join('|');
  const scopes = new Map();
  for (const item of items) {
    const transactionKey = item.rawReference?.dedupKey;
    if (typeof transactionKey !== 'string' || !transactionKey) continue;
    const key = scopeKey(item);
    if (!key || key === '||') continue;
    const scope = scopes.get(key) || {
      shopId: item.shopId,
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      transactionKeys: new Set(),
    };
    scope.transactionKeys.add(transactionKey);
    scopes.set(key, scope);
  }
  if (!scopes.size) return items;

  const feeFilters = [...scopes.values()].map((scope) => ({
    shopId: scope.shopId,
    salesChannelCode: scope.salesChannelCode,
    marketplaceCode: scope.marketplaceCode,
    'rawReference.dedupKey': {
      $in: [...scope.transactionKeys].flatMap((key) => transactionFeeTypes.map((feeType) => `${key}:${feeType}`)),
    },
  }));
  const feeLines = await MarketplaceFeeLine.find({ $or: feeFilters })
    .select('feeType totalFeeAmount rawReference.dedupKey shopId salesChannelCode marketplaceCode').lean();
  const feesByTransactionKey = new Map();
  for (const feeLine of feeLines) {
    const feeKey = feeLine.rawReference?.dedupKey;
    if (typeof feeKey !== 'string') continue;
    const scope = scopes.get(scopeKey(feeLine));
    const transactionKey = [...(scope?.transactionKeys || [])].find((key) => feeKey.startsWith(`${key}:`));
    if (!transactionKey) continue;
    const key = `${scopeKey(feeLine)}|${transactionKey}`;
    const summary = feesByTransactionKey.get(key) || { totalAmount: 0, items: [] };
    const amount = Number(feeLine.totalFeeAmount) || 0;
    summary.totalAmount += amount;
    summary.items.push({ type: feeLine.feeType, amount });
    feesByTransactionKey.set(key, summary);
  }
  return items.map((item) => ({
    ...item,
    feeSummary: feesByTransactionKey.get(`${scopeKey(item)}|${item.rawReference?.dedupKey}`) || { totalAmount: 0, items: [] },
  }));
}

async function listImportBatches(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const filter = withDateRange(buildScopeFilter(query), 'createdAt', query);
  if (query.sourceType) filter.sourceType = query.sourceType;
  if (query.status) filter.status = query.status;
  const [items, total] = await Promise.all([
    FinanceImportBatch.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    FinanceImportBatch.countDocuments(filter),
  ]);
  return toPaginatedResult({ items, total, page, limit });
}

function transactionSearch(query) {
  const { search, batchSearch, searchReferences = [] } = query;
  const term = batchSearch ? { $in: batchSearch.values } : new RegExp(escapeRegex(search), 'i');
  if (batchSearch?.field === 'orderId') return { externalOrderId: term };
  // Some refunds are linked only at order level. Never include sibling item rows.
  const alternatives = [
    { orderItemId: { $in: searchReferences.map(ref => ref.orderItemId).filter(Boolean) } },
    { orderItemId: null, orderId: { $in: searchReferences.map(ref => ref.orderId).filter(Boolean) } },
  ];
  if (!batchSearch || batchSearch.field === 'sku') alternatives.push({ sku: term });
  if (!batchSearch) alternatives.push({ externalOrderId: term });
  return { $or: alternatives };
}

async function matchedTransactionValues(model, filter, { batchSearch, searchReferences = [] }) {
  const rows = await model.find(filter).select('orderId orderItemId sku externalOrderId').lean();
  const direct = new Set();
  const itemIds = new Set();
  const orderIds = new Set();
  for (const row of rows) {
    if (batchSearch.field === 'orderId') direct.add(row.externalOrderId);
    if (batchSearch.field === 'sku') direct.add(row.sku);
    if (row.orderItemId) itemIds.add(String(row.orderItemId));
    else if (row.orderId) orderIds.add(String(row.orderId));
  }
  for (const ref of searchReferences) {
    if (itemIds.has(String(ref.orderItemId)) || orderIds.has(String(ref.orderId))) direct.add(ref.value);
  }
  return batchSearch.values.filter(value => direct.has(value));
}

async function listImportedData(sourceType, query = {}) {
  const source = importedDataSources[sourceType];
  if (!source) return toPaginatedResult({ items: [], total: 0, page: 1, limit: 20 });
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const filter = withDateRange(buildScopeFilter(query), source.dateField, query);
  if (sourceType === 'transactions') {
    if (query.transactionType) filter.transactionType = query.transactionType;
    if (query.transactionStatus) filter.transactionStatus = query.transactionStatus;
    if (query.externalOrderId) filter.externalOrderId = query.externalOrderId;
    if (query.linkStatus === 'LINKED') filter.orderId = { $ne: null };
    if (query.linkStatus === 'UNLINKED') filter.orderId = null;
  }
  if (sourceType === 'settlements' && query.settlementId) filter.settlementId = query.settlementId;
  if (query.batchSearch || query.search) filter.$and = [transactionSearch(query)];
  const [items, total, batchMatched] = await Promise.all([
    source.model.find(filter)
      .sort({ [source.dateField]: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    source.model.countDocuments(filter),
    query.batchSearch ? matchedTransactionValues(source.model, filter, query) : null,
  ]);
  const result = toPaginatedResult({
    items: sourceType === 'transactions' ? await withTransactionFeeSummaries(items) : items,
    total,
    page,
    limit,
  });
  return batchMatched ? { ...result, batchMatched } : result;
}

// Account advertising deductions have no order to link. Keep other unmatched charges reviewable.
const accountAdvertising = {
  $and: [
    { $eq: ['$salesChannelCode', 'AMAZON'] },
    { $eq: ['$transactionType', 'ServiceFee'] },
    { $eq: ['$amountType', 'Cost of Advertising'] },
    ...['orderId', 'orderItemId', 'externalOrderId', 'externalItemId'].map(field => ({
      $in: [{ $ifNull: [`$${field}`, ''] }, ['', '---']],
    })),
  ],
};

const ledgerTotals = {
  inflowAmount: { $sum: { $cond: [{ $gt: ['$amount', 0] }, '$amount', 0] } },
  outflowAmount: { $sum: { $cond: [{ $lt: ['$amount', 0] }, '$amount', 0] } },
  netAmount: { $sum: '$amount' },
  lineCount: { $sum: 1 },
  linkedCount: { $sum: { $cond: [{ $ifNull: ['$orderItemId', false] }, 1, 0] } },
  accountFeeCount: { $sum: { $cond: [accountAdvertising, 1, 0] } },
  accountFeeAmount: { $sum: { $cond: [accountAdvertising, '$amount', 0] } },
};

function summarizeLedger(groups) {
  const totals = {};
  for (const field of Object.keys(ledgerTotals)) {
    totals[field] = groups.reduce((sum, group) => sum + (group[field] || 0), 0);
  }
  totals.unlinkedCount = Math.max(totals.lineCount - totals.linkedCount - totals.accountFeeCount, 0);
  return totals;
}

async function settlementLedgerSummary(filter) {
  return summarizeLedger(await MarketplaceSettlementLedgerLine.aggregate([
    { $match: filter },
    { $group: { _id: null, ...ledgerTotals } },
  ]));
}

const periodFields = {
  shopId: '$shopId', marketplaceCode: '$marketplaceCode', salesChannelCode: '$salesChannelCode',
  settlementId: '$settlementId', currency: '$currency',
};
const periodKey = row => JSON.stringify(Object.keys(periodFields).map(field => row[field]));

async function listSettlements(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const dateField = query.dateBasis === 'DEPOSIT' ? 'depositAt' : 'periodEndAt';
  const filter = withDateRange(buildScopeFilter(query), dateField, query);
  if (query.settlementId) filter.settlementId = String(query.settlementId);
  if (query.reconciliationStatus) filter.reconciliationStatus = query.reconciliationStatus;

  if (query.hasVariance || query.hasUnlinkedRows) {
    // ponytail: this scans the filtered settlement IDs; move this predicate into a Mongo lookup when a shop has enough settlements to make it material.
    const candidates = await MarketplaceSettlement.find(filter)
      .select({ shopId: 1, marketplaceCode: 1, salesChannelCode: 1, currency: 1, settlementId: 1, totalAmount: 1, netSettlementAmount: 1 })
      .lean();
    const settlementIds = candidates.map((item) => item.settlementId).filter(Boolean);
    const ledgerGroups = settlementIds.length
      ? await MarketplaceSettlementLedgerLine.aggregate([
        { $match: { ...buildScopeFilter(query), settlementId: { $in: settlementIds }, ledgerCategory: 'SETTLEMENT_ACTIVITY' } },
        {
          $group: {
            _id: periodFields,
            ...ledgerTotals,
          },
        },
      ])
      : [];
    const ledgerBySettlement = new Map(ledgerGroups.map(group => [periodKey(group._id), summarizeLedger([group])]));
    filter._id = {
      $in: candidates
        .filter((item) => {
          const group = ledgerBySettlement.get(periodKey(item)) || {};
          const hasVariance = (group.netAmount || 0) !== (item.totalAmount ?? item.netSettlementAmount ?? 0);
          const hasUnlinkedRows = group.unlinkedCount > 0;
          return (!query.hasVariance || hasVariance) && (!query.hasUnlinkedRows || hasUnlinkedRows);
        })
        .map((item) => item._id),
    };
  }

  const [items, total, currencySummary] = await Promise.all([
    MarketplaceSettlement.find(filter)
      .sort({ [dateField]: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    MarketplaceSettlement.countDocuments(filter),
    MarketplaceSettlement.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$currency',
          settlementCount: { $sum: 1 },
          bankConfirmedAmount: {
            $sum: { $cond: [{ $eq: ['$reconciliationStatus', 'RECONCILED'] }, { $ifNull: ['$totalAmount', '$netSettlementAmount'] }, 0] },
          },
          totalAmount: { $sum: { $ifNull: ['$totalAmount', 0] } },
          netSettlementAmount: {
            $sum: { $cond: [{ $ne: ['$netSettlementAmount', 0] }, '$netSettlementAmount', '$totalAmount'] },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]),
  ]);

  const settlementIds = items.map((item) => item.settlementId).filter(Boolean);
  const ledgerGroups = settlementIds.length
    ? await MarketplaceSettlementLedgerLine.aggregate([
      {
        $match: {
          ...buildScopeFilter(query),
          settlementId: { $in: settlementIds },
          ledgerCategory: 'SETTLEMENT_ACTIVITY',
        },
      },
      {
        $group: {
          _id: {
            ...periodFields, transactionType: '$transactionType',
            amountType: '$amountType', amountDescription: '$amountDescription',
          },
          ...ledgerTotals,
        },
      },
    ])
    : [];
  const bySettlement = Map.groupBy(ledgerGroups, group => periodKey(group._id));
  const enriched = items.map(item => {
    const components = bySettlement.get(periodKey(item)) || [];
    const ledgerSummary = summarizeLedger(components);
    return { ...item, ledgerSummary, components: components.map(group => ({ ...group._id, amount: group.netAmount })) };
  });
  return {
    ...toPaginatedResult({
      items: enriched,
      total,
      page,
      limit,
    }),
    summaryByCurrency: currencySummary.map((row) => ({
      currency: row._id || 'USD',
      settlementCount: row.settlementCount || 0,
      bankConfirmedAmount: row.bankConfirmedAmount || 0,
      totalAmount: row.totalAmount || 0,
      netSettlementAmount: row.netSettlementAmount || 0,
    })),
  };
}

async function getSettlement(settlementObjectId) {
  return MarketplaceSettlement.findById(settlementObjectId).lean();
}

async function updateSettlementReconciliation(settlementId, reconciliation) {
  return MarketplaceSettlement.findByIdAndUpdate(settlementId, { $set: reconciliation }, { new: true }).lean();
}

function escapeLedgerRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function listSettlementLedgerLines(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const periodFilter = {
    ...buildScopeFilter(query),
    settlementId: String(query.settlementId),
    ledgerCategory: 'SETTLEMENT_ACTIVITY',
    ...(query.currency && { currency: query.currency }),
  };
  const filter = withDateRange({ ...periodFilter }, 'postedAt', query);
  if (query.linkState === 'UNLINKED') {
    filter.orderItemId = null;
    filter.$expr = { $not: [accountAdvertising] };
  }
  if (query.externalOrderId) {
    filter.externalOrderId = { $regex: escapeLedgerRegex(query.externalOrderId), $options: 'i' };
  }

  // A search narrows the visible lines only. Bank reconciliation always uses the full period.
  const summaries = async () => {
    const filtered = query.dateFrom || query.dateTo || query.externalOrderId || query.linkState === 'UNLINKED';
    const [summary, periodSummary] = await Promise.all([
      settlementLedgerSummary(filter),
      filtered ? settlementLedgerSummary(periodFilter) : null,
    ]);
    return { summary, periodSummary: periodSummary || summary };
  };

  if (query.groupBy === 'ORDER') {
    const hasOrderExpr = {
      $and: [
        { $eq: [{ $type: '$externalOrderId' }, 'string'] },
        { $not: [{ $in: ['$externalOrderId', ['', '---']] }] },
      ],
    };
    const [groupedResult, summary] = await Promise.all([
      MarketplaceSettlementLedgerLine.aggregate([
        { $match: filter },
        { $sort: { postedAt: -1, _id: -1 } },
        {
          $group: {
            _id: {
              hasOrder: hasOrderExpr,
              key: {
                $cond: [
                  hasOrderExpr,
                  { externalOrderId: '$externalOrderId', currency: { $ifNull: ['$currency', 'USD'] } },
                  '$_id',
                ],
              },
            },
            firstId: { $first: '$_id' },
            settlementId: { $first: '$settlementId' },
            postedAt: { $max: '$postedAt' },
            rawReference: { $first: '$rawReference' },
            externalOrderId: { $first: '$externalOrderId' },
            orderId: { $max: '$orderId' },
            orderItemId: { $max: '$orderItemId' },
            currency: { $first: { $ifNull: ['$currency', 'USD'] } },
            transactionTypes: { $addToSet: '$transactionType' },
            skus: { $addToSet: '$sku' },
            amountType: { $first: '$amountType' },
            amountDescription: { $first: '$amountDescription' },
            amount: { $sum: { $ifNull: ['$amount', 0] } },
            lineCount: { $sum: 1 },
            children: {
              $push: {
                _id: '$_id',
                settlementId: '$settlementId',
                postedAt: '$postedAt',
                rawReference: '$rawReference',
                transactionType: '$transactionType',
                amountType: '$amountType',
                amountDescription: '$amountDescription',
                externalOrderId: '$externalOrderId',
                orderId: '$orderId',
                orderItemId: '$orderItemId',
                sku: '$sku',
                amount: '$amount',
                currency: '$currency',
              },
            },
          },
        },
        {
          $project: {
            _id: {
              $cond: [
                '$_id.hasOrder',
                { $concat: ['settlement-order:', '$externalOrderId', ':', '$currency'] },
                '$firstId',
              ],
            },
            settlementId: 1,
            postedAt: 1,
            rawReference: 1,
            externalOrderId: 1,
            orderId: 1,
            orderItemId: 1,
            currency: 1,
            transactionType: {
              $reduce: {
                input: { $filter: { input: '$transactionTypes', as: 't', cond: { $and: [{ $ne: ['$$t', null] }, { $ne: ['$$t', ''] }] } } },
                initialValue: '',
                in: { $cond: [{ $eq: ['$$value', ''] }, '$$this', { $concat: ['$$value', ' / ', '$$this'] }] },
              },
            },
            sku: {
              $reduce: {
                input: { $filter: { input: '$skus', as: 's', cond: { $and: [{ $ne: ['$$s', null] }, { $ne: ['$$s', ''] }] } } },
                initialValue: '',
                in: { $cond: [{ $eq: ['$$value', ''] }, '$$this', { $concat: ['$$value', ', ', '$$this'] }] },
              },
            },
            amountType: { $cond: [{ $gt: ['$lineCount', 1] }, 'ORDER_SUMMARY', '$amountType'] },
            amountDescription: 1,
            amount: 1,
            lineCount: 1,
            children: { $slice: ['$children', 40] },
          },
        },
        {
          $facet: {
            items: [
              { $sort: { postedAt: -1, _id: -1 } },
              { $skip: getPaginationOffset({ page, limit }) },
              { $limit: limit },
            ],
            total: [{ $count: 'count' }],
          },
        },
      ]),
      summaries(),
    ]);
    const facet = groupedResult?.[0] || { items: [], total: [] };
    return {
      ...toPaginatedResult({ items: facet.items || [], total: facet.total?.[0]?.count || 0, page, limit }),
      ...summary,
    };
  }

  const [items, total, summary] = await Promise.all([
    MarketplaceSettlementLedgerLine.find(filter)
      .sort({ postedAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    MarketplaceSettlementLedgerLine.countDocuments(filter),
    summaries(),
  ]);
  return { ...toPaginatedResult({ items, total, page, limit }), ...summary };
}

async function loadSettlementOrderEvidence(settlement) {
  const { shopId, salesChannelCode, marketplaceCode } = settlement;
  const scope = buildScopeFilter({ shopId, salesChannelCode, marketplaceCode });
  const settlementId = String(settlement.settlementId);
  const externalOrderId = { $type: 'string', $nin: ['', '---'] };
  const activities = await MarketplaceSettlementLedgerLine.find({
    ...scope, settlementId, externalOrderId, ledgerCategory: 'SETTLEMENT_ACTIVITY',
  }).select('externalOrderId currency transactionType amountType amountDescription amount').lean();
  if (!activities.length) return { activities, memberships: [], transactions: [], fees: [], refunds: [] };

  const orderScope = { ...scope, externalOrderId: { $in: [...new Set(activities.map(row => row.externalOrderId))] } };
  const [memberships, transactions] = await Promise.all([
    MarketplaceSettlementLedgerLine.aggregate([
      { $match: { ...orderScope, ledgerCategory: 'SETTLEMENT_ACTIVITY', settlementId: { $type: 'string', $ne: '' } } },
      { $group: {
        _id: { externalOrderId: '$externalOrderId', currency: '$currency' },
        activities: { $addToSet: { settlementId: '$settlementId', transactionType: '$transactionType' } },
      } },
    ]),
    MarketplaceSettlementLedgerLine.find({ ...orderScope, ledgerCategory: 'TRANSACTION' })
      .select('externalOrderId settlementId currency transactionType transactionStatus postedAt rawReference.dedupKey').lean(),
  ]);
  const releasedKeys = [...new Set(transactions
    .filter(row => String(row.transactionStatus || '').trim().toUpperCase() === 'RELEASED')
    .map(row => row.rawReference?.dedupKey).filter(Boolean))];
  if (!releasedKeys.length) return { activities, memberships, transactions, fees: [], refunds: [] };

  const [fees, refunds] = await Promise.all([
    MarketplaceFeeLine.find({
      ...orderScope, 'rawReference.dedupKey': {
        $in: releasedKeys.flatMap(key => transactionFeeTypes.map(type => `${key}:${type}`)),
      },
    }).select('externalOrderId currency feeType totalFeeAmount rawReference.dedupKey').lean(),
    RefundRecord.find({
      ...orderScope, refundType: { $ne: 'SUPERSEDED' },
      externalRefundId: { $in: releasedKeys.map(key => `${key}:REFUND`) },
    }).select('externalOrderId currency externalRefundId totalRefundAmount').lean(),
  ]);
  return { activities, memberships, transactions, fees, refunds };
}

async function completeImportBatch(batchId, summary) {
  return FinanceImportBatch.findOneAndUpdate({ _id: batchId, status: 'PROCESSING' }, {
    $set: {
      status: summary.status,
      processedRows: summary.processedRows,
      validRows: summary.validRows,
      skippedRows: summary.skippedRows,
      unlinkedRows: summary.unlinkedRows,
      refundReviewRows: summary.refundReviewRows,
      upserted: summary.upserted,
      errorCount: summary.errors.length,
      errors: summary.errors,
      finishedAt: new Date(),
    },
    $unset: { activeKey: 1 },
  }, { returnDocument: 'after', runValidators: true }).lean();
}

async function upsertSettlement(payload) {
  return upsert(MarketplaceSettlement, {
    shopId: payload.shopId,
    salesChannelCode: payload.salesChannelCode,
    marketplaceCode: payload.marketplaceCode,
    settlementId: payload.settlementId,
  }, payload, true);
}

function useStableSourceIdentity(payload) {
  const { importKey, ...rawReference } = payload.rawReference;
  // Keep the CSV row for evidence without indexing it as the identity of a stable transaction.
  return { ...payload, rawReference: { ...rawReference, ...(importKey ? { sourceRowKey: importKey } : {}) } };
}

async function findTransactionLedgerLineByDedupKey({
  shopId, salesChannelCode, marketplaceCode, dedupKey,
}) {
  return MarketplaceSettlementLedgerLine.findOne({
    shopId: toObjectId(shopId),
    salesChannelCode,
    marketplaceCode,
    ledgerCategory: 'TRANSACTION',
    'rawReference.dedupKey': dedupKey,
  }).select('transactionStatus postedAt expectedReleaseAt deferralReason').lean();
}

async function upsertLedgerLine(payload, { session } = {}) {
  const dedupKey = payload.rawReference?.dedupKey;
  const transaction = payload.ledgerCategory === 'TRANSACTION' && dedupKey;
  const settlementActivity = payload.ledgerCategory === 'SETTLEMENT_ACTIVITY' && dedupKey;
  return upsert(MarketplaceSettlementLedgerLine, {
    shopId: payload.shopId,
    salesChannelCode: payload.salesChannelCode,
    marketplaceCode: payload.marketplaceCode,
    ...(transaction || settlementActivity
      ? { ledgerCategory: payload.ledgerCategory, 'rawReference.dedupKey': dedupKey }
      : { sourceRef: payload.sourceRef, 'rawReference.importKey': payload.rawReference?.importKey }),
  }, transaction ? useStableSourceIdentity(payload) : payload, Boolean(transaction || settlementActivity), 'after', session);
}

function ledgerEvidenceFilter(restore) {
  return restore
    ? { 'rawReference.sourceRowHash': { $type: 'string' }, 'rawReference.raw': { $exists: false } }
    : { 'rawReference.raw': { $type: 'object' }, 'rawReference.sourceRowHash': { $exists: false } };
}

function listLedgerEvidenceBatches(restore) {
  return MarketplaceSettlementLedgerLine.distinct('importBatchId', ledgerEvidenceFilter(restore));
}

function streamLedgerEvidence(batchId, restore) {
  return MarketplaceSettlementLedgerLine.find({ importBatchId: batchId, ...ledgerEvidenceFilter(restore) })
    .select('importBatchId sourceRef shopId salesChannelCode marketplaceCode ledgerCategory amount currency rawReference')
    .lean().cursor({ batchSize: 100 });
}

async function replaceLedgerEvidence(line, rawReference) {
  const result = await MarketplaceSettlementLedgerLine.updateOne({
    _id: line._id, importBatchId: line.importBatchId, sourceRef: line.sourceRef,
    ledgerCategory: line.ledgerCategory, amount: line.amount, currency: line.currency,
    rawReference: { $eq: line.rawReference },
  }, { $set: { rawReference } }, { timestamps: false });
  return result.modifiedCount === 1;
}

function serializeAllocations(allocations = []) {
  return (allocations || [])
    .map((entry) => `${toId(entry.orderItemId)}:${entry.amount}`)
    .sort()
    .join(',');
}

function feeLineChanged(previous, payload) {
  if (!previous) return true;
  return (previous.totalFeeAmount ?? 0) !== (payload.totalFeeAmount ?? 0)
    || (previous.feeAmount ?? 0) !== (payload.feeAmount ?? 0)
    || toId(previous.orderId) !== toId(payload.orderId)
    || toId(previous.orderItemId) !== toId(payload.orderItemId)
    || (previous.allocationMethod || null) !== (payload.allocationMethod || null)
    || serializeAllocations(previous.allocations) !== serializeAllocations(payload.allocations);
}

async function upsertFeeLine(payload, { session } = {}) {
  const dedupKey = payload.rawReference?.dedupKey;
  const nextPayload = dedupKey ? useStableSourceIdentity(payload) : payload;
  const previous = await upsert(MarketplaceFeeLine, {
    shopId: payload.shopId,
    salesChannelCode: payload.salesChannelCode,
    marketplaceCode: payload.marketplaceCode,
    ...(dedupKey
      ? { feeType: payload.feeType, 'rawReference.dedupKey': dedupKey }
      : { sourceRef: payload.sourceRef, 'rawReference.importKey': payload.rawReference?.importKey }),
  }, nextPayload, Boolean(dedupKey), 'before', session);
  return { previous, changed: feeLineChanged(previous, nextPayload) };
}

async function upsertRefundRecord(payload, { session } = {}) {
  return upsert(RefundRecord, {
    shopId: payload.shopId,
    salesChannelCode: payload.salesChannelCode,
    marketplaceCode: payload.marketplaceCode,
    externalRefundId: payload.externalRefundId,
  }, payload, Boolean(payload.rawReference?.dedupKey), 'after', session);
}

async function findRefundByExternalId({ shopId, salesChannelCode, marketplaceCode, externalRefundId }) {
  return RefundRecord.findOne({ shopId: toObjectId(shopId), salesChannelCode, marketplaceCode, externalRefundId }).lean();
}

async function findRefundById(refundId, options) {
  return RefundRecord.findById(refundId, null, options).lean();
}

async function setRefundAllocations(refundId, allocations, { session } = {}) {
  return RefundRecord.findByIdAndUpdate(refundId, { $set: { allocations } }, { returnDocument: 'after', runValidators: true, ...(session ? { session } : {}) }).lean();
}
async function setRefundAllocationsIfUnallocated(refundId, totalRefundAmount, allocations, { session } = {}) {
  return RefundRecord.findOneAndUpdate({ _id: refundId, orderItemId: null, 'allocations.0': { $exists: false }, totalRefundAmount }, { $set: { allocations } }, { returnDocument: 'after', runValidators: true, ...(session ? { session } : {}) }).lean();
}
async function listUnallocatedOrderRefunds({ shopId, salesChannelCode, marketplaceCode, externalOrderId }) {
  return RefundRecord.find({ shopId: toObjectId(shopId), salesChannelCode, marketplaceCode, externalOrderId, orderItemId: null, refundType: { $ne: 'SUPERSEDED' }, 'allocations.0': { $exists: false } }).sort({ refundedAt: 1, _id: 1 }).lean();
}
async function listUnallocatedRefunds(query = {}) {
  const filter = { orderItemId: null, refundType: { $ne: 'SUPERSEDED' }, $expr: { $lt: [{ $sum: '$allocations.amount' }, '$totalRefundAmount'] } };
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  return RefundRecord.find(filter).sort({ refundedAt: -1, _id: -1 }).limit(100).lean();
}

async function listRefundReviewRecords(query = {}) {
  const filter = {
    refundType: { $ne: 'SUPERSEDED' },
    $or: [
      { orderItemId: { $ne: null }, 'allocations.0': { $exists: false } },
      { 'allocations.0': { $exists: true } },
    ],
  };
  if (query.shopId) filter.shopId = toObjectId(query.shopId);
  return RefundRecord.find(filter).sort({ refundedAt: -1, _id: -1 }).limit(500).lean();
}

async function upsertAdsSpend(payload) {
  if (payload.sellerEmployeeCode !== undefined) {
    payload = { ...payload, sellerMappingBackfill: null };
  }
  const scope = {
    shopId: payload.shopId,
    salesChannelCode: payload.salesChannelCode,
    marketplaceCode: payload.marketplaceCode,
    reportDate: payload.reportDate,
  };
  const legacyFilter = { ...scope, campaignName: payload.campaignName, campaignId: null };
  if (!payload.campaignId) return upsert(AdsSpendDaily, legacyFilter, payload, true);

  const identity = { ...scope, campaignId: payload.campaignId, advertiserAccountId: payload.advertiserAccountId || null };
  const update = { $set: cleanNulls(payload) };
  const options = { returnDocument: 'after', runValidators: true, timestamps: false };
  const existing = await AdsSpendDaily.findOneAndUpdate(identity, update, options).lean();
  if (existing) return existing;

  // Upgrade a matching legacy row without guessing aliases for renamed campaigns.
  const legacy = await AdsSpendDaily.findOneAndUpdate({
    ...legacyFilter,
    $or: [{ advertiserAccountId: null }, { advertiserAccountId: identity.advertiserAccountId }],
  }, update, options).lean();
  if (legacy) return legacy;
  try {
    return await upsert(AdsSpendDaily, identity, payload, true);
  } catch (error) {
    if (error.code !== 11000) throw error;
    const raced = await AdsSpendDaily.findOneAndUpdate(identity, update, options).lean();
    if (raced) return raced;
    throw error;
  }
}

function refreshImportedAdsSeller(row, sellerEmployeeCode) {
  return AdsSpendDaily.updateOne({
    _id: row._id,
    importBatchId: row.importBatchId,
    sourceRef: row.sourceRef,
    sellerEmployeeCode: row.sellerEmployeeCode,
    sellerMappingBackfill: null,
    campaignName: row.campaignName,
    portfolioName: row.portfolioName,
  }, { $set: { sellerEmployeeCode } }, { timestamps: false, runValidators: true });
}

async function reconcileMissingAdsSpendToZero({
  shopId,
  salesChannelCode,
  marketplaceCode,
  reportDate,
  presentCampaignIds = [],
  presentCampaignNames = [],
  sourceRef = null,
  importBatchId = null,
}) {
  const filter = {
    shopId,
    salesChannelCode,
    marketplaceCode,
    reportDate,
    spendAmount: { $gt: 0 },
  };
  const exclusions = [];
  if (presentCampaignIds.length) {
    exclusions.push({ campaignId: { $in: presentCampaignIds } });
  }
  if (presentCampaignNames.length) {
    exclusions.push({ campaignId: null, campaignName: { $in: presentCampaignNames } });
  }
  if (exclusions.length) {
    filter.$nor = exclusions;
  }
  const result = await AdsSpendDaily.updateMany(filter, {
    $set: {
      spendAmount: 0,
      sourceRef: sourceRef || null,
      importBatchId: importBatchId || null,
    },
  });
  return result?.modifiedCount || 0;
}

async function listUnassignedSellerAdsRows(query = {}, offset) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 50, maxLimit: 100 });
  const filter = { sellerAttributionSource: 'UNASSIGNED' };
  if (query.advertiserAccountId) filter.advertiserAccountId = query.advertiserAccountId;
  const [items, total] = await Promise.all([
    AdsSpendDaily.find(filter).sort({ reportDate: -1, _id: -1 })
      .skip(offset ?? getPaginationOffset({ page, limit })).limit(limit).lean(),
    AdsSpendDaily.countDocuments(filter),
  ]);
  return toPaginatedResult({ items, total, page, limit });
}

async function latestFinancialInputTimes(orderItemIds) {
  const ids = orderItemIds.map(toObjectId);
  const [fees, refunds] = await Promise.all([
    MarketplaceFeeLine.aggregate([
      { $match: { $or: [{ orderItemId: { $in: ids } }, { 'allocations.orderItemId': { $in: ids } }] } },
      { $project: { updatedAt: 1, affectedItems: { $cond: [
        { $gt: [{ $size: { $ifNull: ['$allocations', []] } }, 0] },
        { $setIntersection: ['$allocations.orderItemId', ids] },
        ['$orderItemId'],
      ] } } },
      { $unwind: '$affectedItems' },
      { $group: { _id: '$affectedItems', updatedAt: { $max: '$updatedAt' } } },
    ]),
    RefundRecord.aggregate([
      { $match: { $or: [{ orderItemId: { $in: ids } }, { 'allocations.orderItemId': { $in: ids } }] } },
      { $project: { updatedAt: 1, affectedItems: { $cond: [
        { $gt: [{ $size: { $ifNull: ['$allocations', []] } }, 0] },
        { $setIntersection: ['$allocations.orderItemId', ids] },
        ['$orderItemId'],
      ] } } },
      { $unwind: '$affectedItems' },
      { $group: { _id: '$affectedItems', updatedAt: { $max: '$updatedAt' } } },
    ]),
  ]);
  return [...fees, ...refunds].map((row) => ({ orderItemId: row._id, updatedAt: row.updatedAt }));
}

async function sumFeesByOrderItem(orderItemId) {
  const _id = new mongoose.Types.ObjectId(String(orderItemId));
  const result = await MarketplaceFeeLine.aggregate([
    {
      $match: {
        $or: [
          { orderItemId: _id, 'allocations.0': { $exists: false } },
          { 'allocations.orderItemId': _id },
        ],
      },
    },
    {
      $project: {
        allocatedAmount: {
          $cond: [
            { $gt: [{ $size: { $ifNull: ['$allocations', []] } }, 0] },
            { $sum: { $map: { input: { $filter: { input: '$allocations', as: 'allocation', cond: { $eq: ['$$allocation.orderItemId', _id] } } }, as: 'allocation', in: '$$allocation.amount' } } },
            '$totalFeeAmount',
          ],
        },
      },
    },
    { $group: { _id: null, total: { $sum: '$allocatedAmount' } } },
  ]);
  return result.length ? result[0].total : null;
}

async function hasAllocatedFeesByOrderItem(orderItemId) {
  return Boolean(await MarketplaceFeeLine.exists({ 'allocations.orderItemId': toObjectId(orderItemId) }));
}

async function sumRefundsByOrderItem(orderItemId) {
  const _id = new mongoose.Types.ObjectId(String(orderItemId));
  const result = await RefundRecord.aggregate([
    {
      $match: {
        refundType: { $ne: 'SUPERSEDED' },
        $or: [
          { orderItemId: _id, 'allocations.0': { $exists: false } },
          { 'allocations.orderItemId': _id },
        ],
      },
    },
    {
      $project: {
        allocatedAmount: {
          $cond: [
            { $gt: [{ $size: { $ifNull: ['$allocations', []] } }, 0] },
            { $sum: { $map: { input: { $filter: { input: '$allocations', as: 'allocation', cond: { $eq: ['$$allocation.orderItemId', _id] } } }, as: 'allocation', in: '$$allocation.amount' } } },
            '$totalRefundAmount',
          ],
        },
      },
    },
    { $group: { _id: null, total: { $sum: '$allocatedAmount' } } },
  ]);
  return result.length ? result[0].total : null;
}

module.exports = {
  listLedgerEvidenceBatches,
  streamLedgerEvidence,
  replaceLedgerEvidence,
  refreshImportedAdsSeller,
  buildScopeFilter,
  completeImportBatch,
  createImportBatch,
  claimQueuedImportBatch,
  updateImportProgress,
  failImportBatch,
  findActiveImportBatch,
  findImportBatchByContentHash,
  findImportBatchByIdempotency,
  findImportBatchById,
  listForecastBatches,
  listForecastEvidence,
  findCompletedImportBatchBySourceRef,
  findCompletedSettlementImport,
  listSourceReferencesByOrderItem,
  initializeImportBatchRecalculation,
  linkLedgerRowToOrder,
  linkLedgerRowToOrderItem,
  linkUnlinkedFinanceRowsForOrderItem,
  listImportBatches,
  listUnlinkedLedgerRows,
  listSettlements,
  getSettlement,
  updateSettlementReconciliation,
  listSettlementLedgerLines,
  loadSettlementOrderEvidence,
  listImportedData,
  listUnassignedSellerAdsRows,
  markImportBatchRecalculationCompleted,
  markImportBatchRecalculationFailed,
  latestFinancialInputTimes,
  sumFeesByOrderItem,
  hasAllocatedFeesByOrderItem,
  sumRefundsByOrderItem,
  upsertAdsSpend,
  reconcileMissingAdsSpendToZero,
  upsertFeeLine,
  findTransactionLedgerLineByDedupKey,
  upsertLedgerLine,
  upsertRefundRecord,
  findRefundByExternalId,
  findRefundById,
  setRefundAllocations,
  setRefundAllocationsIfUnallocated,
  listUnallocatedRefunds,
  listUnallocatedOrderRefunds,
  listRefundReviewRecords,
  upsertSettlement,
};
