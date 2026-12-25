const { toId } = require('../dtos/designTask.dto');

function designScoreInput(task, submission) {
  const { taskType, priority } = task;
  const isTeamIdea = task.ideaScope === 'TEAM';
  const difficulty = isTeamIdea ? (task.difficulty || 'NORMAL') : (task.difficulty || null);
  const dueAt = task.dueAt || null;
  const submittedAt = submission.submittedAt || task.submittedAt || null;
  const isLate = Boolean(dueAt && submittedAt && new Date(submittedAt) > new Date(dueAt));
  const context = isTeamIdea ? {
    ideaScope: 'TEAM', ownerTeamId: toId(task.ownerTeamId), designTeamId: toId(task.designTeamId),
    requestedByAccountId: toId(task.requestedByAccountId), title: task.title,
    difficulty, dueAt, submittedAt, isLate,
  } : { listingId: toId(task.listingId), ...(task.listingSnapshot || {}) };
  return {
    designTaskId: toId(task), submissionId: toId(submission), assetId: toId(submission.approvedAssetId),
    shopId: toId(task.shopId), workerId: toId(submission.submittedBy), taskType, priority,
    ...(difficulty ? { difficulty } : {}),
    contextSnapshot: { taskType, priority, ...context }, scoredAt: submission.approvedAt || task.approvedAt,
  };
}

module.exports = { designScoreInput };
