const mongoose = require('mongoose');
const config = require('../../../config');
const AppError = require('../../../shared/errors/appError');
const codes = require('../../../shared/constants/errorCodes');
const { financePermissions } = require('../constants/finance.constants');
const { accessibleShopIds } = require('./financeAccess.service');
const { listForecastSources } = require('./financeForecastSource.service');
const { sourceGroups, sameEvidence, postingKey } = require('./refundConflictGroups');
const { refundGross } = require('./financeImport.parser');
const { enqueueSnapshotRecalculation } = require('./financeSnapshotQueue.service');
const { toRefundConflictDto } = require('../dtos/financeRefundConflict.dto');
const repository = require('../repositories/financeRefundConflict.repository');
const imports = require('../repositories/financeImport.repository');
const orders = require('../../order/public');

function conflict() {
  return new AppError('Refund evidence or allocation changed. Refresh and review again.', 409, true, codes.CONFLICT_ERROR);
}

function access(shopId, auth, permission) {
  const ids = accessibleShopIds(auth, permission);
  if (ids && !ids.includes(String(shopId))) throw new AppError('Forbidden', 403, true, codes.AUTHORIZATION_ERROR);
}

async function history(query, auth) {
  const shopIds = accessibleShopIds(auth);
  if (query.shopId) access(query.shopId, auth);
  const filter = { ...(shopIds && { shopId: { $in: shopIds } }), ...query };
  return (await repository.history(filter)).map(row => toRefundConflictDto(row));
}

async function current(input, auth) {
  const { shopId, marketplaceCode, conflictId, batchId } = input;
  if (!auth?.accountId || auth.tokenType === 'EXTENSION') throw new AppError('Forbidden', 403, true, codes.AUTHORIZATION_ERROR);
  access(shopId, auth, financePermissions.WRITE);
  const [source] = await listForecastSources({ shopId, marketplaceCode, now: new Date() });
  if (source?.status !== 'CURRENT' || String(source.batchId) !== batchId) throw conflict();
  const group = sourceGroups(source).find(entry => entry._id === conflictId);
  if (!group) throw conflict();
  const saved = (await repository.list(group, [group.externalOrderId])).find(entry => entry._id === conflictId);
  if (saved && (saved.decision !== 'PENDING' || !sameEvidence(group, saved))) throw conflict();
  return { ...group, revision: saved?.revision || 0, history: saved?.history || [] };
}

async function linked(group, session) {
  const { shopId, marketplaceCode, externalOrderId, row } = group;
  const order = await orders.findByExternalIdentity({ shopId, marketplaceCode, externalOrderId, salesChannelCode: 'AMAZON' });
  if (!order) return { items: [], eligible: [] };
  const orderId = String(order._id || order.id);
  const items = await orders.listItemsByOrder(orderId, { session });
  const eligible = items.filter(item => {
    const price = item.price || {};
    // Amazon's transaction export excludes marketplace-collected tax.
    return item.externalItemId && !['CANCELLED', 'CANCELED', 'REFUNDED'].includes(item.status)
      && !['CANCELLED', 'CANCELED'].includes(item.externalStatus)
      && !price.itemPromotionDiscountAmount && !price.shipPromotionDiscountAmount
      && price.currency === row.currency && !price.giftWrapPriceAmount
      && price.itemPriceAmount === -row.productSalesAmount
      && (price.shippingPriceAmount || 0) === -row.shippingCreditsAmount - row.otherAmount;
  });
  return { orderId, items, eligible };
}

async function preview(input, auth) {
  const group = await current(input, auth);
  return toRefundConflictDto(group, (await linked(group)).eligible);
}

async function post(group, orderId, item, index, session, settlementId) {
  const { row, shopId, marketplaceCode, externalOrderId, sourceRef } = group;
  const dedupKey = postingKey(group, index);
  const importKey = group.rowKeys[index];
  const rawReference = {
    dedupKey, importKey, refundConflictId: group._id, postedDateOnly: true, sourceRowHash: row.sourceRowHash,
  };
  const transactionStatus = settlementId ? 'Released' : row.transactionStatus;
  const payload = {
    shopId, marketplaceCode, externalOrderId, sourceRef, salesChannelCode: 'AMAZON',
    orderId, orderItemId: item._id || item.id, externalItemId: item.externalItemId, listingId: item.listingId,
    currency: row.currency, sourceType: 'IMPORT', importBatchId: group.batchId, postedAt: row.postedAt, rawReference,
  };
  await imports.upsertLedgerLine({
    ...payload, transactionType: 'Refund', transactionStatus, settlementId: settlementId || row.settlementId,
    ledgerCategory: 'TRANSACTION', amount: row.totalAmount, expectedReleaseAt: row.expectedReleaseAt,
    deferralReason: row.deferralReason,
  }, { session });
  const amount = refundGross(row);
  await imports.upsertRefundRecord({
    ...payload, externalRefundId: dedupKey + ':REFUND', refundType: 'REFUND', refundAmount: amount,
    totalRefundAmount: amount, refundedAt: row.postedAt, allocations: [],
    shippingRefundAmount: -row.shippingCreditsAmount - row.otherAmount, taxRefundAmount: 0, adjustmentRefundAmount: 0,
    rawReference: { ...rawReference, raw: { 'transaction status': transactionStatus } },
  }, { session });
  if (row.sellingFeesAmount) {
    await imports.upsertFeeLine({
      ...payload, feeType: 'SELLING_FEES', feeCategory: 'MARKETPLACE', allocationMethod: null, allocations: [],
      feeAmount: -row.sellingFeesAmount, taxAmount: 0, totalFeeAmount: -row.sellingFeesAmount,
      rawReference: { ...rawReference, dedupKey: dedupKey + ':SELLING_FEES', importKey: importKey + ':SELLING_FEES' },
    }, { session });
  }
}

async function checkLegacy(group, session) {
  const { row } = group;
  const { refunds, ledger, fee } = await repository.existingLines(group, session);
  const [refund] = refunds;
  const [line] = ledger;
  if (refunds.length > 1 || ledger.length > 1
    || (refund && (refund.externalRefundId !== row.dedupKey + ':REFUND' || refund.orderItemId
      || refund.allocations?.length || refund.totalRefundAmount !== refundGross(row)
      || refund.currency !== row.currency || +refund.refundedAt !== +row.postedAt || refund.rawReference?.reconciliation))
    || (line && (line.rawReference?.dedupKey !== row.dedupKey || line.orderItemId || line.amount !== row.totalAmount
      || line.currency !== row.currency || +line.postedAt !== +row.postedAt
      || (line.transactionStatus?.toUpperCase() === 'RELEASED' && row.transactionStatus === 'Deferred')))
    || (fee && (fee.orderItemId || fee.totalFeeAmount !== -row.sellingFeesAmount || fee.currency !== row.currency))) throw conflict();
}

async function commit(group, input, auth, settlementId) {
  const { decision, revision, note, itemIds = [] } = input;
  const { _id, shopId, marketplaceCode, externalOrderId, batchId, sourceRef, fingerprint, row, rowKeys } = group;
  const evidence = { _id, shopId, marketplaceCode, externalOrderId, batchId, sourceRef, fingerprint, row, rowKeys };
  if (revision !== (group.revision || 0)) throw conflict();
  const event = {
    decision, at: new Date(), actorId: auth.accountId || null, source: settlementId ? 'SETTLEMENT' : 'MANUAL',
    note, itemIds, batchId: group.batchId, settlementId,
  };
  const durable = config.finance?.durableRecalculationEnabled;
  let affected = [];
  let saved;
  try {
    saved = await mongoose.connection.transaction(async session => {
      await repository.remember(evidence, session);
      const result = await repository.decide(evidence, revision, event, session);
      if (!result) throw conflict();
      if (decision === 'PENDING') return result;
      const { orderId, items, eligible } = await linked(group, session);
      const selected = itemIds.map(id => eligible.find(item => String(item._id || item.id) === id));
      if (itemIds.length !== (decision === 'DUPLICATE' ? 1 : group.rowKeys.length)
        || new Set(itemIds).size !== itemIds.length || selected.some(item => !item)) throw conflict();
      await checkLegacy(group, session);
      for (const [index, item] of selected.entries()) {
        await post(group, orderId, item, index, session, settlementId);
        await orders.transitionItemStatus(itemIds[index], 'REFUNDED', {
          source: 'FINANCE_REFUND_CONFLICT', actorId: event.actorId, allowFinancialRefundConfirmation: true,
          financeSchedulesSnapshots: true, session,
        });
      }
      const amount = (refundGross(group.row) / 100).toFixed(2) + ' ' + group.row.currency;
      await orders.resolveImportedRefundCase(orderId, amount, 'Refund conflict: ' + decision, auth, session);
      affected = items.map(item => String(item._id || item.id));
      if (durable) {
        for (const orderItemId of affected) {
          await enqueueSnapshotRecalculation({ orderItemId, reason: 'REFUND_ALLOCATION' }, { session });
        }
      }
      return result;
    });
  } catch (error) {
    if (error.code === 11000) throw conflict();
    throw error;
  }
  if (!durable) {
    for (const orderItemId of affected) {
      const scheduled = await enqueueSnapshotRecalculation({ orderItemId, reason: 'REFUND_ALLOCATION' });
      if (!scheduled.queued) {
        await require('./financeSnapshot.service').recalculateOrderItem(orderItemId, { system: true });
      }
    }
  }
  return toRefundConflictDto(saved);
}

async function resolve(input, auth) {
  return commit(await current(input, auth), input, auth);
}

module.exports = { preview, resolve, history, linked, commit };
