const Ledger = require('../models/marketplaceSettlementLedgerLine.model');
const FinanceImportBatch = require('../models/financeImportBatch.model');

function scope({ shopId, marketplaceCode, currency }) {
  return { shopId, salesChannelCode: 'AMAZON', marketplaceCode, currency };
}

const transactionFields = 'externalOrderId transactionType amount postedAt sourceRef importBatchId rawReference.dedupKey rawReference.refundConflictId';

async function listTransactions(source) {
  const filter = { ...scope(source), ledgerCategory: 'TRANSACTION' };
  const deferred = await Ledger.find({ ...filter, transactionStatus: /^deferred$/i })
    .select(`${transactionFields} expectedReleaseAt deferralReason rawReference.postedDateOnly rawReference.raw.date/time`)
    .lean();
  const orders = new Set([...source.rows, ...deferred].map(row => row.externalOrderId).filter(Boolean));
  const released = orders.size ? await Ledger.find({
    ...filter, transactionStatus: /^released$/i, externalOrderId: { $in: [...orders] },
  }).select(transactionFields).lean() : [];
  return { deferred, released };
}

async function listReviewEvidence(source, reviews) {
  const orders = [...new Set(reviews.map(row => row.externalOrderId).filter(Boolean))];
  const batchIds = [...new Set(reviews.map(row => row.batchId).filter(Boolean))];
  const [settlements, batches] = await Promise.all([
    orders.length ? Ledger.find({
      ...scope(source), ledgerCategory: 'SETTLEMENT_ACTIVITY', externalOrderId: { $in: orders },
    }).select('externalOrderId settlementId -_id').lean() : [],
    batchIds.length ? FinanceImportBatch.find({
      _id: { $in: batchIds }, shopId: source.shopId, marketplaceCode: source.marketplaceCode,
      salesChannelCode: 'AMAZON', sourceType: 'TRANSACTIONS', dryRun: false,
    }).select('finishedAt').lean() : [],
  ]);
  return { settlements, batches };
}

module.exports = { listTransactions, listReviewEvidence };
