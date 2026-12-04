const Backfill = require('../models/sellerMappingBackfill.model');

async function createPreview({ ruleId, ruleRevision, actorAccountId, expiresAt }) {
  const result = await Backfill.create({ ruleId, ruleRevision, actorAccountId, expiresAt, status: 'PREVIEW' });
  return result.toObject();
}

function findById(id, session) {
  return Backfill.findById(id).session(session || null).lean();
}

function activatePreview(id, ruleRevision, now, session) {
  return Backfill.findOneAndUpdate({ _id: id, status: 'PREVIEW', expiresAt: { $gt: now } }, {
    $set: { status: 'PENDING', availableAt: now, ruleRevision },
    $unset: { expiresAt: 1 },
  }, { returnDocument: 'after', session }).lean();
}

function findLatest(ruleId) {
  return Backfill.findOne({ ruleId, status: { $ne: 'PREVIEW' } })
    .sort({ createdAt: -1, _id: -1 }).lean();
}

function cancelForRule(ruleId, session) {
  return Backfill.updateMany({ ruleId, status: { $in: ['PENDING', 'RUNNING'] } }, {
    $set: { status: 'CANCELLED' },
    $unset: { leaseToken: 1 },
  }, { session });
}

function claim(now, leaseUntil, leaseToken) {
  return Backfill.findOneAndUpdate({
    status: { $in: ['PENDING', 'RUNNING'] },
    availableAt: { $lte: now },
  }, {
    $set: { status: 'RUNNING', availableAt: leaseUntil, leaseToken },
  }, { returnDocument: 'after', sort: { availableAt: 1, _id: 1 } }).lean();
}

function updateClaim(job, update) {
  return Backfill.updateOne({ _id: job._id, status: 'RUNNING', leaseToken: job.leaseToken }, update);
}

module.exports = { activatePreview, cancelForRule, claim, createPreview, findById, findLatest, updateClaim };
