const { allowedActions } = require('../../../src/modules/design/services/designWorkflow');
const { designTaskTypes } = require('../../../src/modules/design/constants/design.constants');

const worker = { actorId: 'designer', work: true, selfAssign: true };
const assigned = { assignedDesignerId: worker.actorId, requestedByAccountId: 'requester' };

it.each(Object.values(designTaskTypes))('%s requires assignment and start before submission', taskType => {
  expect(allowedActions({ taskType, status: 'REQUESTED' }, worker)).toEqual(['SELF_ASSIGN']);
  expect(allowedActions({ taskType, ...assigned, status: 'ASSIGNED' }, worker)).toEqual(['START']);
  for (const status of ['IN_PROGRESS', 'REJECTED']) {
    expect(allowedActions({ taskType, ...assigned, status }, { ...worker, assign: true })).toEqual(['SUBMIT']);
    expect(allowedActions({ taskType, ...assigned, status }, { ...worker, actorId: 'other' })).toEqual([]);
  }
});

it('allows requester or reviewer to review, including submitter with review permission', () => {
  const task = { ...assigned, status: 'SUBMITTED', submittedBy: worker.actorId };
  expect(allowedActions(task, { actorId: 'requester' })).toEqual(['APPROVE', 'REJECT']);
  expect(allowedActions(task, { actorId: 'lead', review: true })).toEqual(['APPROVE', 'REJECT']);
  expect(allowedActions(task, { ...worker, review: true })).toEqual(['APPROVE', 'REJECT']);
  expect(allowedActions(task, worker)).toEqual([]);
});

it('limits requester cancellation to before start and keeps final states closed', () => {
  const requester = { actorId: 'requester' };
  expect(allowedActions({ ...assigned, status: 'ASSIGNED' }, requester)).toEqual(['CANCEL']);
  expect(allowedActions({ ...assigned, status: 'IN_PROGRESS' }, requester)).toEqual([]);
  for (const status of ['APPROVED', 'CANCELLED']) {
    expect(allowedActions({ ...assigned, status }, { ...worker, cancel: true, assign: true })).toEqual([]);
  }
});
