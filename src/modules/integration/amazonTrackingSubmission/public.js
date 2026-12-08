const service = require('./services/amazonTrackingSubmission.service');

module.exports = {
  createSubmission: service.createSubmission,
  planScheduledBatch: service.planScheduledBatch,
  previewSubmission: service.previewSubmission,
  failSubmissionByCommandId: service.failSubmissionByCommandId,
  getSubmission: service.getSubmission,
  listSubmissions: service.listSubmissions,
};
