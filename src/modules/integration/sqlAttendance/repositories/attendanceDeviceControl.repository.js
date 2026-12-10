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
  const state = await Model.findOneAndUpdate({ _id: 'default' }, { $set: { enabled, time, ...(scheduleStartedOn ? { scheduleStartedOn } : {}) } }, { returnDocument: 'after', runValidators: true }).lean();
  if (enabled) return state;
  return await Model.findOneAndUpdate({ _id: 'default', enabled: false, 'job.type': 'SCHEDULED', 'job.status': 'PENDING' },
    { $set: { job: null } }, { returnDocument: 'after' }).lean() || state;
}

function createJob(job, extraFilter = {}) {
  return Model.findOneAndUpdate({ _id: 'default', job: null, ...extraFilter }, { $set: { job } }, { returnDocument: 'after', runValidators: true }).lean();
}

function cancel(id) {
  return Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.status': 'PENDING' },
    { $set: { job: null } }, { returnDocument: 'after' }).lean();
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

function renew(id, token, now, expiresAt) {
  return Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.leaseToken': token, 'job.status': 'RUNNING', 'job.leaseExpiresAt': { $gt: now } },
    { $set: { 'job.leaseExpiresAt': expiresAt, lastSeenAt: now } }, { returnDocument: 'after' }).lean();
}

function finish(id, token, now, success, result, scheduledDay) {
  const update = success
    ? { job: null, lastResult: result, ...(scheduledDay ? { lastScheduledDay: scheduledDay } : {}) }
    : { 'job.status': 'PENDING', 'job.leaseToken': null, 'job.leaseExpiresAt': null, 'job.retryAt': new Date(now.getTime() + 15 * 60000), lastResult: result };
  return Model.findOneAndUpdate({ _id: 'default', 'job.id': id, 'job.leaseToken': token, 'job.status': 'RUNNING', 'job.leaseExpiresAt': { $gt: now } },
    { $set: update }, { returnDocument: 'after' }).lean();
}

module.exports = { get, updateSchedule, createJob, cancel, heartbeat, claim, renew, finish };
