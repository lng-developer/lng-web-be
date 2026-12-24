const { designTaskStatuses: S, activeDesignTaskStatuses } = require('../constants/design.constants');

function allowedActions(task, { actorId, assign, selfAssign, work, review, cancel }) {
  if (!actorId || !activeDesignTaskStatuses.includes(task.status)) return [];
  const actions = [];
  const requester = String(task.requestedByAccountId) === String(actorId);
  const assigned = String(task.assignedDesignerId) === String(actorId);
  const beforeStart = !task.startedAt && [S.REQUESTED, S.OPEN, S.ASSIGNED].includes(task.status);
  if (beforeStart && assign) actions.push('ASSIGN');
  if (beforeStart && !task.assignedDesignerId && task.status !== S.ASSIGNED && selfAssign && work) {
    actions.push('SELF_ASSIGN');
  }
  if (assigned && work && task.status === S.ASSIGNED) actions.push('START');
  if (assigned && work && [S.IN_PROGRESS, S.REJECTED].includes(task.status)) actions.push('SUBMIT');
  const submitter = task.submittedBy || task.submissions?.at(-1)?.submittedBy || task.assignedDesignerId;
  if (task.status === S.SUBMITTED && (requester || review) && String(submitter) !== String(actorId)) {
    actions.push('APPROVE', 'REJECT');
  }
  if (cancel || (requester && beforeStart)) actions.push('CANCEL');
  return actions;
}

module.exports = { allowedActions };
