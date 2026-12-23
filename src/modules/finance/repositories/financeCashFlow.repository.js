const mongoose = require('mongoose');
const { withDateRange } = require('./importDateRange');
const { calendarDate, isPostedDateOnly } = require('../importDates');
const { resolveReportTimeZone } = require('../../../shared/utils/reportTimeZone');
const FinanceImportBatch = require('../models/financeImportBatch.model');
const MarketplaceFeeLine = require('../models/marketplaceFeeLine.model');
const MarketplaceSettlement = require('../models/marketplaceSettlement.model');
const MarketplaceSettlementLedgerLine = require('../models/marketplaceSettlementLedgerLine.model');
const { getPaginationOffset, normalizePagination } = require('../../../shared/utils/pagination');

const UPPER_TRIM = (field) => ({ $toUpper: { $trim: { input: { $ifNull: [field, ''] } } } });
const sumIf = (cond, expr = '$amount') => ({ $sum: { $cond: [cond, expr, 0] } });

function dateOnlyMatch(fieldPath) {
  return {
    $and: [
      { $eq: [{ $type: fieldPath }, 'string'] },
      { $regexMatch: { input: fieldPath, regex: calendarDate.source } },
    ],
  };
}

function postedDateOnlyExpression() {
  return {
    $or: [
      { $eq: ['$rawReference.postedDateOnly', true] },
      dateOnlyMatch('$rawReference.raw.date/time'),
      dateOnlyMatch('$rawReference.raw.posted-date-time'),
      {
        $and: [
          { $in: [{ $ifNull: ['$rawReference.raw.posted-date-time', ''] }, [null, '']] },
          dateOnlyMatch('$rawReference.raw.posted-date'),
        ],
      },
    ],
  };
}

function dayKeyExpression(dateField, dateOnlyCond, timeZone) {
  const tz = timeZone ? resolveReportTimeZone(timeZone) : 'UTC';
  return {
    $cond: [
      { $eq: [{ $type: dateField }, 'date'] },
      {
        $cond: [
          dateOnlyCond,
          { $dateToString: { format: '%Y-%m-%d', date: dateField, timezone: 'UTC' } },
          { $dateToString: { format: '%Y-%m-%d', date: dateField, timezone: tz } },
        ],
      },
      null,
    ],
  };
}

function toObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value;
}

function scopeFilter(query = {}) {
  const filter = {};
  if (query.shopId) {
    const requestedShopId = toObjectId(query.shopId);
    const scopedShopIds = Array.isArray(query.shopIds) ? query.shopIds.map(toObjectId) : null;
    filter.shopId = scopedShopIds && !scopedShopIds.some((shopId) => String(shopId) === String(requestedShopId))
      ? { $in: [] }
      : requestedShopId;
  } else if (query.shopIds) {
    filter.shopId = { $in: query.shopIds.map(toObjectId) };
  }
  if (query.salesChannelCode) filter.salesChannelCode = query.salesChannelCode;
  if (query.marketplaceCode) filter.marketplaceCode = query.marketplaceCode;
  if (query.currency) filter.currency = query.currency;
  return filter;
}

function reconciliationStatus(row = {}) {
  if (row.orderItemId) return 'LINKED';
  if (row.orderId) return 'NEEDS_REVIEW';
  return 'UNLINKED';
}

function reconciliationExpression() {
  return {
    $switch: {
      branches: [
        { case: { $ifNull: ['$orderItemId', false] }, then: 'LINKED' },
        { case: { $ifNull: ['$orderId', false] }, then: 'NEEDS_REVIEW' },
      ],
      default: 'UNLINKED',
    },
  };
}

function movementProjection({ sourceKind, amount }) {
  return {
    _id: 1,
    occurredAt: '$postedAt',
    'rawReference.postedDateOnly': 1,
    'rawReference.raw.date/time': 1,
    'rawReference.raw.posted-date-time': 1,
    'rawReference.raw.posted-date': 1,
    sourceKind,
    transactionType: { $ifNull: ['$transactionType', null] },
    transactionStatus: { $ifNull: ['$transactionStatus', null] },
    expectedReleaseAt: { $ifNull: ['$expectedReleaseAt', null] },
    deferralReason: { $ifNull: ['$deferralReason', null] },
    amountType: { $ifNull: ['$amountType', null] },
    amountDescription: { $ifNull: ['$amountDescription', null] },
    amount,
    currency: { $ifNull: ['$currency', 'USD'] },
    orderId: { $ifNull: ['$orderId', null] },
    orderItemId: { $ifNull: ['$orderItemId', null] },
    externalOrderId: { $ifNull: ['$externalOrderId', null] },
    settlementId: { $ifNull: ['$settlementId', null] },
    settlementRecordId: { $ifNull: ['$marketplaceSettlementId', null] },
    sourceRef: { $ifNull: ['$sourceRef', null] },
    importBatchId: { $ifNull: ['$importBatchId', null] },
    reason: { $ifNull: ['$feeType', { $ifNull: ['$amountType', '$transactionType'] }] },
  };
}

function movementClassifications() {
  const isTx = { $eq: ['$sourceKind', 'TRANSACTION'] };
  const isSet = { $eq: ['$sourceKind', 'SETTLEMENT_ACTIVITY'] };
  const isTxRefund = { $in: ['$txTypeUpper', ['REFUND', 'CHARGEBACK REFUND']] };
  const isTxAds = {
    $or: [
      { $in: ['$txTypeUpper', ['SERVICE FEES', 'SERVICE FEE', 'SERVICEFEE']] },
      { $eq: ['$amtTypeUpper', 'COST OF ADVERTISING'] },
    ],
  };
  const isTxOrder = { $and: [isTx, { $not: [{ $or: [isTxRefund, isTxAds] }] }] };
  const isDeferred = { $and: [isTx, { $eq: ['$txStatusUpper', 'DEFERRED'] }] };
  const isReleased = { $and: [isTx, { $eq: ['$txStatusUpper', 'RELEASED'] }] };
  const isSetOrder = { $and: [isSet, { $eq: ['$txTypeUpper', 'ORDER'] }] };
  const isSetChargeback = { $and: [isSet, { $in: ['$txTypeUpper', ['CHARGEBACK REFUND', 'CHARGEBACK']] }] };
  const isSetRefund = { $and: [isSet, { $eq: ['$txTypeUpper', 'REFUND'] }] };
  const isSetAds = {
    $and: [
      isSet,
      {
        $or: [
          { $in: ['$txTypeUpper', ['SERVICEFEE', 'SERVICE FEES', 'SERVICE FEE']] },
          { $eq: ['$amtTypeUpper', 'COST OF ADVERTISING'] },
        ],
      },
    ],
  };
  const isSetOther = { $and: [isSet, { $not: [{ $or: [isSetOrder, isSetRefund, isSetChargeback, isSetAds] }] }] };
  return {
    isTx,
    isSet,
    isTxRefund,
    isTxAds,
    isTxOrder,
    isDeferred,
    isReleased,
    isSetOrder,
    isSetChargeback,
    isSetRefund,
    isSetAds,
    isSetOther,
    isSetPrincipal: { $and: [isSetOrder, { $eq: ['$amtTypeUpper', 'ITEMPRICE'] }, { $eq: ['$amtDescUpper', 'PRINCIPAL'] }] },
    isSetShipping: { $and: [isSetOrder, { $eq: ['$amtTypeUpper', 'ITEMPRICE'] }, { $eq: ['$amtDescUpper', 'SHIPPING'] }] },
    isSetItemFees: { $and: [isSetOrder, { $eq: ['$amtTypeUpper', 'ITEMFEES'] }] },
  };
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function movementGroupByOrderStages(c) {
  return [
    { $sort: { occurredAt: -1, _id: -1 } },
    {
      $group: {
        _id: {
          hasOrder: {
            $and: [
              { $eq: [{ $type: '$externalOrderId' }, 'string'] },
              { $not: [{ $in: ['$externalOrderId', ['', '---']] }] },
            ],
          },
          key: {
            $cond: [
              {
                $and: [
                  { $eq: [{ $type: '$externalOrderId' }, 'string'] },
                  { $not: [{ $in: ['$externalOrderId', ['', '---']] }] },
                ],
              },
              { sourceKind: '$sourceKind', currency: '$currency', externalOrderId: '$externalOrderId' },
              '$_id',
            ],
          },
        },
        firstId: { $first: '$_id' },
        occurredAt: { $max: '$occurredAt' },
        rawReference: { $first: '$rawReference' },
        sourceKind: { $first: '$sourceKind' },
        transactionType: { $first: '$transactionType' },
        transactionStatus: { $first: '$transactionStatus' },
        expectedReleaseAt: { $max: '$expectedReleaseAt' },
        deferralReason: { $first: '$deferralReason' },
        currency: { $first: '$currency' },
        orderId: { $max: '$orderId' },
        orderItemId: { $max: '$orderItemId' },
        externalOrderId: { $first: '$externalOrderId' },
        settlementId: { $max: '$settlementId' },
        settlementRecordId: { $max: '$settlementRecordId' },
        sourceRef: { $first: '$sourceRef' },
        importBatchId: { $first: '$importBatchId' },
        reason: { $first: '$reason' },
        amount: { $sum: '$amount' },
        feeAmount: sumIf({ $or: [c.isSetItemFees, { $eq: ['$sourceKind', 'FEE'] }] }),
        refundAmount: sumIf({ $or: [c.isTxRefund, c.isSetRefund, c.isSetChargeback] }),
        lineCount: { $sum: 1 },
        hasUnlinked: { $max: { $cond: [{ $eq: ['$reconciliationStatus', 'UNLINKED'] }, 1, 0] } },
        hasNeedsReview: { $max: { $cond: [{ $eq: ['$reconciliationStatus', 'NEEDS_REVIEW'] }, 1, 0] } },
        children: {
          $push: {
            _id: '$_id',
            occurredAt: '$occurredAt',
            rawReference: '$rawReference',
            sourceKind: '$sourceKind',
            transactionType: '$transactionType',
            transactionStatus: '$transactionStatus',
            expectedReleaseAt: '$expectedReleaseAt',
            deferralReason: '$deferralReason',
            amount: '$amount',
            currency: '$currency',
            reconciliationStatus: '$reconciliationStatus',
            orderId: '$orderId',
            orderItemId: '$orderItemId',
            externalOrderId: '$externalOrderId',
            settlementId: '$settlementId',
            settlementRecordId: '$settlementRecordId',
            sourceRef: '$sourceRef',
            importBatchId: '$importBatchId',
            reason: { $ifNull: ['$amountDescription', '$reason'] },
          },
        },
      },
    },
    {
      $project: {
        _id: {
          $cond: [
            '$_id.hasOrder',
            { $concat: ['order:', '$sourceKind', ':', '$currency', ':', '$externalOrderId'] },
            '$firstId',
          ],
        },
        occurredAt: 1,
        rawReference: 1,
        sourceKind: 1,
        transactionType: 1,
        transactionStatus: 1,
        expectedReleaseAt: 1,
        deferralReason: 1,
        currency: 1,
        orderId: 1,
        orderItemId: 1,
        externalOrderId: 1,
        settlementId: 1,
        settlementRecordId: 1,
        sourceRef: 1,
        importBatchId: 1,
        reason: 1,
        amount: 1,
        feeAmount: 1,
        refundAmount: 1,
        lineCount: 1,
        reconciliationStatus: {
          $switch: {
            branches: [
              { case: { $eq: ['$hasUnlinked', 1] }, then: 'UNLINKED' },
              { case: { $eq: ['$hasNeedsReview', 1] }, then: 'NEEDS_REVIEW' },
            ],
            default: 'LINKED',
          },
        },
        children: { $slice: ['$children', 40] },
      },
    },
  ];
}

function movementPipeline(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const ledgerFilter = withDateRange(scopeFilter(query), 'postedAt', query);
  if (query.workspace) ledgerFilter.ledgerCategory = query.workspace === 'CASH_FLOW' ? 'TRANSACTION' : 'SETTLEMENT_ACTIVITY';
  const feesOnly = query.workspace === 'CASH_FLOW' && query.sourceKind === 'FEE';
  const feeFilter = withDateRange(scopeFilter(query), 'postedAt', query);
  const feeCollection = MarketplaceFeeLine.collection.name;
  const c = movementClassifications();
  const itemMatch = {};
  if (query.sourceKind) itemMatch.sourceKind = query.sourceKind;
  if (query.transactionStatus) itemMatch.txStatusUpper = query.transactionStatus;
  if (query.externalOrderId) {
    itemMatch.externalOrderId = { $regex: escapeRegex(query.externalOrderId), $options: 'i' };
  }
  if (query.releaseDate) {
    itemMatch.sourceKind = 'TRANSACTION';
    itemMatch.txStatusUpper = 'DEFERRED';
    itemMatch.releaseDayKey = query.releaseDate;
  }
  const itemPrefix = Object.keys(itemMatch).length ? [{ $match: itemMatch }] : [];
  const groupStages = query.groupBy === 'ORDER' ? movementGroupByOrderStages(c) : [];

  const stages = [
    { $match: ledgerFilter },
    {
      $project: movementProjection({
        sourceKind: { $cond: [{ $eq: ['$ledgerCategory', 'TRANSACTION'] }, 'TRANSACTION', 'SETTLEMENT_ACTIVITY'] },
        amount: { $ifNull: ['$amount', 0] },
      }),
    },
    { $addFields: { reconciliationStatus: reconciliationExpression() } },
    ...(!query.workspace || feesOnly ? [{
      $unionWith: {
        coll: feeCollection,
        pipeline: [
          { $match: feeFilter },
          {
            $project: movementProjection({
              sourceKind: 'FEE',
              amount: { $multiply: [-1, { $ifNull: ['$totalFeeAmount', 0] }] },
            }),
          },
          { $addFields: { reconciliationStatus: reconciliationExpression() } },
        ],
      },
    }] : []),
    {
      $addFields: {
        txTypeUpper: UPPER_TRIM('$transactionType'),
        txStatusUpper: UPPER_TRIM('$transactionStatus'),
        amtTypeUpper: UPPER_TRIM('$amountType'),
        amtDescUpper: UPPER_TRIM('$amountDescription'),
        dayKey: dayKeyExpression('$occurredAt', postedDateOnlyExpression(), query.timeZone),
        releaseDayKey: {
          $ifNull: [
            dayKeyExpression('$expectedReleaseAt', { $literal: false }, query.timeZone),
            'UNSCHEDULED',
          ],
        },
      },
    },
  ];
  if (feesOnly) stages.push({ $match: { sourceKind: 'FEE' } });
  if (query.status) stages.push({ $match: { reconciliationStatus: query.status } });
  stages.push({
    $facet: {
      items: [
        ...itemPrefix,
        ...groupStages,
        { $sort: { occurredAt: -1, _id: -1 } },
        { $skip: getPaginationOffset({ page, limit }) },
        { $limit: limit },
      ],
      total: [...itemPrefix, ...groupStages, { $count: 'count' }],
      summaryByCurrency: [
        {
          $group: {
            _id: '$currency',
            transactionNetAmount: sumIf(c.isTx),
            deferredOrderAmount: sumIf({ $and: [c.isDeferred, c.isTxOrder] }),
            deferredRefundAmount: sumIf({ $and: [c.isDeferred, c.isTxRefund] }),
            deferredNetAmount: sumIf(c.isDeferred),
            deferredCount: sumIf(c.isDeferred, 1),
            releasedOrderAmount: sumIf({ $and: [c.isReleased, c.isTxOrder] }),
            releasedRefundAmount: sumIf({ $and: [c.isReleased, c.isTxRefund] }),
            releasedAdsAmount: sumIf({ $and: [c.isReleased, c.isTxAds] }),
            releasedNetAmount: sumIf(c.isReleased),
            releasedCount: sumIf(c.isReleased, 1),
            feeAmount: sumIf({ $eq: ['$sourceKind', 'FEE'] }),
            settlementPrincipalAmount: sumIf(c.isSetPrincipal),
            settlementShippingAmount: sumIf(c.isSetShipping),
            settlementItemFeesAmount: sumIf(c.isSetItemFees),
            settlementOrderNetAmount: sumIf(c.isSetOrder),
            settlementRefundAmount: sumIf(c.isSetRefund),
            settlementChargebackAmount: sumIf(c.isSetChargeback),
            settlementAdsAmount: sumIf(c.isSetAds),
            settlementOtherAmount: sumIf(c.isSetOther),
            unlinkedCount: sumIf({ $eq: ['$reconciliationStatus', 'UNLINKED'] }, 1),
            needsReviewCount: sumIf({ $eq: ['$reconciliationStatus', 'NEEDS_REVIEW'] }, 1),
          },
        },
        { $sort: { _id: 1 } },
      ],
      dailyTransactions: [
        { $match: { sourceKind: 'TRANSACTION', dayKey: { $ne: null } } },
        {
          $group: {
            _id: { currency: '$currency', date: '$dayKey' },
            deferredOrderAmount: sumIf({ $and: [c.isDeferred, c.isTxOrder] }),
            deferredRefundAmount: sumIf({ $and: [c.isDeferred, c.isTxRefund] }),
            deferredNetAmount: sumIf(c.isDeferred),
            deferredCount: sumIf(c.isDeferred, 1),
            releasedOrderAmount: sumIf({ $and: [c.isReleased, c.isTxOrder] }),
            releasedRefundAmount: sumIf({ $and: [c.isReleased, c.isTxRefund] }),
            releasedAdsAmount: sumIf({ $and: [c.isReleased, c.isTxAds] }),
            releasedNetAmount: sumIf(c.isReleased),
            releasedCount: sumIf(c.isReleased, 1),
          },
        },
        { $sort: { '_id.date': 1, '_id.currency': 1 } },
      ],
      dailySettlementActivity: [
        { $match: { sourceKind: 'SETTLEMENT_ACTIVITY', dayKey: { $ne: null } } },
        {
          $group: {
            _id: { currency: '$currency', date: '$dayKey' },
            orderNetAmount: sumIf(c.isSetOrder),
            refundAmount: sumIf(c.isSetRefund),
            chargebackAmount: sumIf(c.isSetChargeback),
            adsAmount: sumIf(c.isSetAds),
            otherAmount: sumIf(c.isSetOther),
            netAmount: { $sum: '$amount' },
            lineCount: { $sum: 1 },
          },
        },
        { $sort: { '_id.date': 1, '_id.currency': 1 } },
      ],
      releaseScheduleByDate: [
        { $match: { sourceKind: 'TRANSACTION', txStatusUpper: 'DEFERRED' } },
        {
          $group: {
            _id: { currency: '$currency', date: '$releaseDayKey' },
            deferredOrderAmount: sumIf(c.isTxOrder),
            deferredRefundAmount: sumIf(c.isTxRefund),
            deferredNetAmount: { $sum: '$amount' },
            txCount: { $sum: 1 },
          },
        },
        { $sort: { '_id.date': 1, '_id.currency': 1 } },
      ],
    },
  });
  return stages;
}

async function settlementSummary(query = {}) {
  const settlementFilter = withDateRange(scopeFilter(query), 'depositAt', query);
  const ledgerCollection = MarketplaceSettlementLedgerLine.collection.name;
  const [result] = await MarketplaceSettlement.aggregate([
    { $match: settlementFilter },
    {
      $lookup: {
        from: ledgerCollection,
        let: { settlementId: '$settlementId', shopId: '$shopId' },
        pipeline: [
          {
            $match: {
              ledgerCategory: 'SETTLEMENT_ACTIVITY',
              $expr: {
                $and: [
                  { $eq: ['$settlementId', '$$settlementId'] },
                  { $eq: ['$shopId', '$$shopId'] },
                ],
              },
            },
          },
          { $group: { _id: null, netAmount: { $sum: '$amount' } } },
        ],
        as: 'ledger',
      },
    },
    {
      $project: {
        currency: { $ifNull: ['$currency', 'USD'] },
        reconciliationStatus: { $ifNull: ['$reconciliationStatus', 'OPEN'] },
        payoutAmount: {
          $cond: [{ $ne: [{ $ifNull: ['$netSettlementAmount', 0] }, 0] }, '$netSettlementAmount', '$totalAmount'],
        },
        ledgerNetAmount: { $ifNull: [{ $arrayElemAt: ['$ledger.netAmount', 0] }, 0] },
        depositDayKey: dayKeyExpression('$depositAt', dateOnlyMatch('$rawReference.raw.deposit-date'), query.timeZone),
      },
    },
    {
      $facet: {
        summaryByCurrency: [
          {
            $group: {
              _id: '$currency',
              settlementPayoutAmount: { $sum: { $ifNull: ['$payoutAmount', 0] } },
              settlementCount: { $sum: 1 },
              payoutVarianceCount: { $sum: { $cond: [{ $ne: ['$payoutAmount', '$ledgerNetAmount'] }, 1, 0] } },
            },
          },
        ],
        payoutByDepositDate: [
          { $match: { depositDayKey: { $ne: null } } },
          {
            $group: {
              _id: { currency: '$currency', date: '$depositDayKey' },
              settlementCount: { $sum: 1 },
              payoutAmount: { $sum: { $ifNull: ['$payoutAmount', 0] } },
              reconciledAmount: {
                $sum: { $cond: [{ $eq: ['$reconciliationStatus', 'RECONCILED'] }, { $ifNull: ['$payoutAmount', 0] }, 0] },
              },
              openAmount: {
                $sum: { $cond: [{ $ne: ['$reconciliationStatus', 'RECONCILED'] }, { $ifNull: ['$payoutAmount', 0] }, 0] },
              },
              varianceCount: { $sum: { $cond: [{ $ne: ['$payoutAmount', '$ledgerNetAmount'] }, 1, 0] } },
            },
          },
          { $sort: { '_id.date': 1, '_id.currency': 1 } },
        ],
      },
    },
  ]);
  return {
    summaryByCurrency: result?.summaryByCurrency || [],
    payoutByDepositDate: result?.payoutByDepositDate || [],
  };
}

function mapCashFlowItem({
  rawReference,
  txTypeUpper,
  txStatusUpper,
  amtTypeUpper,
  amtDescUpper,
  dayKey,
  releaseDayKey,
  amountType,
  amountDescription,
  children,
  ...row
}) {
  return {
    ...row,
    ...(row.occurredAt && isPostedDateOnly(rawReference) && { occurredDate: row.occurredAt.toISOString().slice(0, 10) }),
    reconciliationStatus: row.reconciliationStatus || reconciliationStatus(row),
    ...(Array.isArray(children) ? { children: children.map(mapCashFlowItem) } : {}),
  };
}
function emptyCurrencySummary(currency) {
  return {
    currency,
    transactionNetAmount: 0,
    deferredOrderAmount: 0,
    deferredRefundAmount: 0,
    deferredNetAmount: 0,
    deferredCount: 0,
    releasedOrderAmount: 0,
    releasedRefundAmount: 0,
    releasedAdsAmount: 0,
    releasedNetAmount: 0,
    releasedCount: 0,
    feeAmount: 0,
    settlementPayoutAmount: 0,
    settlementCount: 0,
    settlementPrincipalAmount: 0,
    settlementShippingAmount: 0,
    settlementItemFeesAmount: 0,
    settlementOrderNetAmount: 0,
    settlementRefundAmount: 0,
    settlementChargebackAmount: 0,
    settlementAdsAmount: 0,
    settlementOtherAmount: 0,
    unlinkedCount: 0,
    payoutVarianceCount: 0,
  };
}

async function importErrorCount(query = {}) {
  const filter = withDateRange(scopeFilter(query), 'createdAt', query);
  if (query.workspace) filter.sourceType = query.workspace === 'CASH_FLOW' ? 'TRANSACTIONS' : 'SETTLEMENTS';
  filter.status = { $in: ['FAILED', 'PARTIAL_FAILED'] };
  const [result] = await FinanceImportBatch.aggregate([
    { $match: filter },
    { $group: { _id: null, count: { $sum: { $ifNull: ['$errorCount', 0] } } } },
  ]);
  return result?.count || 0;
}

async function getCashFlow(query = {}) {
  const { page, limit } = normalizePagination(query, { defaultLimit: 20, maxLimit: 100 });
  const [movementResult, settlementData, errors] = await Promise.all([
    MarketplaceSettlementLedgerLine.aggregate(movementPipeline(query)),
    query.workspace === 'CASH_FLOW' ? {} : settlementSummary(query),
    importErrorCount(query),
  ]);
  const movement = movementResult?.[0] || {
    items: [],
    total: [],
    summaryByCurrency: [],
    dailyTransactions: [],
    dailySettlementActivity: [],
  };
  const summaries = new Map((movement.summaryByCurrency || []).map((row) => {
    const currency = row._id || 'USD';
    return [currency, { ...emptyCurrencySummary(currency), ...row, currency }];
  }));
  for (const row of settlementData.summaryByCurrency || []) {
    const currency = row._id || 'USD';
    const summary = summaries.get(currency) || emptyCurrencySummary(currency);
    summary.settlementPayoutAmount = row.settlementPayoutAmount || 0;
    summary.settlementCount = row.settlementCount || 0;
    summary.payoutVarianceCount = row.payoutVarianceCount || 0;
    summaries.set(currency, summary);
  }
  return {
    summaryByCurrency: [...summaries.values()].sort((left, right) => left.currency.localeCompare(right.currency)),
    dailyTransactions: (movement.dailyTransactions || []).map(({ _id, ...row }) => ({
      currency: _id?.currency || 'USD',
      date: _id?.date,
      ...row,
    })),
    dailySettlementActivity: (movement.dailySettlementActivity || []).map(({ _id, ...row }) => ({
      currency: _id?.currency || 'USD',
      date: _id?.date,
      ...row,
    })),
    payoutByDepositDate: (settlementData.payoutByDepositDate || []).map(({ _id, ...row }) => ({
      currency: _id?.currency || 'USD',
      date: _id?.date,
      ...row,
    })),
    releaseScheduleByDate: (movement.releaseScheduleByDate || []).map(({ _id, ...row }) => ({
      currency: _id?.currency || 'USD',
      date: _id?.date,
      ...row,
    })),
    importErrorCount: errors,
    items: (movement.items || []).map(mapCashFlowItem),
    pagination: { total: movement.total?.[0]?.count || 0, page, limit },
  };
}

module.exports = { getCashFlow, movementPipeline, reconciliationStatus, scopeFilter };
