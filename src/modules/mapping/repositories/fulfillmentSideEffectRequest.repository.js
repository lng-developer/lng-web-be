const Model = require('../models/fulfillmentSideEffectRequest.model');

function due(now = new Date()) {
  return { blocked: false, nextAttemptAt: { $lte: now },
    $expr: { $gt: ['$requestedVersion', '$completedVersion'] },
    $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] };
}

async function request({ orderId, orderItemId, markReady, triggerProduction, financeItemIds,
  manualApply, restartProduction, authContext = {} }, { session } = {}) {
  const itemKey = `items.${orderItemId}`;
  const patch = { nextAttemptAt: new Date(), blocked: false, attempts: 0, lastErrorCode: null,
    [`${itemKey}.orderItemId`]: String(orderItemId), [`${itemKey}.authContext`]: authContext,
    [`${itemKey}.markReady`]: Boolean(markReady), [`${itemKey}.triggerProduction`]: Boolean(triggerProduction) };
  const update = { $inc: { requestedVersion: 1 }, $set: patch, $setOnInsert: { orderId, completedVersion: 0 } };
  if (manualApply) {
    patch.manualApply = true;
    patch[`${itemKey}.manualApply`] = true;
    patch[`${itemKey}.restartProduction`] = Boolean(restartProduction);
  }
  if (financeItemIds?.length) {
    update.$addToSet = { [`${itemKey}.financeItemIds`]: { $each: financeItemIds } };
  }
  try {
    return await Model.findOneAndUpdate({ orderId }, update, { session, upsert: true, returnDocument: 'after', setDefaultsOnInsert: false }).lean();
  } catch (error) {
    if (session || error.code !== 11000) throw error;
    return Model.findOneAndUpdate({ orderId }, update, { returnDocument: 'after' }).lean();
  }
}

function hasManualRequest(orderId) {
  return Model.exists({ orderId, manualApply: true });
}

function isVendorSelectionSyncPending(orderId) {
  return Model.exists({ orderId, manualApply: true,
    $expr: { $gt: ['$requestedVersion', { $ifNull: ['$synchronizedVersion', 0] }] } });
}

function claim(orderId, leaseToken, leaseMs) {
  return Model.findOneAndUpdate({ orderId, ...due() }, { $set: {
    leaseToken, leaseExpiresAt: new Date(Date.now() + leaseMs),
  } }, { returnDocument: 'after' }).lean();
}

function owned(orderId, leaseToken) {
  return { orderId, leaseToken, leaseExpiresAt: { $gt: new Date() } };
}

async function renew(orderId, leaseToken, leaseMs) {
  const result = await Model.updateOne(owned(orderId, leaseToken), {
    $set: { leaseExpiresAt: new Date(Date.now() + leaseMs) },
  });
  return result.matchedCount === 1;
}

async function complete(orderId, leaseToken, version) {
  const result = await Model.updateOne({ ...owned(orderId, leaseToken), requestedVersion: version }, {
    $set: { completedVersion: version, items: {}, leaseToken: null, leaseExpiresAt: null, attempts: 0, lastErrorCode: null },
    $unset: { manualApply: 1, synchronizedVersion: 1 },
  });
  if (result.matchedCount) return true;
  await Model.updateOne(owned(orderId, leaseToken), { $set: { leaseToken: null, leaseExpiresAt: null } });
  return false;
}

async function markSynchronized(orderId, leaseToken, version) {
  const result = await Model.updateOne({ ...owned(orderId, leaseToken), requestedVersion: version },
    { $set: { synchronizedVersion: version } });
  return result.matchedCount === 1;
}

async function fail(orderId, leaseToken, version, code, nextAttemptAt) {
  await Model.updateOne({ ...owned(orderId, leaseToken), requestedVersion: version }, {
    $inc: { attempts: 1 }, $set: { lastErrorCode: code, nextAttemptAt },
  });
  await Model.updateOne({ ...owned(orderId, leaseToken), requestedVersion: version, attempts: { $gte: 3 } }, { $set: { blocked: true } });
  await Model.updateOne(owned(orderId, leaseToken), { $set: { leaseToken: null, leaseExpiresAt: null } });
}

function listDue(limit = 100, { manualOnly = false } = {}) {
  return Model.find({ ...due(), manualApply: manualOnly ? true : { $ne: true } })
    .sort({ nextAttemptAt: 1, _id: 1 }).limit(limit).select('orderId requestedVersion manualApply').lean();
}

module.exports = { request, hasManualRequest, isVendorSelectionSyncPending, claim, renew, complete, markSynchronized, fail, listDue };
