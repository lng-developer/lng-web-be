const crypto = require('crypto');
const repository = require('../repositories/attendanceDeviceControl.repository');
const { toDeviceControlDto } = require('../dtos/attendanceDeviceControl.dto');
const AppError = require('../../../../shared/errors/appError');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');

const LEASE_MS = 15 * 60 * 1000;
const vietnamNow = (now) => new Date(now.getTime() + 7 * 3600000);
const dayKey = (date) => date.toISOString().slice(0, 10);
const previousDay = (day) => dayKey(new Date(Date.parse(`${day}T00:00:00.000Z`) - 86400000));
const conflict = (message) => new AppError(message, httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);

async function getStatus() { return toDeviceControlDto(await repository.get()); }
async function setSchedule({ enabled, time }) {
  const current = await repository.get();
  const scheduleStartedOn = enabled && !current.enabled && !current.lastScheduledDay
    ? dayKey(vietnamNow(new Date())) : null;
  return toDeviceControlDto(await repository.updateSchedule(enabled, time, scheduleStartedOn));
}
async function requestRun({ fromDate, toDate }) {
  await repository.get();
  const job = { id: crypto.randomUUID(), type: 'MANUAL', fromDate, toDate, status: 'PENDING' };
  const result = await repository.createJob(job);
  if (!result) throw conflict('An attendance device run is already queued or running');
  return toDeviceControlDto(result);
}

async function cancelRun(id) {
  const state = await repository.cancel(id);
  if (!state) throw conflict('Only a queued attendance device run can be cancelled');
  return toDeviceControlDto(state);
}

async function poll(now = new Date()) {
  let state = await repository.get();
  await repository.heartbeat(now);
  if (!state.job && state.enabled) {
    const local = vietnamNow(now);
    const today = dayKey(local);
    const hourMinute = local.toISOString().slice(11, 16);
    const due = hourMinute >= state.time ? today : previousDay(today);
    if (due >= (state.scheduleStartedOn || due) && (!state.lastScheduledDay || state.lastScheduledDay < due)) {
      const job = { id: crypto.randomUUID(), type: 'SCHEDULED', fromDate: state.lastScheduledDay || due,
        toDate: due, scheduledDay: due, status: 'PENDING' };
      await repository.createJob(job, { enabled: true, time: state.time, lastScheduledDay: state.lastScheduledDay || null });
    }
  }
  const token = crypto.randomUUID();
  state = await repository.claim(token, now, new Date(now.getTime() + LEASE_MS));
  if (!state?.job) return { job: null };
  return { job: { id: state.job.id, fromDate: state.job.fromDate, toDate: state.job.toDate, leaseToken: token } };
}

async function renew({ id, leaseToken }, now = new Date()) {
  const state = await repository.renew(id, leaseToken, now, new Date(now.getTime() + LEASE_MS));
  if (!state) throw conflict('Attendance device job lease expired');
  return { renewed: true };
}

async function finish({ id, leaseToken, success, count, inserted, updated, unchanged, failed, errorCode, failures }, now = new Date()) {
  const state = await repository.get();
  if (!state.job || state.job.id !== id || state.job.leaseToken !== leaseToken) throw conflict('Attendance device job lease expired');
  const lastResult = { id, type: state.job.type, fromDate: state.job.fromDate, toDate: state.job.toDate,
    status: success ? 'SUCCESS' : 'FAILED', count, inserted: inserted || 0, updated: updated || 0, unchanged: unchanged || 0, failed: failed || 0, errorCode: success ? null : (errorCode || 'UPLOAD_FAILED'), failures: success ? [] : (failures || []), finishedAt: now };
  const finished = await repository.finish(id, leaseToken, now, success, lastResult, state.job.scheduledDay);
  if (!finished) throw conflict('Attendance device job lease expired');
  return { accepted: true };
}
module.exports = { getStatus, setSchedule, requestRun, cancelRun, poll, renew, finish };
