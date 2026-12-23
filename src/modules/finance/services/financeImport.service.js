const { allocateTransactionFee, resolveTransactionOrder } = require('./transactionFeeAllocation.service');
const AppError = require('../../../shared/errors/appError');
const config = require('../../../config');
const crypto = require('crypto');
const fs = require('fs');
const mongoose = require('mongoose');
const path = require('path');
const logger = require('../../../shared/utils/logger');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const authPublic = require('../../auth/public');
const { getPaginationOffset } = require('../../../shared/utils/pagination');
const mediaPublic = require('../../media/public');
const orderPublic = require('../../order/public');
const auditPublic = require('../../audit/public');
const { financePermissions, financeSourceTypes } = require('../constants/finance.constants');
const {
  toImportBatchDto,
  toImportedDataDto,
  toPaginatedImportResponse,
} = require('../dtos/financeImport.dto');
const repository = require('../repositories/financeImport.repository');
const { enqueueFinanceImport } = require('./financeImportQueue.service');
const { enqueueSnapshotRecalculation } = require('./financeSnapshotQueue.service');
const adsUnassignedRowRepository = require('../repositories/adsUnassignedRow.repository');
const financeAccess = require('./financeAccess.service');
const adsShopMappingService = require('./adsShopMapping.service');
const { isDurableReportAsset, ledgerSources, readVerifiedLedgerSource, referenceLedgerRaw } = require('./ledgerSourceEvidence');
const {
  parseAdsCsv,
  parseDate,
  parseSettlementTxt,
  parseTransactionCsv,
  refundGross,
  splitRefundKey,
} = require('./financeImport.parser');

const { prepareTransactions, reconcileSettlement } = require('./refundConflictImport');

const importSourceTypes = Object.freeze({
  TRANSACTIONS: 'TRANSACTIONS',
  SETTLEMENTS: 'SETTLEMENTS',
  ADS: 'ADS',
});
const importActions = Object.freeze({
  [importSourceTypes.TRANSACTIONS]: 'FINANCE_TRANSACTIONS_IMPORTED',
  [importSourceTypes.SETTLEMENTS]: 'FINANCE_SETTLEMENTS_IMPORTED',
  [importSourceTypes.ADS]: 'FINANCE_ADS_IMPORTED',
});

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function assertGlobalAccess(permission, authContext = {}) {
  if (!financeAccess.hasGlobal(authContext, permission)) throw forbidden();
}

function assertImportAccess(context, authContext = {}) {
  if (financeAccess.hasGlobal(authContext, financePermissions.WRITE)) return;
  const canWriteShop = (financeAccess.accessConditions(authContext, financePermissions.WRITE) || [])
    .some((condition) => condition.shopId && String(condition.shopId) === String(context.shopId));
  if (!canWriteShop) throw forbidden();
}

function isDryRun(value) {
  if (value === false || value === 'false') return false;
  return true;
}

function trustedExtensionShopId(authContext = {}) {
  if (authContext.tokenType !== 'EXTENSION') return null;
  return authContext.scopes?.find((scope) => scope.scopeType === 'shop')?.scopeId || null;
}

function normalizeContext(context = {}, authContext) {
  const shopId = trustedExtensionShopId(authContext) || context.shopId;
  assertValidObjectId(shopId, 'shopId');
  const normalized = {
    shopId,
    salesChannelCode: String(context.salesChannelCode || '').trim().toUpperCase(),
    marketplaceCode: String(context.marketplaceCode || '').trim().toUpperCase(),
    sourceRef: String(context.sourceRef || 'finance-import').trim(),
    dryRun: isDryRun(context.dryRun),
    reconcileMissingToZero: context.reconcileMissingToZero === true || context.reconcileMissingToZero === 'true',
    reportDate: context.reportDate ? parseDate(context.reportDate) : null,
    importBatchId: context.importBatchId || null,
    allowedAdsImportKeys: Array.isArray(context.allowedAdsImportKeys) ? context.allowedAdsImportKeys : null,
  };

  if (!normalized.salesChannelCode || !normalized.marketplaceCode) {
    throw appError('Validation failed', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, [
      { message: 'salesChannelCode and marketplaceCode are required' },
    ]);
  }

  assertImportAccess(normalized, authContext);
  return normalized;
}

function createSummary(context) {
  const summary = {
    dryRun: context.dryRun,
    sourceRef: context.sourceRef,
    processedRows: 0,
    validRows: 0,
    skippedRows: 0,
    upserted: {
      settlements: 0,
      ledgerLines: 0,
      feeLines: 0,
      refundRecords: 0,
      adsRows: 0,
    },
    unlinkedRows: 0,
    errors: [],
  };
  Object.defineProperty(summary, 'affectedOrderItemIds', {
    value: new Set(),
    enumerable: false,
    writable: true,
  });
  Object.defineProperty(summary, 'refundOrderIdentities', {
    value: new Map(),
    enumerable: false,
  });
  return summary;
}

function summaryFromParsed(context, parsed = {}) {
  const summary = createSummary(context);
  const errors = parsed.errors || [];
  const rejectedRows = new Set(errors.map((error) => error.row)).size;
  summary.processedRows = (parsed.rows || []).length + rejectedRows;
  summary.skippedRows = rejectedRows;
  summary.errors.push(...errors);
  return summary;
}

function linkedFields(item) {
  if (!item) return {};
  return {
    orderId: item.orderId || null,
    orderItemId: item._id || item.id || null,
    listingId: item.listingId || null,
  };
}

async function findLinkedItem(row, context) {
  if (!row.externalOrderId && !row.sku && !row.externalItemId) return null;
  return orderPublic.findItemByFinanceIdentity({
    shopId: context.shopId,
    salesChannelCode: context.salesChannelCode,
    marketplaceCode: context.marketplaceCode,
    externalOrderId: row.externalOrderId,
    sku: row.sku,
    externalItemId: row.externalItemId,
  });
}

function basePayload(context, row, item) {
  return {
    shopId: context.shopId,
    salesChannelCode: context.salesChannelCode,
    marketplaceCode: context.marketplaceCode,
    settlementId: row.settlementId || null,
    externalOrderId: row.externalOrderId || null,
    externalItemId: row.externalItemId || null,
    sku: row.sku || null,
    currency: row.currency || 'USD',
    postedAt: row.postedAt || null,
    sourceType: financeSourceTypes.IMPORT,
    sourceRef: context.sourceRef,
    importBatchId: context.importBatchId || null,
    rawReference: {
      importKey: row.importKey,
      ...(row.dedupKey ? { dedupKey: row.dedupKey } : {}),
      raw: row.raw,
    },
    ...linkedFields(item),
  };
}

function feeRows(row) {
  return [
    ['SELLING_FEES', row.sellingFeesAmount],
    ['FBA_FEES', row.fbaFeesAmount],
    ['OTHER_TRANSACTION_FEES', row.otherTransactionFeesAmount],
  ]
    .filter(([, amount]) => amount)
    .map(([feeType, amount]) => [feeType, -amount]);
}

function isRefundRow(row) {
  const type = String(row.transactionType || '').toUpperCase();
  return type.includes('REFUND') || row.totalAmount < 0 && type.includes('RETURN');
}

function distributeRefundsAcrossItems(refunds, items) {
  const remainingByItem = items.map((item) => ({
    orderItemId: String(item._id || item.id),
    amount: expectedCustomerChargeAmount(item),
  }));
  let itemIndex = 0;
  return refunds.map((refund) => {
    let remaining = refund.totalRefundAmount;
    const allocations = [];
    while (remaining > 0 && itemIndex < remainingByItem.length) {
      const item = remainingByItem[itemIndex];
      const amount = Math.min(remaining, item.amount);
      if (amount > 0) allocations.push({ orderItemId: item.orderItemId, amount });
      remaining -= amount;
      item.amount -= amount;
      if (item.amount === 0) itemIndex += 1;
    }
    return remaining === 0 ? allocations : null;
  });
}

async function autoConfirmExactOrderRefund(identity, summary, authContext) {
  const refunds = await repository.listUnallocatedOrderRefunds(identity);
  if (!refunds.length || refunds.some((refund) => refund.sku || refund.externalItemId)) return 0;
  const order = await orderPublic.findByExternalIdentity(identity);
  if (!order) return 0;
  const items = await orderPublic.listItemsByOrder(order._id || order.id);
  const expectedAmount = items.reduce((total, item) => total + expectedCustomerChargeAmount(item), 0);
  const refundAmount = refunds.reduce((total, refund) => total + refund.totalRefundAmount, 0);
  const currency = String(refunds[0].currency || 'USD').toUpperCase();
  const allocationsByRefund = distributeRefundsAcrossItems(refunds, items);
  if (!items.length || items.some((item) => expectedCustomerChargeAmount(item) <= 0
    || String(item.price?.currency || 'USD').toUpperCase() !== currency)
    || expectedAmount !== refundAmount
    || allocationsByRefund.some((allocations) => !allocations)) {
    const formatted = `${(refundAmount / 100).toFixed(2)} ${currency}`;
    await orderPublic.ensureOpenOrderCase({
      orderId: String(order._id || order.id),
      caseType: 'REFUND',
      severity: 'MEDIUM',
      title: `Refund recorded (${formatted})`,
      description: `A refund of ${formatted} was imported from transaction reports. Please review and reconcile with order items.`,
    }, authContext || { system: true, source: 'FINANCE_IMPORT' });
    return 0;
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      for (let index = 0; index < refunds.length; index += 1) {
        const saved = await repository.setRefundAllocationsIfUnallocated(
          String(refunds[index]._id),
          refunds[index].totalRefundAmount,
          allocationsByRefund[index],
          { session },
        );
        if (!saved) throw appError('Refund was already allocated', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
      }
      for (const item of items) {
        const orderItemId = String(item._id || item.id);
        await orderPublic.transitionItemStatus(orderItemId, 'REFUNDED', {
          source: 'FINANCE_ORDER_REFUND_IMPORT',
          actorId: authContext?.accountId || null,
          allowFinancialRefundConfirmation: true,
          session,
        });
        summary.affectedOrderItemIds.add(orderItemId);
      }
    });
  } finally {
    await session.endSession();
  }
  await orderPublic.ensureOpenOrderCase({
    orderId: String(order._id || order.id),
    caseType: 'REFUND',
    severity: 'MEDIUM',
    title: 'Confirmed full order refund',
    description: 'An order-level finance transaction exactly matches every item charge. Fulfillment history remains unchanged.',
  }, authContext || { system: true });
  return refunds.length;
}

function reportRefundAmounts(rows) {
  const amounts = new Map();
  for (const row of rows) {
    if (!splitRefundKey(row)) continue;
    if (!amounts.has(row.dedupKey)) amounts.set(row.dedupKey, new Set());
    amounts.get(row.dedupKey).add(refundGross(row));
  }
  return amounts;
}

async function processTransactionRow(row, context, summary, authContext, verifiedLedgerSource, reportedAmounts) {
  try {
    const grossRefundAmount = isRefundRow(row) ? refundGross(row) : 0;
    const hasNonRefundComponents = Boolean(row.sellingFeesAmount || row.fbaFeesAmount
      || row.otherTransactionFeesAmount || row.marketplaceWithheldTaxAmount || row.promotionalRebatesAmount);
    const knownNonRefundAmount = (row.sellingFeesAmount || 0) + (row.fbaFeesAmount || 0)
      + (row.otherTransactionFeesAmount || 0) + (row.marketplaceWithheldTaxAmount || 0)
      + (row.promotionalRebatesAmount || 0);
    if (isRefundRow(row) && !grossRefundAmount && hasNonRefundComponents
      && (row.totalAmount || 0) !== knownNonRefundAmount) {
      throw new Error('Refund amount is ambiguous: review the source transaction before importing');
    }
    const amount = isRefundRow(row)
      ? grossRefundAmount || (hasNonRefundComponents ? 0 : Math.abs(row.totalAmount || 0)) : 0;
    let externalRefundId = `${row.dedupKey || `${context.sourceRef}:${row.importKey}`}:REFUND`;
    let preserveReconciledRefund = false;
    if (amount > 0) {
      let existing = await repository.findRefundByExternalId({ ...context, externalRefundId });
      const splitKey = splitRefundKey(row);
      // Preserve the legacy key. A new amount alone could be a correction, not another refund.
      const baseAmount = existing?.rawReference?.reconciliation?.originalTotalRefundAmount
        ?? existing?.totalRefundAmount ?? (reportedAmounts && Math.max(...reportedAmounts));
      if (splitKey && (!existing || baseAmount !== amount)) {
        const splitId = `${splitKey}:REFUND`;
        const split = await repository.findRefundByExternalId({ ...context, externalRefundId: splitId });
        if (split || (baseAmount !== amount && reportedAmounts?.has(baseAmount))) {
          row = { ...row, dedupKey: splitKey };
          externalRefundId = splitId;
          existing = split;
        }
      }
      if (existing) {
        const oldStatus = String(existing.rawReference?.raw?.['transaction status'] || '').trim().toUpperCase();
        const newStatus = String(row.transactionStatus || '').trim().toUpperCase();
        const oldDate = existing.refundedAt ? new Date(existing.refundedAt).getTime() : null;
        const newDate = row.postedAt ? new Date(row.postedAt).getTime() : null;
        const reconciliation = existing.rawReference?.reconciliation;
        const settlementReconciled = reconciliation?.reason === 'SETTLEMENT_PROMOTION_REFUND';
        // Older overlapping reports must not downgrade a released payment or its fee lines.
        if (oldStatus === 'RELEASED' && newStatus === 'DEFERRED' && oldDate && newDate && newDate <= oldDate
          && amount === (reconciliation?.originalTotalRefundAmount ?? existing.totalRefundAmount)) {
          summary.validRows += 1;
          return;
        }
        preserveReconciledRefund = settlementReconciled && oldStatus === 'RELEASED' && newStatus === oldStatus
          && oldDate !== null && oldDate === newDate && reconciliation.originalTotalRefundAmount === amount
          && Number.isInteger(reconciliation.adjustmentAmount) && reconciliation.adjustmentAmount > 0
          && amount - reconciliation.adjustmentAmount === existing.totalRefundAmount;
        // Without a provider event ID, conflicting rows cannot be safely distinguished from corrections.
        const lifecycleUpdate = oldStatus === 'DEFERRED' && newStatus === 'RELEASED';
        if (!preserveReconciledRefund
          && (settlementReconciled || existing.totalRefundAmount !== amount || (oldDate !== newDate && !lifecycleUpdate))) {
          throw new Error('Ambiguous refund identity: review the source transactions before importing');
        }
      }
    }
    const incomingStatus = String(row.transactionStatus || '').trim().toUpperCase();
    if (incomingStatus === 'DEFERRED' && row.dedupKey
      && typeof repository.findTransactionLedgerLineByDedupKey === 'function') {
      const existingLedger = await repository.findTransactionLedgerLineByDedupKey({
        shopId: context.shopId,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
        dedupKey: row.dedupKey,
      });
      if (existingLedger) {
        const existingStatus = String(existingLedger.transactionStatus || '').trim().toUpperCase();
        const oldDate = existingLedger.postedAt ? new Date(existingLedger.postedAt).getTime() : null;
        const newDate = row.postedAt ? new Date(row.postedAt).getTime() : null;
        if (existingStatus === 'RELEASED' && (!oldDate || !newDate || newDate <= oldDate)) {
          summary.validRows += 1;
          return;
        }
        if (existingStatus !== 'RELEASED' && !row.expectedReleaseAt && existingLedger.expectedReleaseAt) {
          row = {
            ...row,
            expectedReleaseAt: existingLedger.expectedReleaseAt,
            deferralReason: row.deferralReason || existingLedger.deferralReason || null,
          };
        }
      }
    }
    const item = await findLinkedItem(row, context);
    const resolvedOrder = !item ? await resolveTransactionOrder(row, context) : null;
    const plannedFees = feeRows(row).map(([feeType, amount]) => ({
      feeType, amount,
      allocation: resolvedOrder ? allocateTransactionFee(amount, resolvedOrder.items, row.currency || 'USD') : null,
    }));
    const order = resolvedOrder && plannedFees.every(fee => fee.allocation) ? resolvedOrder : null;
    if ((row.externalOrderId || row.sku) && !item && !order) summary.unlinkedRows += 1;
    summary.validRows += 1;

    const payload = {
      ...basePayload(context, row, item),
      orderId: item?.orderId || order?.orderId || null,
      orderItemId: item?._id || item?.id || null,
      listingId: item?.listingId || null,
    };
    if (!context.dryRun) {
      await repository.upsertLedgerLine({
        ...payload,
        rawReference: referenceLedgerRaw(payload.rawReference, verifiedLedgerSource),
        transactionType: row.transactionType || null,
        transactionStatus: row.transactionStatus || null,
        expectedReleaseAt: row.expectedReleaseAt || null,
        deferralReason: row.deferralReason || null,
        ledgerCategory: 'TRANSACTION',
        amount: row.totalAmount || 0,
        quantityPurchased: row.quantityPurchased || null,
      });
      summary.upserted.ledgerLines += 1;
    }

    let feeChanged = false;
    for (const { feeType, amount, allocation: plannedAllocation } of plannedFees) {
      const allocation = order ? plannedAllocation : null;
      let changed = true;
      if (!context.dryRun) {
        const feeResult = await repository.upsertFeeLine({
          ...payload,
          rawReference: {
            importKey: `${row.importKey}:${feeType}`,
            ...(row.dedupKey ? { dedupKey: `${row.dedupKey}:${feeType}` } : {}),
            raw: row.raw,
          },
          allocationMethod: allocation?.allocationMethod || null,
          allocations: allocation?.allocations || [],
          feeType,
          feeCategory: 'MARKETPLACE',
          description: row.description || null,
          feeAmount: amount,
          taxAmount: 0,
          totalFeeAmount: amount,
        });
        changed = feeResult?.changed !== false;
        summary.upserted.feeLines += 1;
      }
      if (changed) {
        feeChanged = true;
        for (const entry of allocation?.allocations || []) summary.affectedOrderItemIds.add(entry.orderItemId);
      }
    }
    if ((item?._id || item?.id) && (feeChanged || !plannedFees.length || isRefundRow(row))) {
      summary.affectedOrderItemIds.add(String(item._id || item.id));
    }

    if (isRefundRow(row)) {
      if (!context.dryRun && amount > 0 && !preserveReconciledRefund) {
        const refund = await repository.upsertRefundRecord({
          ...payload,
          externalRefundId,
          refundType: 'REFUND',
          refundAmount: amount,
          shippingRefundAmount: Math.abs((row.shippingCreditsAmount || 0) + (row.otherAmount || 0)),
          taxRefundAmount: 0,
          adjustmentRefundAmount: 0,
          totalRefundAmount: amount,
          refundedAt: row.postedAt || new Date(),
        });
        summary.upserted.refundRecords += 1;
        if (!row.sku && !row.externalItemId && row.externalOrderId) {
          const identity = {
            shopId: context.shopId,
            salesChannelCode: context.salesChannelCode,
            marketplaceCode: context.marketplaceCode,
            externalOrderId: row.externalOrderId,
          };
          summary.refundOrderIdentities.set(JSON.stringify(identity), identity);
        }
      }
    }
  } catch (error) {
    summary.skippedRows += 1;
    summary.errors.push({ row: row.importKey, message: error.message });
  }
}

async function importTransactions(text, rawContext = {}, authContext, onProgress = async () => {}, { verifiedLedgerSource = false, retryRows } = {}) {
  const context = normalizeContext(rawContext, authContext);
  const parsed = parseTransactionCsv(text);
  const refundAmounts = reportRefundAmounts(parsed.rows);
  const resolved = await prepareTransactions(context, parsed.rows, retryRows);
  const reviewOrders = new Set(parsed.rows.filter(row => row.refundConflict).map(row => row.externalOrderId));
  const casesToOpen = new Set();
  if (retryRows) {
    parsed.rows = parsed.rows.filter(row => retryRows.has(row.importKey));
    if (parsed.errors.length || parsed.rows.length !== retryRows.size) {
      throw new Error('Failed transaction rows do not match the source report');
    }
  }
  const { rows } = parsed;
  const summary = summaryFromParsed(context, parsed);
  let completed = 0;
  let lastReportedAt = Date.now();
  await onProgress({ processedRows: 0, validRows: 0, skippedRows: 0, errorCount: summary.errors.length });
  for (const row of rows) {
    if (resolved.has(row.importKey)) {
      summary.validRows += 1;
    } else if (row.refundConflict) {
      // Preserve the source rows for review without posting a refund, fee or ledger line.
      (summary.refundReviewRows ??= []).push(row.importKey);
      casesToOpen.add(row.externalOrderId);
      summary.validRows += 1;
      summary.unlinkedRows += 1;
    } else {
      await processTransactionRow(row, context, summary, authContext, verifiedLedgerSource, refundAmounts.get(row.dedupKey));
    }
    completed += 1;
    if (completed === 1 || completed === rows.length || completed % 25 === 0 || Date.now() - lastReportedAt >= 10000) {
      await onProgress({ processedRows: completed, validRows: summary.validRows, skippedRows: summary.skippedRows, errorCount: summary.errors.length });
      lastReportedAt = Date.now();
    }
  }

  if (!context.dryRun) {
    const { shopId, salesChannelCode, marketplaceCode } = context;
    for (const externalOrderId of casesToOpen) {
      const order = await orderPublic.findByExternalIdentity({ shopId, salesChannelCode, marketplaceCode, externalOrderId });
      if (!order) continue;
      await orderPublic.ensureOpenOrderCase({
        orderId: String(order._id || order.id),
        caseType: 'REFUND',
        severity: 'MEDIUM',
        title: 'Matching refund rows need review',
        description: 'Multiple refunds have the same order and amount. Check the original transactions or settlement before allocating them.',
      }, authContext || { system: true, source: 'FINANCE_IMPORT' });
    }
    for (const identity of summary.refundOrderIdentities.values()) {
      if (reviewOrders.has(identity.externalOrderId)) continue;
      const reconciledRows = await autoConfirmExactOrderRefund(identity, summary, authContext);
      summary.unlinkedRows = Math.max(summary.unlinkedRows - reconciledRows, 0);
    }
  }

  return summary;
}

async function processSettlementRow(row, context, summary, verifiedLedgerSource) {
  try {
    summary.validRows += 1;
    if (row.isHeader) {
      if (!context.dryRun) {
        await repository.upsertSettlement({
          shopId: context.shopId,
          salesChannelCode: context.salesChannelCode,
          marketplaceCode: context.marketplaceCode,
          settlementId: row.settlementId || context.sourceRef,
          periodStartAt: row.periodStartAt || null,
          periodEndAt: row.periodEndAt || null,
          depositAt: row.depositAt || null,
          currency: row.currency || 'USD',
          totalAmount: row.totalAmount || 0,
          sourceType: financeSourceTypes.IMPORT,
          sourceRef: context.sourceRef,
          importBatchId: context.importBatchId || null,
          rawReference: { importKey: row.importKey, raw: row.raw },
        });
        summary.upserted.settlements += 1;
      }
      return;
    }

    const item = await findLinkedItem(row, context);
    if (item?._id || item?.id) summary.affectedOrderItemIds.add(String(item._id || item.id));
    if ((row.externalOrderId || row.sku) && !item) summary.unlinkedRows += 1;
    if (!context.dryRun) {
      const payload = basePayload(context, row, item);
      await repository.upsertLedgerLine({
        ...payload,
        rawReference: referenceLedgerRaw(payload.rawReference, verifiedLedgerSource),
        transactionType: row.transactionType || null,
        transactionStatus: row.transactionStatus || null,
        amountType: row.amountType || null,
        amountDescription: row.amountDescription || null,
        ledgerCategory: 'SETTLEMENT_ACTIVITY',
        amount: row.amount || 0,
        quantityPurchased: row.quantityPurchased || null,
      });
      summary.upserted.ledgerLines += 1;
    }
  } catch (error) {
    summary.skippedRows += 1;
    summary.errors.push({ row: row.importKey, message: error.message });
  }
}

async function importSettlements(text, rawContext = {}, authContext, onProgress = async () => {}, {
  verifiedLedgerSource = false, contentHash,
} = {}) {
  const context = normalizeContext(rawContext, authContext);
  const parsed = parseSettlementTxt(text);
  const { rows } = parsed;
  const summary = summaryFromParsed(context, parsed);

  let completed = 0;
  let lastReportedAt = Date.now();
  await onProgress({ processedRows: 0, validRows: 0, skippedRows: 0, errorCount: summary.errors.length });
  for (const row of rows) {
    await processSettlementRow(row, context, summary, verifiedLedgerSource);
    completed += 1;
    if (completed === 1 || completed === rows.length || completed % 25 === 0 || Date.now() - lastReportedAt >= 10000) {
      await onProgress({ processedRows: completed, validRows: summary.validRows, skippedRows: summary.skippedRows, errorCount: summary.errors.length });
      lastReportedAt = Date.now();
    }
  }

  if (!context.dryRun && !summary.errors.length && (verifiedLedgerSource
    || (contentHash && crypto.createHash('sha256').update(text).digest('hex') === contentHash))) {
    await reconcileSettlement(context, rows);
  }
  return summary;
}

async function processAdsRow(row, context, summary, hasStoredReport) {
  try {
    if (!row.reportDate || !row.campaignName) {
      summary.skippedRows += 1;
      return;
    }
    summary.validRows += 1;
    if (!context.dryRun) {
      const saved = await repository.upsertAdsSpend({
        shopId: context.shopId,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
        ...row,
        sourceType: financeSourceTypes.IMPORT,
        sourceRef: context.sourceRef,
        importBatchId: context.importBatchId || null,
        rawReference: { importKey: row.importKey, ...(!hasStoredReport && { raw: row.raw }) },
      });
      summary.upserted.adsRows += 1;
      return saved;
    }
  } catch (error) {
    summary.skippedRows += 1;
    summary.errors.push({ row: row.importKey, message: error.message });
  }
}

async function importAds(text, rawContext = {}, authContext, _onProgress, { hasStoredReport = false } = {}) {
  const context = normalizeContext(rawContext, authContext);
  const allowedImportKeys = context.allowedAdsImportKeys && new Set(context.allowedAdsImportKeys);
  const parsed = parseAdsCsv(text);
  const rows = parsed.rows.filter((row) => !allowedImportKeys || allowedImportKeys.has(row.importKey));
  const summary = summaryFromParsed(context, { ...parsed, rows });

  const mapping = require('../../mapping/public');
  const mappedRows = context.dryRun ? rows : await mapping.normalizeAmazonAdsSellerRows(rows, context);
  const savedById = new Map();
  for (const [index, row] of mappedRows.entries()) {
    const saved = await processAdsRow(row, context, summary, hasStoredReport && Boolean(context.importBatchId));
    if (saved?._id) savedById.set(String(saved._id), { saved, original: rows[index] });
  }

  if (savedById.size) {
    // A rule may be enabled while the batch is writing. Re-read it once all
    // campaign days exist, and update only attribution from this batch.
    const savedRows = [...savedById.values()];
    const freshRows = await mapping.normalizeAmazonAdsSellerRows(savedRows.map(({ original }) => original), context);
    for (const [index, { saved }] of savedRows.entries()) {
      const seller = freshRows[index].sellerEmployeeCode;
      if (seller !== saved.sellerEmployeeCode) await repository.refreshImportedAdsSeller(saved, seller);
    }
  }

  if (context.reconcileMissingToZero && !context.dryRun && !allowedImportKeys && summary.errors.length === 0) {
    const datesByTime = new Map();
    for (const row of rows) {
      if (row.reportDate) datesByTime.set(row.reportDate.getTime(), row.reportDate);
    }
    if (datesByTime.size === 0 && context.reportDate) {
      datesByTime.set(context.reportDate.getTime(), context.reportDate);
    }
    for (const [time, reportDate] of datesByTime.entries()) {
      const dateRows = rows.filter((row) => row.reportDate && row.reportDate.getTime() === time);
      await repository.reconcileMissingAdsSpendToZero({
        shopId: context.shopId,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
        reportDate,
        presentCampaignIds: [...new Set(dateRows.map((row) => row.campaignId).filter(Boolean))],
        presentCampaignNames: [...new Set(dateRows.filter((row) => !row.campaignId).map((row) => row.campaignName).filter(Boolean))],
        sourceRef: context.sourceRef,
        importBatchId: context.importBatchId || null,
      });
    }
  }

  return summary;
}

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function normalizeUploadedFile(file) {
  const filePath = typeof file === 'string' ? file : file?.path;
  if (!filePath) {
    throw appError('Import file is required', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
  }

  return {
    path: filePath,
    originalFilename: file?.originalname || path.basename(filePath),
    mimeType: file?.mimetype || null,
  };
}

function importStatus(summary) {
  if (summary.errors.length >= summary.processedRows && summary.errors.length > 0) return 'FAILED';
  if (summary.errors.length || summary.skippedRows) return 'PARTIAL_FAILED';
  return 'COMPLETED';
}

function contentHashForFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.once('error', reject);
    hash.once('error', reject);
    hash.once('finish', () => resolve(hash.digest('hex')));
    stream.pipe(hash);
  });
}

function importSummary(summary, batchId) {
  const { affectedOrderItemIds, ...publicSummary } = summary;
  return {
    ...publicSummary,
    importBatchId: batchId,
    status: importStatus(summary),
  };
}

function duplicateImportResult(batch) {
  return {
    dryRun: batch.dryRun,
    sourceRef: batch.sourceRef,
    processedRows: batch.processedRows || 0,
    validRows: batch.validRows || 0,
    skippedRows: batch.skippedRows || 0,
    upserted: batch.upserted || {},
    unlinkedRows: batch.unlinkedRows || 0,
    refundReviewRows: batch.refundReviewRows || [],
    errors: batch.errors || [],
    importBatchId: toId(batch),
    status: batch.status,
    duplicate: true,
  };
}

async function scheduleSnapshotRecalculations(batchId, context, summary) {
  const orderItemIds = context.dryRun ? [] : [...(summary.affectedOrderItemIds || [])];
  if (config.finance?.durableRecalculationEnabled && orderItemIds.length) {
    return mongoose.connection.transaction(async (session) => {
      const batch = await repository.initializeImportBatchRecalculation(batchId, orderItemIds.length, { session });
      if (!batch) return;
      for (const orderItemId of orderItemIds) {
        await enqueueSnapshotRecalculation({ orderItemId, reason: 'FINANCE_IMPORT', importBatchId: batchId }, { session });
      }
    });
  }
  await repository.initializeImportBatchRecalculation(batchId, orderItemIds.length);
  if (!orderItemIds.length) return;
  const results = await Promise.all(orderItemIds.map((orderItemId) => enqueueSnapshotRecalculation({
    orderItemId,
    reason: 'FINANCE_IMPORT',
    importBatchId: batchId,
  })));
  await Promise.all(results.map((queued, index) => queued.queued || queued.persisted
    ? null
    : repository.markImportBatchRecalculationFailed(
      batchId,
      orderItemIds[index],
      new Error('Finance snapshot queue unavailable'),
    )));
}

async function recordImportAudit({
  sourceType, context, result, authContext, httpContext, sourceImportBatchId,
}) {
  const actorAccountId = authContext?.accountId || null;
  await auditPublic.record({
    actorType: actorAccountId ? 'ACCOUNT' : 'SYSTEM',
    actorAccountId,
    actorSnapshot: {},
    action: sourceImportBatchId ? 'FINANCE_IMPORT_REPROCESSED' : importActions[sourceType],
    entityType: 'FINANCE_IMPORT_BATCH',
    entityId: String(result.importBatchId),
    scopeType: 'SHOP',
    scopeId: String(context.shopId),
    outcome: result.status === 'COMPLETED' ? 'SUCCEEDED' : 'FAILED',
    source: 'IMPORT',
    requestId: httpContext?.requestId || null,
    ipAddress: httpContext?.ipAddress || null,
    userAgent: httpContext?.userAgent || null,
    changes: null,
    metadata: {
      sourceType,
      ...(sourceImportBatchId ? { sourceImportBatchId: String(sourceImportBatchId) } : {}),
      preview: context.dryRun,
      processedRows: result.processedRows,
      acceptedRows: Math.max(result.processedRows - result.skippedRows, 0),
      rejectedRows: result.skippedRows,
      unlinkedRows: result.unlinkedRows,
    },
    deduplicationKey: `finance-import:${result.importBatchId}:${result.status.toLowerCase()}`,
  }, {});
}

async function tryRecordImportAudit(args) {
  try {
    await recordImportAudit(args);
  } catch {
    logger.warn('finance_import_audit_failed', {
      importBatchId: String(args.result.importBatchId),
      requestId: args.httpContext?.requestId || null,
      sourceType: args.sourceType,
      status: args.result.status,
    });
  }
}

function importerFor(sourceType) {
  if (sourceType === importSourceTypes.TRANSACTIONS) return importTransactions;
  if (sourceType === importSourceTypes.SETTLEMENTS) return importSettlements;
  if (sourceType === importSourceTypes.ADS) return importAds;
  throw appError('Unsupported finance import source', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
}

async function hasDurableAdsReport(sourceAssetId) {
  let asset;
  try {
    asset = await mediaPublic.getAsset(sourceAssetId);
  } catch (_error) {
    return false;
  }
  return isDurableReportAsset(asset);
}

async function runImportBatch({
  retryRows,
  sourceType,
  sourceAssetId,
  originalFilename,
  filePath,
  rawContext,
  authContext,
  httpContext,
  sourceImportBatchId,
  onBatchCreateError,
  existingBatch,
  idempotencyKey,
  contentHash,
  localSourceRead,
}) {
  const context = normalizeContext(rawContext, authContext);
  if (retryRows && await contentHashForFile(filePath) !== contentHash) {
    throw appError('Finance import source checksum mismatch', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
  }
  let batch = existingBatch;
  if (!batch) {
    try {
      batch = await repository.createImportBatch({
        sourceType,
        sourceAssetId,
        originalFilename,
        contentHash,
        sourceRef: context.sourceRef,
        dryRun: context.dryRun,
        idempotencyKey: idempotencyKey || null,
        shopId: context.shopId,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
        importedBy: authContext?.accountId || null,
        status: 'PROCESSING',
      });
    } catch (error) {
      if (onBatchCreateError) await onBatchCreateError();
      throw error;
    }
  }
  const importBatchId = toId(batch);

  let result;
  try {
    const hasStoredReport = sourceType === importSourceTypes.ADS && !context.dryRun
      && await hasDurableAdsReport(sourceAssetId);
    const canReferenceLedger = process.env.FINANCE_LEDGER_SOURCE_REFERENCE_WRITE === 'true'
      && !context.dryRun && Object.hasOwn(ledgerSources, sourceType)
      && (!existingBatch || (existingBatch.contentHash === contentHash
        && String(existingBatch.sourceAssetId) === String(sourceAssetId)));
    const verifiedReport = canReferenceLedger
      ? await readVerifiedLedgerSource({ sourceAssetId, contentHash }, localSourceRead) : null;
    if (canReferenceLedger && localSourceRead && verifiedReport === null && /^[a-f0-9]{64}$/i.test(contentHash || '')
        && await contentHashForFile(filePath) !== contentHash.toLowerCase()) {
      throw appError('Finance import source checksum mismatch', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
    }
    const summary = await importerFor(sourceType)(
      verifiedReport ?? await fs.promises.readFile(filePath, 'utf8'),
      { ...context, importBatchId },
      authContext,
      (progress) => repository.updateImportProgress(importBatchId, progress),
      { hasStoredReport, verifiedLedgerSource: verifiedReport !== null, retryRows, contentHash },
    );
    if (sourceType === importSourceTypes.TRANSACTIONS) {
      await scheduleSnapshotRecalculations(importBatchId, context, summary);
    }
    result = importSummary(summary, importBatchId);
    await repository.completeImportBatch(importBatchId, result);
  } catch (error) {
    result = {
      ...importSummary(createSummary(context), importBatchId),
      importBatchId,
      status: 'FAILED',
      errors: [{ row: null, message: error.message }],
    };
    try {
      await repository.completeImportBatch(importBatchId, result);
    } catch {
      // The original import error is the useful failure for the caller.
    }
    await tryRecordImportAudit({
      sourceType, context, result, authContext, httpContext, sourceImportBatchId,
    });
    throw error;
  }
  await tryRecordImportAudit({
    sourceType, context, result, authContext, httpContext, sourceImportBatchId,
  });
  return result;
}

async function importFromFile(sourceType, file, rawContext = {}, authContext, httpContext, options = {}) {
  const upload = normalizeUploadedFile(file);
  const context = normalizeContext(rawContext, authContext);
  const contentHash = await contentHashForFile(upload.path);
  const duplicate = await repository.findImportBatchByContentHash({
    shopId: context.shopId,
    sourceType,
    contentHash,
  });
  if (duplicate) return duplicateImportResult(duplicate);
  const idempotencyKey = typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
  if (options.async && (!idempotencyKey || idempotencyKey.length > 200)) {
    throw appError('Idempotency-Key is required for async finance imports', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
  }
  if (options.async) {
    const existing = await repository.findImportBatchByIdempotency({
      shopId: context.shopId,
      sourceType,
      idempotencyKey,
    });
    if (existing) return queuedImportResult(existing, context);
    const active = await repository.findActiveImportBatch({ shopId: context.shopId, sourceType });
    if (active) {
      throw appError(
        'Another finance import is already running for this shop and source',
        httpStatus.CONFLICT,
        errorCodes.CONFLICT_ERROR,
        { importBatchId: toId(active) },
      );
    }
  }
  const uploadMetadata = { source: 'FINANCE_IMPORT', sourceType };
  const sourceAsset = await mediaPublic.storeAsset({
    stream: fs.createReadStream(upload.path),
    filename: upload.originalFilename,
    mimeType: upload.mimeType,
    metadata: uploadMetadata,
  });

  if (options.async) {
    let batch;
    try {
      batch = await repository.createImportBatch({
        sourceType,
        sourceAssetId: toId(sourceAsset),
        originalFilename: upload.originalFilename,
        contentHash,
        sourceRef: context.sourceRef,
        dryRun: context.dryRun,
        idempotencyKey,
        activeKey: `${context.shopId}:${sourceType}`,
        shopId: context.shopId,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
        importedBy: authContext?.accountId || null,
        status: 'QUEUED',
      });
    } catch (error) {
      await mediaPublic.discardUnattachedAsset(toId(sourceAsset), uploadMetadata, 'FINANCE_IMPORT_BATCH_CREATION_FAILED').catch(() => {});
      if (error?.code === 11000) {
        const existing = await repository.findImportBatchByIdempotency({
          shopId: context.shopId, sourceType, idempotencyKey,
        });
        if (existing) return queuedImportResult(existing, context);
        const active = await repository.findActiveImportBatch({ shopId: context.shopId, sourceType });
        if (active) {
          throw appError(
            'Another finance import is already running for this shop and source',
            httpStatus.CONFLICT,
            errorCodes.CONFLICT_ERROR,
            { importBatchId: toId(active) },
          );
        }
      }
      throw error;
    }
    try {
      await enqueueFinanceImport({ batchId: toId(batch) });
    } catch (error) {
      await repository.failImportBatch(toId(batch), {
        ...createSummary(context),
        errors: [{ row: null, message: error.message }],
      });
      throw error;
    }
    return queuedImportResult(batch, context);
  }

  return runImportBatch({
    sourceType,
    sourceAssetId: toId(sourceAsset),
    originalFilename: upload.originalFilename,
    contentHash,
    filePath: upload.path,
    rawContext: context,
    authContext,
    httpContext,
    onBatchCreateError: async () => {
      try {
        await mediaPublic.discardUnattachedAsset(
          toId(sourceAsset),
          uploadMetadata,
          'FINANCE_IMPORT_BATCH_CREATION_FAILED',
        );
      } catch {
      }
    },
  });
}

function queuedImportResult(batch, context) {
  return {
    ...importSummary(createSummary(context), toId(batch)),
    importBatchId: toId(batch),
    status: batch.status || 'QUEUED',
  };
}

async function relinkFinanceRowsForOrderItem(payload) {
  return repository.linkUnlinkedFinanceRowsForOrderItem(payload);
}

async function reconcileSkippedOrderItemFinance(payload, { requireSnapshotRequest = false } = {}) {
  const request = { orderItemId: payload.orderItemId, reason: 'ORDER_IMPORTED' };
  if (config.finance?.durableRecalculationEnabled) {
    return mongoose.connection.transaction(async (session) => {
      const result = await repository.linkUnlinkedFinanceRowsForOrderItem(payload, { session });
      if (result.linkedCount > 0) await enqueueSnapshotRecalculation(request, { session });
      return result;
    });
  }

  const result = await relinkFinanceRowsForOrderItem(payload);
  const scheduled = await enqueueSnapshotRecalculation(request);
  if (requireSnapshotRequest && !scheduled?.queued && !scheduled?.persisted) {
    throw new Error('Could not schedule finance snapshot recalculation');
  }
  return result;
}

async function allocateRefund(refundId, allocations, authContext, httpContext) {
  assertGlobalAccess(financePermissions.WRITE, authContext);
  assertValidObjectId(refundId, 'refundId');
  async function applyAllocation(session) {
    const options = session ? { session } : undefined;
    const refund = await repository.findRefundById(refundId, options);
    if (!refund) throw appError('Refund not found', httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
    const merged = [...(refund.allocations || []), ...allocations].reduce((all, entry) => {
      const current = all.find((value) => String(value.orderItemId) === String(entry.orderItemId));
      if (current) current.amount += entry.amount;
      else all.push({ orderItemId: entry.orderItemId, amount: entry.amount });
      return all;
    }, []);
    const total = merged.reduce((sum, entry) => sum + entry.amount, 0);
    if (total > refund.totalRefundAmount) throw appError('Allocation exceeds refund amount', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
    const items = await Promise.all(allocations.map((entry) => orderPublic.findItemById(entry.orderItemId)));
    if (items.some((item) => !item || String(item.shopId) !== String(refund.shopId) || item.salesChannelCode !== refund.salesChannelCode || item.marketplaceCode !== refund.marketplaceCode || (refund.externalOrderId && item.externalOrderId !== refund.externalOrderId))) {
      throw appError('Allocation item does not match refund order', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
    }
    const saved = await repository.setRefundAllocations(refundId, merged, options);
    for (const entry of allocations) {
      await enqueueSnapshotRecalculation({ orderItemId: entry.orderItemId, reason: 'REFUND_ALLOCATION' }, options);
    }
    await auditPublic.record({ actorType: authContext.accountId ? 'ACCOUNT' : 'SYSTEM', actorAccountId: authContext.accountId || null, actorSnapshot: {}, action: 'FINANCE_REFUND_ALLOCATED', entityType: 'REFUND_RECORD', entityId: String(refundId), scopeType: 'SHOP', scopeId: String(refund.shopId), outcome: 'SUCCEEDED', source: httpContext ? 'HTTP' : 'SYSTEM', requestId: httpContext?.requestId || null, ipAddress: httpContext?.ipAddress || null, userAgent: httpContext?.userAgent || null, changes: null, metadata: { allocationCount: allocations.length, allocatedAmount: total }, deduplicationKey: `finance-refund-allocation:${refundId}:${JSON.stringify(allocations)}` }, options || {});
    return { saved, total };
  }
  const { saved, total } = config.finance?.durableRecalculationEnabled
    ? await mongoose.connection.transaction(applyAllocation)
    : await applyAllocation();
  return { id: String(saved._id), totalRefundAmount: saved.totalRefundAmount, allocatedAmount: total, remainingAmount: saved.totalRefundAmount - total, allocations: saved.allocations || [] };
}
async function listUnallocatedRefunds(query, authContext) {
  assertGlobalAccess(financePermissions.READ, authContext);
  const refunds = await repository.listUnallocatedRefunds(query);
  return Promise.all(refunds.map(async (refund) => {
    const order = refund.externalOrderId ? await orderPublic.findByExternalIdentity({ shopId: refund.shopId, salesChannelCode: refund.salesChannelCode, marketplaceCode: refund.marketplaceCode, externalOrderId: refund.externalOrderId }) : null;
    const items = order ? await orderPublic.listItemsByOrder(order._id || order.id) : [];
    const allocatedAmount = (refund.allocations || []).reduce((sum, allocation) => sum + allocation.amount, 0);
    return { id: String(refund._id), externalOrderId: refund.externalOrderId, currency: refund.currency, refundedAt: refund.refundedAt, totalRefundAmount: refund.totalRefundAmount, allocatedAmount, remainingAmount: refund.totalRefundAmount - allocatedAmount, items: items.map((item) => ({ id: String(item._id || item.id), sku: item.sku || null, quantity: item.quantity || 0 })) };
  }));
}

function expectedCustomerChargeAmount(item = {}) {
  const price = item.price || {};
  const charged = [
    price.itemPriceAmount,
    price.shippingPriceAmount,
    price.itemTaxAmount,
    price.shippingTaxAmount,
    price.giftWrapPriceAmount,
    price.giftWrapTaxAmount,
  ].reduce((total, amount) => total + Math.trunc(Number(amount) || 0), 0);
  const discounts = [price.itemPromotionDiscountAmount, price.shipPromotionDiscountAmount]
    .reduce((total, amount) => total + Math.trunc(Number(amount) || 0), 0);
  return charged - discounts;
}

async function listRefundReviews(query, authContext) {
  assertGlobalAccess(financePermissions.READ, authContext);
  const grouped = new Map();
  (await repository.listRefundReviewRecords(query)).forEach((refund) => {
    const allocations = refund.allocations?.length
      ? refund.allocations
      : refund.orderItemId ? [{ orderItemId: refund.orderItemId, amount: refund.totalRefundAmount }] : [];
    allocations.forEach((allocation) => {
      const orderItemId = String(allocation.orderItemId);
      const current = grouped.get(orderItemId) || { orderItemId, allocatedAmount: 0, refundRecordIds: [], conflictOnly: true };
      current.conflictOnly &&= Boolean(refund.rawReference?.refundConflictId);
      current.allocatedAmount += allocation.amount;
      current.refundRecordIds.push(String(refund._id));
      grouped.set(orderItemId, current);
    });
  });
  return Promise.all([...grouped.values()].map(async (entry) => {
    const item = await orderPublic.findItemById(entry.orderItemId);
    const originalCustomerChargeAmount = entry.conflictOnly
      ? (item?.price?.itemPriceAmount || 0) + (item?.price?.shippingPriceAmount || 0)
      : expectedCustomerChargeAmount(item);
    const reviewStatus = entry.allocatedAmount === originalCustomerChargeAmount
      ? 'EXACT_FULL'
      : entry.allocatedAmount > originalCustomerChargeAmount ? 'OVER' : 'PARTIAL';
    return {
      orderItemId: entry.orderItemId, allocatedAmount: entry.allocatedAmount, refundRecordIds: entry.refundRecordIds,
      orderId: item?.orderId ? String(item.orderId) : null,
      currency: item?.price?.currency || 'USD',
      expectedCustomerChargeAmount: originalCustomerChargeAmount,
      reviewStatus,
      canConfirmRefund: originalCustomerChargeAmount > 0 && reviewStatus === 'EXACT_FULL' && item?.status !== 'REFUNDED',
      itemStatus: item?.status || null,
    };
  }));
}

async function confirmRefund(orderItemId, authContext, httpContext) {
  assertGlobalAccess(financePermissions.WRITE, authContext);
  assertValidObjectId(orderItemId, 'orderItemId');
  const review = (await listRefundReviews({}, authContext)).find((entry) => entry.orderItemId === String(orderItemId));
  if (!review || !review.canConfirmRefund) {
    throw appError('Refund must exactly match the original customer charge before confirmation', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
  }
  const item = await orderPublic.transitionItemStatus(orderItemId, 'REFUNDED', {
    source: 'FINANCE_REFUND_CONFIRMATION',
    actorId: authContext.accountId || null,
    allowFinancialRefundConfirmation: true,
  });
  const orderCase = await orderPublic.ensureOpenOrderCase({
    orderId: review.orderId,
    orderItemId,
    caseType: 'REFUND',
    severity: 'MEDIUM',
    title: 'Confirmed customer refund',
    description: 'Finance confirmed a full customer refund. Fulfillment history remains unchanged.',
  }, authContext);
  await auditPublic.record({ actorType: authContext.accountId ? 'ACCOUNT' : 'SYSTEM', actorAccountId: authContext.accountId || null, actorSnapshot: {}, action: 'FINANCE_REFUND_CONFIRMED', entityType: 'ORDER_ITEM', entityId: String(orderItemId), scopeType: 'SHOP', scopeId: String(item.shopId || ''), outcome: 'SUCCEEDED', source: httpContext ? 'HTTP' : 'SYSTEM', requestId: httpContext?.requestId || null, ipAddress: httpContext?.ipAddress || null, userAgent: httpContext?.userAgent || null, metadata: { allocatedAmount: review.allocatedAmount, expectedCustomerChargeAmount: review.expectedCustomerChargeAmount, refundRecordIds: review.refundRecordIds }, deduplicationKey: `finance-refund-confirmed:${orderItemId}` }, {});
  return { orderItemId: String(orderItemId), status: item.status, orderCaseId: orderCase?.id || null };
}

async function reconcileUnlinkedLedgerRows({ dateFrom, dateTo, ledgerCategory, limit = 1000, dryRun = true } = {}) {
  const rows = await repository.listUnlinkedLedgerRows({ dateFrom, dateTo, ledgerCategory, limit });
  const result = { checked: rows.length, linked: 0, unresolved: 0, dryRun };

  for (const row of rows) {
    const item = row.externalItemId || row.sku ? await findLinkedItem(row, row) : null;
    if (item?.orderId && (item._id || item.id)) {
      if (!dryRun) {
        const linked = await repository.linkLedgerRowToOrderItem({
          ledgerLineId: toId(row),
          ...linkedFields(item),
        });
        if (!linked.linked) continue;
      }
      result.linked += 1;
      continue;
    }

    result.unresolved += 1;
  }
  return result;
}

async function importTransactionsFromFile(file, rawContext = {}, authContext, httpContext, options) {
  return importFromFile(importSourceTypes.TRANSACTIONS, file, rawContext, authContext, httpContext, options);
}

async function importSettlementsFromFile(file, rawContext = {}, authContext, httpContext, options) {
  return importFromFile(importSourceTypes.SETTLEMENTS, file, rawContext, authContext, httpContext, options);
}

async function importAdsFromFile(file, rawContext = {}, authContext, httpContext) {
  return importFromFile(importSourceTypes.ADS, file, rawContext, authContext, httpContext);
}

async function importMappedAdsFromFile(file, rawContext = {}, authContext, httpContext) {
  assertGlobalAccess(financePermissions.WRITE, authContext);
  const upload = normalizeUploadedFile(file);
  const context = {
    salesChannelCode: String(rawContext.salesChannelCode || '').trim().toUpperCase(),
    marketplaceCode: String(rawContext.marketplaceCode || '').trim().toUpperCase(),
    sourceRef: String(rawContext.sourceRef || '').trim(),
  };
  if (!context.salesChannelCode || !context.marketplaceCode || !context.sourceRef) {
    throw appError('Validation failed', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
  }

  const groups = new Map();
  let unassignedRows = 0;
  for (const row of parseAdsCsv(await fs.promises.readFile(upload.path, 'utf8')).rows) {
    const target = await adsShopMappingService.resolveShopForAdsRow(row, context, authContext);
    if (!target.shopId) {
      unassignedRows += 1;
      await adsUnassignedRowRepository.upsertPending({
        sourceRef: context.sourceRef,
        reportDate: row.reportDate,
        advertiserAccountId: adsShopMappingService.normalizeExternalId(row.advertiserAccountId),
        campaignId: adsShopMappingService.normalizeExternalId(row.campaignId) || null,
        campaignName: row.campaignName || null,
        portfolioId: adsShopMappingService.normalizeExternalId(row.portfolioId) || null,
        portfolioName: row.portfolioName || null,
        salesChannelCode: context.salesChannelCode,
        marketplaceCode: context.marketplaceCode,
      });
      continue;
    }
    const group = groups.get(target.shopId) || [];
    group.push(row);
    groups.set(target.shopId, group);
  }

  let importedShops = 0;
  let skippedShops = 0;
  for (const [shopId, rows] of groups) {
    const sourceRef = `${context.sourceRef}:${shopId}`;
    if (await repository.findCompletedImportBatchBySourceRef(importSourceTypes.ADS, sourceRef)) {
      skippedShops += 1;
    } else {
      await importFromFile(importSourceTypes.ADS, upload, {
        ...context, shopId, sourceRef, allowedAdsImportKeys: rows.map((row) => row.importKey), dryRun: false,
      }, authContext, httpContext);
      importedShops += 1;
    }
    await Promise.all(rows.map((row) => adsUnassignedRowRepository.markResolved({
      sourceRef: context.sourceRef,
      reportDate: row.reportDate,
      advertiserAccountId: adsShopMappingService.normalizeExternalId(row.advertiserAccountId),
      campaignId: adsShopMappingService.normalizeExternalId(row.campaignId) || null,
      portfolioId: adsShopMappingService.normalizeExternalId(row.portfolioId) || null,
    })));
  }
  return { importedShops, skippedShops, unassignedRows, complete: unassignedRows === 0 };
}

async function hasCompletedAdsImportSource(sourceRef, authContext = {}) {
  assertGlobalAccess(financePermissions.WRITE, authContext);
  return Boolean(await repository.findCompletedImportBatchBySourceRef(importSourceTypes.ADS, String(sourceRef || '').trim()));
}

async function hasCompletedSettlementImport(referenceId, authContext = {}, requestedShopId) {
  let shopId = trustedExtensionShopId(authContext);
  if (authContext.actionRbac && authContext.tokenType !== 'EXTENSION') {
    const allowed = financeAccess.accessibleShopIds(authContext, financePermissions.WRITE);
    shopId = requestedShopId || (allowed?.length === 1 ? allowed[0] : null);
    if (!shopId || (allowed && !allowed.includes(String(shopId)))
      || !authPublic.canAction(authContext, 'FINANCE_IMPORTS:CHECK_SETTLEMENT', { scopeType: 'shop', scopeId: shopId })) throw forbidden();
  }
  if (!shopId) throw forbidden();
  assertValidObjectId(shopId, 'shopId');
  return { completed: Boolean(await repository.findCompletedSettlementImport({ shopId, referenceId })) };
}

async function listAdsUnassignedRows(query = {}, authContext = {}) {
  assertGlobalAccess(financePermissions.READ, authContext);
  const shopMappingRows = await adsUnassignedRowRepository.list(query);
  const { page, limit, total } = shopMappingRows;
  // Seller rows follow all shop mappings in the same paginated list.
  const sellerOffset = Math.max(0, getPaginationOffset({ page, limit }) - total);
  const sellerAttributionRows = query.status === 'RESOLVED'
    ? { items: [], total: 0 }
    : await repository.listUnassignedSellerAdsRows(query, sellerOffset);
  const sellerItems = sellerAttributionRows.items.map((row) => ({
    ...row,
    _id: `ads-spend:${row._id}`,
    sourceType: 'SELLER_ATTRIBUTION',
    status: 'PENDING',
    canMap: false,
    reason: row.sellerEmployeeCode
      ? 'Seller is assigned manually; campaign or portfolio name has no recognized employee code.'
      : 'Campaign or portfolio name has no recognized employee code.',
  }));
  return {
    items: [...shopMappingRows.items, ...sellerItems].slice(0, limit),
    pagination: { page, limit, total: total + sellerAttributionRows.total },
  };
}

function scopedImportQuery(query, authContext) {
  if (!authContext?.actionRbac) {
    assertGlobalAccess(financePermissions.READ, authContext);
    return query;
  }
  const ids = financeAccess.accessibleShopIds(authContext);
  if (ids === null) return query;
  if (!ids.length || (query.shopId && !ids.includes(String(query.shopId)))) throw forbidden();
  return query.shopId ? query : { ...query, shopIds: ids };
}

async function listImportBatches(query = {}, authContext) {
  query = scopedImportQuery(query, authContext);
  const result = toPaginatedImportResponse(
    await repository.listImportBatches(query),
    toImportBatchDto,
  );
  return result;
}

async function getImportBatch(batchId, authContext) {
  const extensionShopId = trustedExtensionShopId(authContext);
  if (!extensionShopId && !authContext?.actionRbac) assertGlobalAccess(financePermissions.READ, authContext);
  assertValidObjectId(batchId, 'batchId');
  const batch = await repository.findImportBatchById(batchId);
  if (!batch) {
    throw appError('Finance import batch not found', httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
  }
  if (extensionShopId) assertImportAccess({ shopId: batch.shopId }, authContext);
  else if (authContext?.actionRbac) {
    if (!batch.shopId) throw forbidden();
    scopedImportQuery({ shopId: batch.shopId }, authContext);
  }
  const result = toImportBatchDto(batch);
  return result;
}

async function listImportedData(sourceType, query = {}, authContext) {
  query = scopedImportQuery(query, authContext);
  if ((query.batchSearch || query.search) && sourceType !== 'transactions') {
    throw appError('Search is available for transaction rows only', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
  }
  if (query.batchSearch && query.batchSearch.field !== 'orderId') {
    query = { ...query, searchReferences: await orderPublic.resolveBatchSearch(query.batchSearch) };
  } else if (query.search && !query.batchSearch) {
    query = { ...query, searchReferences: await orderPublic.resolveSearch(query.search) };
  }
  const rows = await repository.listImportedData(sourceType, query);
  return {
    ...toPaginatedImportResponse(rows, toImportedDataDto),
    ...(query.batchSearch && { batchMatched: rows.batchMatched }),
  };
}

async function retryImportBatch(batchId, authContext, httpContext, { failedRowsOnly = false } = {}) {
  if (!authContext?.actionRbac) assertGlobalAccess(financePermissions.WRITE, authContext);
  assertValidObjectId(batchId, 'batchId');
  const sourceBatch = await repository.findImportBatchById(batchId);
  if (!sourceBatch) {
    throw appError('Finance import batch not found', httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
  }
  if (authContext?.actionRbac) {
    const scope = { scopeType: 'shop', scopeId: sourceBatch.shopId };
    if (!scope.scopeId || !Object.hasOwn(importSourceTypes, sourceBatch.sourceType)
      || !authPublic.canAction(authContext, 'FINANCE_IMPORTS:REPROCESS', scope)
      || !authPublic.canAction(authContext, `FINANCE_IMPORTS:IMPORT_${sourceBatch.sourceType}`, scope)) throw forbidden();
    assertImportAccess(sourceBatch, authContext);
  }
  let retryRows;
  if (failedRowsOnly) {
    retryRows = new Set((sourceBatch.errors || []).map(error => error.row));
    if (sourceBatch.sourceType !== importSourceTypes.TRANSACTIONS || sourceBatch.status !== 'PARTIAL_FAILED'
      || !sourceBatch.contentHash || !retryRows.size || retryRows.size !== sourceBatch.errorCount
      || retryRows.size !== sourceBatch.skippedRows || [...retryRows].some(key => !/^transaction:\d+$/.test(key))) {
      throw appError('Cannot isolate failed transaction rows', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
    }
  }
  return mediaPublic.withAssetLocalReadFile(sourceBatch.sourceAssetId, async (localSourceRead) => runImportBatch({
    retryRows,
    sourceType: sourceBatch.sourceType,
    sourceAssetId: toId(sourceBatch.sourceAssetId),
    originalFilename: sourceBatch.originalFilename,
    filePath: localSourceRead.localPath,
    localSourceRead,
    rawContext: {
      shopId: sourceBatch.shopId,
      salesChannelCode: sourceBatch.salesChannelCode,
      marketplaceCode: sourceBatch.marketplaceCode,
      sourceRef: sourceBatch.sourceRef,
      dryRun: sourceBatch.dryRun,
    },
    authContext,
    httpContext,
    sourceImportBatchId: batchId,
    contentHash: sourceBatch.contentHash || await contentHashForFile(localSourceRead.localPath),
  }));
}

async function processQueuedImportBatch(batchId) {
  const sourceBatch = await repository.findImportBatchById(batchId);
  if (!sourceBatch) throw new Error(`Finance import batch ${batchId} not found`);
  const batch = await repository.claimQueuedImportBatch(batchId);
  if (!batch) return sourceBatch;
  try {
    return await mediaPublic.withAssetLocalReadFile(sourceBatch.sourceAssetId, async (localSourceRead) => runImportBatch({
      sourceType: sourceBatch.sourceType,
      sourceAssetId: toId(sourceBatch.sourceAssetId),
      originalFilename: sourceBatch.originalFilename,
      filePath: localSourceRead.localPath,
      localSourceRead,
      rawContext: {
        shopId: sourceBatch.shopId,
        salesChannelCode: sourceBatch.salesChannelCode,
        marketplaceCode: sourceBatch.marketplaceCode,
        sourceRef: sourceBatch.sourceRef,
        dryRun: sourceBatch.dryRun,
      },
      authContext: { system: true, worker: true },
      httpContext: null,
      existingBatch: batch,
      sourceImportBatchId: batchId,
      contentHash: sourceBatch.contentHash || await contentHashForFile(localSourceRead.localPath),
    }));
  } catch (error) {
    await repository.failImportBatch(batchId, {
      ...createSummary({
        dryRun: sourceBatch.dryRun,
        sourceRef: sourceBatch.sourceRef,
      }),
      errors: [{ row: null, message: error.message }],
    }).catch(() => {});
    throw error;
  }
}

module.exports = {
  importAds,
  importAdsFromFile,
  importMappedAdsFromFile,
  hasCompletedAdsImportSource,
  hasCompletedSettlementImport,
  listAdsUnassignedRows,
  importSettlements,
  importSettlementsFromFile,
  importTransactions,
  importTransactionsFromFile,
  getImportBatch,
  listImportBatches,
  listImportedData,
  retryImportBatch,
  processQueuedImportBatch,
  reconcileUnlinkedLedgerRows,
  relinkFinanceRowsForOrderItem,
  reconcileSkippedOrderItemFinance,
  allocateRefund,
  listUnallocatedRefunds,
  listRefundReviews,
  confirmRefund,
};
