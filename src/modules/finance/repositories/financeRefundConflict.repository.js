const Conflict = require('../models/financeRefundConflict.model');
const Refund = require('../models/refundRecord.model');
const Ledger = require('../models/marketplaceSettlementLedgerLine.model');
const Fee = require('../models/marketplaceFeeLine.model');

function list({ shopId, marketplaceCode }, orders, session) {
  if (!orders.length) return [];
  return Conflict.find({ shopId, marketplaceCode, externalOrderId: { $in: orders } }).session(session || null).lean();
}

function history(filter) {
  return Conflict.find(filter).sort({ updatedAt: -1 }).limit(100).lean();
}

function remember(group, session) {
  return Conflict.updateOne({ _id: group._id }, { $setOnInsert: group }, { upsert: true, timestamps: false, session });
}

function decide(group, revision, event, session) {
  const { _id, ...fields } = group;
  return Conflict.findOneAndUpdate({ _id, revision, decision: 'PENDING', fingerprint: group.fingerprint, rowKeys: { $size: group.rowKeys.length } }, {
    $set: { ...fields, decision: event.decision, settlementId: event.settlementId || null },
    $inc: { revision: 1 },
    $push: { history: event },
  }, { session, returnDocument: 'after', runValidators: true }).lean();
}

async function existingLines(group, session) {
  const { shopId, marketplaceCode, externalOrderId } = group;
  const scope = { shopId, marketplaceCode, externalOrderId, salesChannelCode: 'AMAZON' };
  const refunds = await Refund.find(scope).limit(2).session(session).lean();
  const ledger = await Ledger.find({ ...scope, ledgerCategory: 'TRANSACTION', transactionType: /^refund$/i })
    .limit(2).session(session).lean();
  const fee = await Fee.findOne({ ...scope, 'rawReference.dedupKey': group.row.dedupKey + ':SELLING_FEES' })
    .session(session).lean();
  return { refunds, ledger, fee };
}

function markReleased(group, session) {
  return Ledger.updateMany({
    shopId: group.shopId, marketplaceCode: group.marketplaceCode, salesChannelCode: 'AMAZON',
    ledgerCategory: 'TRANSACTION', 'rawReference.refundConflictId': group._id,
  }, { $set: { transactionStatus: 'Released' } }, { session });
}

module.exports = { list, history, remember, decide, existingLines, markReleased };
