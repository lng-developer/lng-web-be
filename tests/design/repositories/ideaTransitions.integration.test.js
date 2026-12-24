const { id, seller, other, designer, colleague, lead, qc, brief, api, DesignTask, catalog, media } = require('../ideaFixture');
const design = require('../../../src/modules/design/public');
const score = require('../../../src/modules/workScore/public');
const notifications = require('../../../src/modules/notification/public');
const audit = require('../../../src/modules/audit/public');

jest.setTimeout(90000);
const outputs = () => [{ kind: 'PNG', assetId: id() }, { kind: 'MOCKUP', assetId: id() }];
const create = async () => (await api(seller, 'post', '/tasks', brief).expect(201)).body.data;
const patch = (task, actor, action, changes = {}, status = 200) => api(actor, 'patch', '/tasks/' + task.id + '/' + action,
  { revision: task.revision, ...changes }).expect(status).then(response => response.body.data);
const assign = task => patch(task, lead, 'assign', { assignedDesignerId: designer.accountId });
const submit = (task, files = outputs()) => patch(task, designer, 'submit', { outputs: files, note: 'Private notes' });

test('leader assignment and start are required before submitting, and only review completes the task', async () => {
  const task = await create();
  await patch(task, colleague, 'assign', { assignedDesignerId: colleague.accountId }, 403);
  await patch(task, designer, 'submit', { outputs: outputs() }, 403);
  await api(designer, 'get', '/tasks/' + task.id).expect(403);
  await patch(task, designer, 'assign', { assignedDesignerId: designer.accountId }, 403);
  await assign(task);
  const assigned = (await api(designer, 'get', '/tasks/' + task.id).expect(200)).body.data;
  await api(colleague, 'get', '/tasks/' + task.id).expect(403);
  expect(assigned.allowedActions).toEqual(['START']);
  await expect(design.assertIdeaOutputUpload(task.id, designer)).rejects.toMatchObject({ statusCode: 403 });
  await patch(assigned, designer, 'submit', { outputs: outputs() }, 403);
  const started = await patch(assigned, designer, 'start');
  await patch(started, lead, 'assign', { assignedDesignerId: colleague.accountId }, 403);
  await patch(started, seller, 'cancel', { cancelReason: 'Late' }, 403);
  const pending = await submit(started);
  expect(pending.status).toBe('SUBMITTED');
  expect(score.recordDesignSubmissionScore).not.toHaveBeenCalled();
  const review = (await api(seller, 'get', '/tasks/' + task.id).expect(200)).body.data;
  expect(review.allowedActions).toEqual(['APPROVE', 'REJECT']);
  const completed = await patch(review, seller, 'approve', {
    submissionId: review.latestSubmission.id, approvedAssetId: review.latestSubmission.outputs[0].assetId,
  });
  expect(completed.status).toBe('APPROVED');
  expect(completed.latestSubmission.outputs).toHaveLength(2);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
  await patch(completed, lead, 'cancel', { cancelReason: 'Too late' }, 403);
});

async function previousSubmission(task) {
  const files = outputs();
  await DesignTask.updateOne({ _id: task.id }, { $set: {
    status: 'SUBMITTED', submittedBy: designer.accountId,
    submissions: [{ version: 1, status: 'SUBMITTED', submittedBy: designer.accountId,
      assetIds: files.map(file => file.assetId), outputs: files }],
  } });
  return (await api(designer, 'get', '/tasks/' + task.id).expect(200)).body.data;
}

test('QC can still approve an older pending submission only once', async () => {
  const pending = await previousSubmission(await assign(await create()));
  const approval = { revision: pending.revision, submissionId: pending.latestSubmission.id,
    approvedAssetId: pending.latestSubmission.outputs[0].assetId };
  const responses = await Promise.all([lead, qc].map(actor => api(actor, 'patch', '/tasks/' + pending.id + '/approve', approval)));
  expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const winner = responses.find(response => response.statusCode === 200).body.data;
  expect([lead.accountId, qc.accountId]).toContain(winner.latestSubmission.approvedBy);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledWith(expect.objectContaining({ scoredBy: winner.latestSubmission.approvedBy }));
});

test('earlier SUBMITTED tasks preserve rejection history and resubmission completes them', async () => {
  const task = await create();
  const picker = '/assignees?taskType=IDEA&designTeamId=' + task.designTeamId;
  await api(designer, 'get', picker).expect(403);
  expect((await api(lead, 'get', picker).expect(200)).body.data.items[0].id).toBe(designer.accountId);
  expect(require('../../../src/modules/auth/public').filterAssignableAccountIds).toHaveBeenCalledWith(
    [designer.accountId], 'DESIGN:WORK', { scopeType: 'team', scopeId: task.designTeamId, includeOwn: true });
  await patch(task, lead, 'assign', { assignedDesignerId: other.accountId }, 400);
  const assigned = await assign(task);
  await api(seller, 'patch', '/tasks/' + task.id, { revision: 1, title: 'New' }).expect(403);
  await patch(assigned, { ...designer, accountId: other.accountId }, 'start', {}, 403);
  const started = await patch(assigned, designer, 'start');
  await expect(design.assertIdeaOutputUpload(task.id, designer)).resolves.toBeUndefined();
  await expect(design.assertIdeaOutputUpload(task.id, lead)).rejects.toMatchObject({ statusCode: 403 });
  await patch(started, designer, 'submit', { outputs: outputs().slice(0, 1) }, 400);
  const duplicate = id();
  await patch(started, designer, 'submit', { outputs: outputs().map(row => ({ ...row, assetId: duplicate })) }, 400);
  const v1 = await previousSubmission(started);
  const oldId = v1.latestSubmission.id;
  const oldFile = v1.latestSubmission.outputs[0].assetId;
  expect(v1.latestSubmission.version).toBe(1);
  expect(await design.canReadIdeaAsset(oldFile, seller)).toBe(true);
  expect(await design.canReadIdeaAsset(oldFile, qc)).toBe(true);
  const hidden = await api(seller, 'get', '/tasks/' + task.id + '/submissions').expect(200);
  expect(JSON.stringify(hidden.body)).toContain(oldFile);
  await patch(v1, qc, 'reject', { submissionId: oldId, rejectReason: ' ' }, 400);
  await patch(v1, { ...designer, permissions: ['DESIGN:REVIEW'] }, 'approve',
    { submissionId: oldId, approvedAssetId: oldFile }, 403);
  const rejected = await patch(v1, qc, 'reject', { submissionId: oldId, rejectReason: 'Improve contrast' });
  expect(rejected.assignedDesignerId).toBe(designer.accountId);
  expect(score.recordDesignSubmissionScore).not.toHaveBeenCalled();
  const files = [...outputs(), { kind: 'PNG', assetId: id() }];
  const v2 = await submit(rejected, files);
  expect(v2.latestSubmission.version).toBe(2);
  expect(v2.status).toBe('SUBMITTED');
  await patch(v2, qc, 'approve', { submissionId: oldId, approvedAssetId: oldFile }, 409);
  await patch(v2, qc, 'approve', { submissionId: v2.latestSubmission.id, approvedAssetId: files[0].assetId });
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
  expect(catalog.setListingPsdTemplateAsset).not.toHaveBeenCalled();
  const result = (await api(seller, 'get', '/tasks/' + task.id).expect(200)).body.data;
  expect(result.allowedActions).toEqual(['DOWNLOAD_APPROVED']);
  expect(result.latestSubmission.outputs).toHaveLength(3);
  expect(result.submissions[0]).toMatchObject({ outputs: [], rejectReason: 'Improve contrast' });
  expect(result.history.map(entry => entry.action)).toEqual(['CREATE', 'ASSIGN', 'START', 'REJECT', 'SUBMIT', 'APPROVE']);
  for (const output of files) {
    expect(await design.canReadIdeaAsset(output.assetId, seller)).toBe(true);
    expect(await design.canReadIdeaAsset(output.assetId, other)).toBe(false);
  }
  expect(await design.canReadIdeaAsset(oldFile, seller)).toBe(false);
  expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'DESIGN_TASK_APPROVED', recipientAccountId: seller.accountId }));
  expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ scopeType: 'TEAM', scopeId: brief.ownerTeamId }));
  await api(lead, 'patch', '/tasks/' + task.id + '/reopen', { reason: 'reopen' }).expect(404);
  await api(lead, 'delete', '/tasks/' + task.id + '/submissions/' + oldId).expect(404);
});

test('cancellation keeps history and notifies the assigned designer and requester', async () => {
  const task = await create();
  const assigned = await assign(task);
  await patch(await assign(await create()), seller, 'cancel', { cancelReason: 'Before start' });
  await patch(assigned, lead, 'cancel', {}, 400);
  const cancelled = await patch(assigned, lead, 'cancel', { cancelReason: 'Duplicate' });
  expect(cancelled).toMatchObject({ status: 'CANCELLED', allowedActions: [], revision: 2, cancelReason: 'Duplicate' });
  expect(cancelled.history.at(-1)).toMatchObject({ actorId: lead.accountId, reason: 'Duplicate' });
  for (const recipient of [seller, designer]) {
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      type: 'DESIGN_TASK_CANCELLED', recipientAccountId: recipient.accountId,
    }));
  }
  expect((await DesignTask.findById(task.id).lean()).history).toHaveLength(3);
  const requested = await create();
  await patch(requested, seller, 'cancel', { cancelReason: 'Changed plans' });
});

test('a scoring outage keeps approval and exact candidate lookup bypasses the first hundred records', async () => {
  score.recordDesignSubmissionScore.mockRejectedValueOnce(new Error('Score unavailable'));
  const pending = await submit(await patch(await assign(await create()), designer, 'start'));
  const v1 = await patch(pending, qc, 'approve', {
    submissionId: pending.latestSubmission.id, approvedAssetId: pending.latestSubmission.outputs[0].assetId,
  });
  const approvedAssetId = v1.latestSubmission.outputs[0].assetId;
  expect(v1).toMatchObject({ status: 'APPROVED', warnings: [{ code: 'SCORE_CREATION_FAILED' }] });
  await DesignTask.collection.insertMany(Array.from({ length: 100 }, (_, index) => ({
    _id: new (require('mongoose').Types.ObjectId)(index.toString(16).padStart(24, '0')), status: 'APPROVED', approvedAssetId,
  })));
  const candidates = await design.listWorkScoreCandidates({ designTaskId: v1.id, limit: 100 });
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({
    designTaskId: v1.id, submissionId: v1.latestSubmission.id, assetId: approvedAssetId,
    workerId: designer.accountId, shopId: null, taskType: 'IDEA',
    contextSnapshot: { ideaScope: 'TEAM', title: brief.title, taskType: 'IDEA', ownerTeamId: brief.ownerTeamId,
      designTeamId: brief.designTeamId, requestedByAccountId: seller.accountId },
  });
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledWith(expect.objectContaining(candidates[0]));
});
