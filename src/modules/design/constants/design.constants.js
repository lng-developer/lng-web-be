const designPermissions = Object.freeze({
  READ: 'DESIGN:READ',
  WRITE: 'DESIGN:WRITE',
  WORK: 'DESIGN:WORK',
  ASSIGN: 'DESIGN:ASSIGN',
  SELF_ASSIGN: 'DESIGN:SELF_ASSIGN',
  CANCEL: 'DESIGN:CANCEL',
  REVIEW: 'DESIGN:REVIEW',
  PSD_REQUEST: 'DESIGN:PSD_REQUEST',
  IDEA_REQUEST: 'DESIGN:IDEA_REQUEST',
  IDEA_TEAM_READ: 'DESIGN:IDEA_TEAM_READ',
});


const ideaOutputKinds = Object.freeze(['PSD', 'PNG', 'MOCKUP']);

const designTaskTypes = Object.freeze({
  PSD_TEMPLATE: 'PSD_TEMPLATE',
  MOCKUP: 'MOCKUP',
  PNG_ASSET: 'PNG_ASSET',
  IDEA: 'IDEA',
  CLONE: 'CLONE',
});

const designTaskOutputTypes = Object.freeze({
  PSD_TEMPLATE: 'PSD_TEMPLATE',
  MOCKUP: 'MOCKUP',
  PNG_ASSET: 'PNG_ASSET',
  IDEA: 'IDEA',
});

const designTaskStatuses = Object.freeze({
  REQUESTED: 'REQUESTED',
  OPEN: 'OPEN',
  ASSIGNED: 'ASSIGNED',
  IN_PROGRESS: 'IN_PROGRESS',
  SUBMITTED: 'SUBMITTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
});

const designTaskSubmissionStatuses = Object.freeze({
  SUBMITTED: 'SUBMITTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REMOVED: 'REMOVED',
});

const designTaskPriorities = Object.freeze({
  LOW: 'LOW',
  NORMAL: 'NORMAL',
  HIGH: 'HIGH',
  URGENT: 'URGENT',
});

const designTaskDifficulties = Object.freeze({
  EASY: 'EASY',
  NORMAL: 'NORMAL',
  HARD: 'HARD',
  SPECIAL: 'SPECIAL',
});

const activeDesignTaskStatuses = Object.freeze([
  designTaskStatuses.REQUESTED,
  designTaskStatuses.OPEN,
  designTaskStatuses.ASSIGNED,
  designTaskStatuses.IN_PROGRESS,
  designTaskStatuses.SUBMITTED,
  designTaskStatuses.REJECTED,
]);

const designScoreLevels = Object.freeze({
  BASIC: 'BASIC',
  STANDARD: 'STANDARD',
  HARD: 'HARD',
  BONUS: 'BONUS',
});

const designScoreStatuses = Object.freeze({
  ACTIVE: 'ACTIVE',
  VOIDED: 'VOIDED',
});

module.exports = {
  ideaOutputKinds,
  activeDesignTaskStatuses,
  designScoreLevels,
  designScoreStatuses,
  designPermissions,
  designTaskOutputTypes,
  designTaskDifficulties,
  designTaskPriorities,
  designTaskSubmissionStatuses,
  designTaskStatuses,
  designTaskTypes,
};
