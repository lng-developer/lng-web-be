const { toId } = require('../dtos/designTask.dto');

function designScoreInput(task, submission) {
  const { taskType, priority } = task;
  const context = task.ideaScope === 'TEAM' ? {
    ideaScope: 'TEAM', ownerTeamId: toId(task.ownerTeamId), designTeamId: toId(task.designTeamId),
    requestedByAccountId: toId(task.requestedByAccountId), title: task.title,
  } : { listingId: toId(task.listingId), ...(task.listingSnapshot || {}) };
  return {
    designTaskId: toId(task), submissionId: toId(submission), assetId: toId(submission.approvedAssetId),
    shopId: toId(task.shopId), workerId: toId(submission.submittedBy), taskType, priority,
    contextSnapshot: { taskType, priority, ...context }, scoredAt: submission.approvedAt || task.approvedAt,
  };
}

module.exports = { designScoreInput };
