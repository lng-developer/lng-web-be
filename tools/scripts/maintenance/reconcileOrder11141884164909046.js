const config = require('../../../src/config');
const mongoose = require('mongoose');
const OrderItem = require('../../../src/modules/order/models/orderItem.model');
const Ledger = require('../../../src/modules/finance/models/marketplaceSettlementLedgerLine.model');
const Fee = require('../../../src/modules/finance/models/marketplaceFeeLine.model');
const Refund = require('../../../src/modules/finance/models/refundRecord.model');
const finance = require('../../../src/modules/finance/public');
const audit = require('../../../src/modules/audit/public');

const externalOrderId = '111-4188416-4909046';
const itemIds = ['6ae32ee41c98a945c9ca74e6', '6ae32ee41c98a945c9ca74e8'];
const deferredFeeIds = ['6ae9ceab0aa9c245b55c6f45', '6ae9ceac0aa9c245b55c6f53'];
const deferredRefundId = '6ae9ceab0aa9c245b55c6f46';
const releasedRefundId = '6af52b715c72a3b496bf5fd2';

async function reconcile({ apply = false } = {}) {
  await mongoose.connect(config.database.uri, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
  try {
    if (mongoose.connection.name !== 'lng_web_be') throw new Error('Unexpected database');
    const items = await OrderItem.find({ _id: { $in: itemIds }, externalOrderId }).lean();
    if (items.length !== 2 || items.some(item => item.status !== 'CANCELLED')) throw new Error('Unexpected order items');
    const settlement = await Ledger.find({ externalOrderId, ledgerCategory: 'SETTLEMENT_ACTIVITY', transactionType: 'Refund' }).lean();
    const adjustmentIds = new Set(settlement.map(line => line.rawReference?.raw?.['adjustment-id']).filter(Boolean));
    if (adjustmentIds.size !== 1) throw new Error('Refund settlement identity changed');
    const amounts = new Map();
    for (const line of settlement) {
      const itemId = String(line.orderItemId || '');
      if (!itemIds.includes(itemId)) throw new Error('Unexpected settlement item');
      if (line.amountType === 'ItemPrice' && ['Principal', 'Shipping'].includes(line.amountDescription)) {
        amounts.set(itemId, (amounts.get(itemId) || 0) - line.amount);
      } else if (line.amountType === 'Promotion' && line.amountDescription === 'Principal') {
        amounts.set(itemId, (amounts.get(itemId) || 0) - line.amount);
      }
    }
    if (itemIds.some(id => amounts.get(id) !== 1299)) throw new Error('Settlement refund components changed');
    const fees = await Fee.find({ _id: { $in: deferredFeeIds }, externalOrderId }).lean();
    const refunds = await Refund.find({ _id: { $in: [deferredRefundId, releasedRefundId] }, externalOrderId }).lean();
    const deferred = refunds.find(x => String(x._id) === deferredRefundId);
    const released = refunds.find(x => String(x._id) === releasedRefundId);
    const alreadyReconciled = fees.length === 2 && fees.every(x => !x.allocations?.length
      && x.rawReference?.reconciliation?.reason === 'DEFERRED_SUPERSEDED_BY_RELEASED')
      && deferred?.refundType === 'SUPERSEDED' && released?.totalRefundAmount === 2598
      && released.allocations?.length === 2 && itemIds.every(id => released.allocations.some(
        allocation => String(allocation.orderItemId) === id && allocation.amount === 1299,
      ));
    if (alreadyReconciled) {
      const result = apply ? await finance.recalculateOrder(String(items[0].orderId), { system: true, source: 'FINANCE_RECONCILIATION' }) : null;
      return { dryRun: !apply, alreadyReconciled: true, database: mongoose.connection.name, externalOrderId,
        ...(result ? { recalculated: result.recalculatedCount } : {}) };
    }
    if (fees.length !== 2 || refunds.length !== 2 || deferred?.totalRefundAmount !== 2494
      || deferred?.refundType !== 'REFUND' || deferred.allocations?.length || released?.totalRefundAmount !== 2698
      || released.allocations?.length || fees.some(x => x.allocations?.length !== 2)
      || fees.map(x => x.totalFeeAmount).sort((a, b) => a - b).join(',') !== '-104,150') {
      throw new Error('Financial records changed; stop for review');
    }
    const overview = { database: mongoose.connection.name, externalOrderId, itemCount: 2,
      deferredFeesToExclude: fees.map(x => x.totalFeeAmount), deferredRefundToSupersede: deferred.totalRefundAmount,
      releasedRefundGross: released.totalRefundAmount, settlementRefundNet: 2598,
      itemRefundAllocations: itemIds.map(id => ({ orderItemId: id, amount: amounts.get(id) })) };
    if (!apply) return { dryRun: true, ...overview };
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        for (const fee of fees) {
          const result = await Fee.updateOne({ _id: fee._id, externalOrderId, totalFeeAmount: fee.totalFeeAmount,
            allocations: fee.allocations }, { $set: { allocations: [], 'rawReference.reconciliation': {
              reason: 'DEFERRED_SUPERSEDED_BY_RELEASED', originalAllocations: fee.allocations,
            } } }, { session });
          if (result.modifiedCount !== 1) throw new Error('Fee changed during reconciliation');
        }
        const superseded = await Refund.updateOne({ _id: deferred._id, externalOrderId, totalRefundAmount: 2494,
          refundType: 'REFUND', 'allocations.0': { $exists: false } }, { $set: { refundType: 'SUPERSEDED',
          'rawReference.reconciliation': { reason: 'DEFERRED_SUPERSEDED_BY_RELEASED', supersededBy: String(released._id) } } }, { session });
        if (superseded.modifiedCount !== 1) throw new Error('Deferred refund changed during reconciliation');
        const updated = await Refund.updateOne({ _id: released._id, externalOrderId, totalRefundAmount: 2698,
          refundType: 'REFUND', 'allocations.0': { $exists: false } }, { $set: {
          orderId: items[0].orderId, refundAmount: 1898, shippingRefundAmount: 700, totalRefundAmount: 2598,
          allocations: itemIds.map(id => ({ orderItemId: new mongoose.Types.ObjectId(id), amount: 1299 })),
          'rawReference.reconciliation': { reason: 'SETTLEMENT_PROMOTION_REFUND', originalRefundAmount: released.refundAmount,
            originalShippingRefundAmount: released.shippingRefundAmount, originalTotalRefundAmount: 2698, adjustmentAmount: 100 },
        } }, { session });
        if (updated.modifiedCount !== 1) throw new Error('Released refund changed during reconciliation');
        await audit.record({ actorType: 'SYSTEM', actorAccountId: null, actorSnapshot: {},
          action: 'FINANCE_DUPLICATE_TRANSACTION_RECONCILED', entityType: 'ORDER', entityId: String(items[0].orderId),
          scopeType: 'SHOP', scopeId: String(items[0].shopId), outcome: 'SUCCEEDED', source: 'SYSTEM',
          metadata: { externalOrderId, reason: 'DEFERRED_SUPERSEDED_BY_RELEASED', settlementRefundNet: 2598 },
          deduplicationKey: 'finance-reconcile-111-4188416-4909046-v1' }, { session });
      });
    } finally { await session.endSession(); }
    const result = await finance.recalculateOrder(String(items[0].orderId), { system: true, source: 'FINANCE_RECONCILIATION' });
    return { dryRun: false, ...overview, recalculated: result.recalculatedCount };
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) reconcile({ apply: process.argv.includes('--apply') })
  .then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
  .catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });

module.exports = { reconcile };
