function toDeviceControlDto(state) {
  const lastSeenAt = state.lastSeenAt || null;
  const job = state.job ? { id: state.job.id, type: state.job.type, fromDate: state.job.fromDate,
    toDate: state.job.toDate, status: state.job.status, retryAt: state.job.retryAt || null } : null;
  const result = state.lastResult;
  const lastResult = result ? { type: result.type, fromDate: result.fromDate, toDate: result.toDate,
    status: result.status, count: result.count, inserted: result.inserted || 0, updated: result.updated || 0,
    unchanged: result.unchanged || 0, failed: result.failed || 0, errorCode: result.errorCode || null,
    failures: (result.failures || []).map(({ employeeCode, reason }) => ({ employeeCode, reason })), finishedAt: result.finishedAt } : null;
  return { enabled: state.enabled, time: state.time, lastSeenAt,
    online: Boolean(lastSeenAt && Date.now() - new Date(lastSeenAt).getTime() < 3 * 60000), job, lastResult };
}

module.exports = { toDeviceControlDto };
