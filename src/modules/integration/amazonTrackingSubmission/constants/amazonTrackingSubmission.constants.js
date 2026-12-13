const amazonTrackingSubmissionStatuses = Object.freeze({
  DRAFT: 'DRAFT',
  PENDING: 'PENDING',
  SUBMITTED: 'SUBMITTED',
  WAITING_AMAZON: 'WAITING_AMAZON',
  SUCCEEDED: 'SUCCEEDED',
  PARTIAL_FAILED: 'PARTIAL_FAILED',
  FAILED: 'FAILED',
});

module.exports = { amazonTrackingSubmissionStatuses };
