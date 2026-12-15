const { runCli } = require('./autoCaseCli');
const Case = require('../models/orderCase.model');
const Order = require('../models/order.model');
const Evidence = require('../models/orderCaseEvidence.model');

async function inspectIndexes({ apply = false } = {}) {
  const existing = await Case.collection.indexes().catch(error => {
    if (error.code === 26) return [];
    throw error;
  });
  const duplicates = await Case.aggregate([
    { $match: { status: 'OPEN', source: 'SYSTEM', deduplicationKey: { $type: 'string' } } },
    { $group: { _id: '$deduplicationKey', ids: { $push: '$_id' }, total: { $sum: 1 } } },
    { $match: { total: { $gt: 1 } } }, { $project: { _id: 0, ids: 1, total: 1 } },
  ]);
  const candidates = Case.schema.indexes().filter(([key]) => key.deduplicationKey || key.reasonCode);
  const deadlineKey = { shipByDate: 1, _id: 1 };
  if (apply) {
    if (duplicates.length) throw new Error('Duplicate open SYSTEM cases');
    for (const [key, options] of candidates) await Case.collection.createIndex(key, options);
    await Order.collection.createIndex(deadlineKey, { name: 'case_order_deadlines' });
    await Evidence.createCollection();
  }
  const vendor = await require('../../vendorSubmission/public').ensureCaseDeadlineIndex({ apply });
  return { existing: existing.map(row => row.name), duplicates, candidates, deadlineKey, vendor, applied: apply };
}
if (require.main === module) runCli(inspectIndexes, { indexes: true });
module.exports = { inspectIndexes };
