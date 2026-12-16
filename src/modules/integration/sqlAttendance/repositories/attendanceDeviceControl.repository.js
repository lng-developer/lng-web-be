const Model = require('../models/attendanceDeviceControl.model');

async function get() {
  try {
    return await Model.findOneAndUpdate({ _id: 'default' }, { $setOnInsert: { _id: 'default' } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Model.findOne({ _id: 'default' }).lean();
  }
}

async function updateSchedule(enabled, time, scheduleStartedOn) {
  const update = {
    $set: { enabled, time, ...(scheduleStartedOn ? { scheduleStartedOn } : {}) },
    ...(!enabled ? { $pull: { retryJobs: { type: 'SCHEDULED' } } } : {}),
  };
  const state = await Model.findOneAndUpdate({ _id: 'default' }, update, { returnDocument: 'after', runValidators: true }).lean();
  if (enabled) return state;
  return await Model.findOneAndUpdate({ _id: 'default', enabled: false, 'job.type': 'SCHEDULED', 'job.status': 'PENDING' },
    { $set: { job: null } }, { returnDocument: 'after' }).lean() || state;
}

function createJob(job, extraFilter = {}) {
  return Model.findOneAndUpdate({ _id: 'default', job: null, ...extraFilter }, { $set: { job } }, { returnDocument: 'after', runValidators: true }).lean();
}

function createManualJob(job, active) {
  const options = { returnDocument: 'after', runValidators: true };
  if (!active) {
    return Model.findOneAndUpdate({ _id: 'default', job: null }, {
      $set: { job },
      $pull: { retryJobs: { type: 'MANUAL', fromDate: job.fromDate, toDate: job.toDate } },
    }, options).lean();
  }
  if (active.status !== 'PENDING' || !active.retryAt) return null;

  const sameRange = active.fromDate === job.fromDate && active.toDate === job.toDate;
  return Model.findOneAndUpdate(
    { _id: 'default', 'job.id': active.id, 'job.status': 'PENDING', 'job.retryAt': active.retryAt },
    sameRange
      ? { $set: { 'job.retryAt': null } }
      : { $set: { job }, $push: { retryJobs: active } },
    options,
  ).lean();
}

async function cancel(id) {
  const state = await Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.status': 'PENDING' },
    { $set: { job: null } }, { returnDocument: 'after' }).lean();
  if (state) return state;
  return Model.findOneAndUpdate({ _id: 'default', 'retryJobs.id': id },
    { $pull: { retryJobs: { id } } }, { returnDocument: 'after' }).lean();
}

function heartbeat(now) {
  return Model.updateOne({ _id: 'default' }, { $set: { lastSeenAt: now } });
}

function claim(token, now, expiresAt) {
  return Model.findOneAndUpdate({ _id: 'default', $or: [
    { 'job.status': 'PENDING', $or: [{ 'job.retryAt': null }, { 'job.retryAt': { $lte: now } }] },
    { 'job.status': 'RUNNING', 'job.leaseExpiresAt': { $lte: now } },
  ] }, { $set: { 'job.status': 'RUNNING', 'job.leaseToken': token, 'job.leaseExpiresAt': expiresAt } }, { returnDocument: 'after' }).lean();
}

async function claimRetry(token, now, expiresAt) {
  const state = await Model.findOne({ _id: 'default', job: null, 'retryJobs.retryAt': { $lte: now } },
    { 'retryJobs.$': 1 }).lean();
  const retry = state?.retryJobs[0];
  if (!retry) return null;

  return Model.findOneAndUpdate({ _id: 'default', job: null, 'retryJobs.id': retry.id }, {
    $set: { job: { ...retry, status: 'RUNNING', retryAt: null, leaseToken: token, leaseExpiresAt: expiresAt } },
    $pull: { retryJobs: { id: retry.id } },
  }, { returnDocument: 'after' }).lean();
}

function renew(id, token, now, expiresAt) {
  return Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.leaseToken': token, 'job.status': 'RUNNING', 'job.leaseExpiresAt': { $gt: now } },
    { $set: { 'job.leaseExpiresAt': expiresAt, lastSeenAt: now } }, { returnDocument: 'after' }).lean();
}

function finish(id, token, now, success, result, job) {
  const update = { $set: { job: null, lastResult: result } };
  if (success && job.scheduledDay) update.$set.lastScheduledDay = job.scheduledDay;
  if (!success) {
    update.$push = { retryJobs: { ...job, status: 'PENDING', leaseToken: null, leaseExpiresAt: null,
      retryAt: new Date(now.getTime() + 15 * 60000) } };
  }
  return Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.leaseToken': token, 'job.status': 'RUNNING', 'job.leaseExpiresAt': { $gt: now } },
    update, { returnDocument: 'after' }).lean();
}

module.exports = { get, updateSchedule, createJob, createManualJob, cancel, heartbeat, claim, claimRetry, renew, finish };
