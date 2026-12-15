const { runCli } = require('./autoCaseCli');
const Case = require('../models/orderCase.model');

async function rollbackPlan({ shopId, runId, cursor, limit = 100 }) {
  const rows = await Case.find({ shopId, runId, source: 'SYSTEM', ...(cursor && { _id: { $gt: cursor } }) })
    .select('_id status resolvedSource comments._id createdAt updatedAt')
    .sort({ _id: 1 }).limit(limit + 1).lean();
  const candidates = [];
  const review = [];
  for (const row of rows.slice(0, limit)) {
    const untouched = row.status === 'OPEN' && !row.resolvedSource && !row.comments?.length
      && row.createdAt && +row.createdAt === +row.updatedAt;
    (untouched ? candidates : review).push(String(row._id));
  }
  return { shopId, runId, candidates, review, nextCursor: rows.length > limit ? String(rows[limit - 1]._id) : null };
}
if (require.main === module) runCli(rollbackPlan, { readOnly: true });
module.exports = { rollbackPlan };
