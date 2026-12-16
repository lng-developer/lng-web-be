function toDeviceControlDto(state) {
  const lastSeenAt = state.lastSeenAt || null;
  const currentJob = state.job || state.retryJobs?.[0];
  const job = currentJob ? { id: currentJob.id, type: currentJob.type, fromDate: currentJob.fromDate,
    toDate: currentJob.toDate, status: currentJob.status, retryAt: currentJob.retryAt || null } : null;
  const result = state.lastResult;
  const lastResult = result ? { type: result.type, fromDate: result.fromDate, toDate: result.toDate,
    status: result.status, count: result.count, inserted: result.inserted || 0, updated: result.updated || 0,
    unchanged: result.unchanged || 0, failed: result.failed || 0, errorCode: result.errorCode || null,
    failures: (result.failures || []).map(({ employeeCode, reason }) => ({ employeeCode, reason })), finishedAt: result.finishedAt } : null;
  return { enabled: state.enabled, time: state.time, lastSeenAt,
    online: Boolean(lastSeenAt && Date.now() - new Date(lastSeenAt).getTime() < 3 * 60000), job, lastResult };
}

module.exports = { toDeviceControlDto };
