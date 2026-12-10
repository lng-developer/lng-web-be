const repository = require('./repositories/sqlAttendanceSync.repository');
const deviceControl = require('./services/attendanceDeviceControl.service');
const { importDevicePunches } = require('./services/deviceAttendanceImport.service');
const { syncPage } = require('./services/sqlAttendanceImport.service');
const { QUEUE_NAME } = require('./workers/sqlAttendance.worker');
const {
  runSqlAttendanceOnce,
  startSqlAttendanceScheduler,
  stopSqlAttendanceScheduler,
} = require('./services/sqlAttendanceScheduler.service');

let queue;

function getQueue() {
  if (!queue) queue = require('../../../config/queue').createQueue(QUEUE_NAME);
  return queue;
}

async function enqueueSync({ limit } = {}) {
  const job = await getQueue().add('sync-page', { limit }, {
    removeOnComplete: 100,
    removeOnFail: 100,
  });
  return { jobId: String(job.id), status: 'QUEUED' };
}

async function getStatus() {
  const state = await repository.getState();
  return {
    status: state.status,
    lastSourceTimestamp: state.lastSourceTimestamp || null,
    lastSourceEventId: state.lastSourceEventId || null,
    lastSourceBatchId: state.lastSourceBatchId || null,
    lastResult: state.lastResult || null,
    errorMessage: state.errorMessage || null,
    lastStartedAt: state.lastStartedAt || null,
    lastFinishedAt: state.lastFinishedAt || null,
  };
}

async function getExistingStatus() {
  const state = await repository.findExistingState();
  return state ? {
    status: state.status,
    lastSourceTimestamp: state.lastSourceTimestamp || null,
    lastSourceEventId: state.lastSourceEventId || null,
    lastSourceBatchId: state.lastSourceBatchId || null,
  } : null;
}

async function migrateLegacyState(state, options) {
  return repository.migrateLegacyState(state, options);
}

module.exports = {
  deviceControl,
  enqueueSync,
  getExistingStatus,
  getStatus,
  importDevicePunches,
  migrateLegacyState,
  routeContracts: ['/api/hr/integrations/sql-attendance/sync', '/api/hr/integrations/sql-attendance/status'],
  runSqlAttendanceOnce,
  startSqlAttendanceScheduler,
  stopSqlAttendanceScheduler,
  syncPage,
};
