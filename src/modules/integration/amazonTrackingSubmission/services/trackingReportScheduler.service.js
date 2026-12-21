const logger = require('../../../../shared/utils/logger');
const { processPendingReports } = require('./amazonTrackingSubmission.service');

function startTrackingReportScheduler() {
  let active;
  function run() {
    if (active) return;
    active = processPendingReports()
      .catch(error => logger.error('amazon_tracking_report_processing_failed', { errorCode: error.code, name: error.name }))
      .finally(() => { active = null; });
  }
  const timer = setInterval(run, 5000);
  run();
  return async () => {
    clearInterval(timer);
    await active;
  };
}

module.exports = { startTrackingReportScheduler };
