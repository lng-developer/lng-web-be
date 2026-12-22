const { id, seller, other, designer, colleague, lead, qc, brief, api, queue, DesignTask, catalog, media } = require('../ideaFixture');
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

test('one designer wins the open request and immediately delivers private files to the seller', async () => {
  const reference = id();
  const task = (await api(seller, 'post', '/tasks', {
    taskType: 'IDEA', brief: 'Minimal', referenceAssetIds: [reference],
  }).expect(201)).body.data;
  for (const actor of [designer, colleague]) {
    expect(await design.canReadIdeaAsset(reference, actor)).toBe(true);
    await expect(design.assertIdeaOutputUpload(task.id, actor)).resolves.toBeUndefined();
    expect((await api(actor, 'get', '/tasks/' + task.id).expect(200)).body.data.allowedActions).toEqual(['SUBMIT']);
  }
  await patch(task, designer, 'submit', { outputs: [] }, 400);
  const files = [{ kind: 'PSD', assetId: id() }, { kind: 'MOCKUP', assetId: id() }];
  let unlock;
  const bothValidated = new Promise(resolve => { unlock = resolve; });
  media.assertIdeaAssetReady.mockImplementationOnce(() => bothValidated).mockImplementationOnce(() => unlock());
  const responses = await Promise.all([designer, colleague].map((actor, index) => api(actor, 'patch', '/tasks/' + task.id + '/submit',
    { revision: 0, outputs: [files[index]] })));
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const index = responses.findIndex(response => response.status === 200);
  const completed = responses[index].body.data;
  const winner = [designer, colleague][index];
  const loser = [colleague, designer][index];
  expect(completed).toMatchObject({ status: 'APPROVED', assignedDesignerId: winner.accountId, revision: 1,
    approvedAssetId: files[index].assetId, latestSubmission: { status: 'APPROVED', approvedBy: null, submittedBy: winner.accountId } });
  expect(completed.history.map(entry => entry.action)).toEqual(['CREATE', 'SUBMIT']);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledWith(expect.objectContaining({
    assetId: files[index].assetId, workerId: winner.accountId, scoredBy: null,
  }));
  expect(notifications.notify).toHaveBeenCalledTimes(1);
  expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientAccountId: seller.accountId }));
  const result = (await api(seller, 'get', '/tasks/' + task.id).expect(200)).body.data;
  expect(result.allowedActions).toEqual(['DOWNLOAD_APPROVED']);
  expect(await design.canReadIdeaAsset(files[index].assetId, seller)).toBe(true);
  expect(await design.canReadIdeaAsset(files[1 - index].assetId, seller)).toBe(false);
  expect(await design.canReadIdeaAsset(reference, loser)).toBe(false);
  expect(await design.canReadIdeaAsset(files[index].assetId, loser)).toBe(false);
  await api(loser, 'get', '/tasks/' + task.id).expect(403);
  expect((await api(loser, 'get', '/tasks/summary' + queue).expect(200)).body.data.total).toBe(0);
  await patch(task, winner, 'submit', { outputs: files }, 409);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
});

test('assigned tasks accept immediate submission only from the selected designer', async () => {
  const assigned = await assign(await create());
  await patch(assigned, colleague, 'submit', { outputs: outputs() }, 403);
  const completed = await submit(assigned);
  expect(completed.status).toBe('APPROVED');
  expect(completed.latestSubmission.outputs).toHaveLength(2);
  expect(media.assertIdeaAssetReady).toHaveBeenCalledWith(completed.approvedAssetId, {
    purpose: 'IDEA_OUTPUT', taskId: assigned.id, accountId: designer.accountId, kind: 'PNG',
  });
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
  expect(await design.canReadIdeaAsset(oldFile, seller)).toBe(false);
  expect(await design.canReadIdeaAsset(oldFile, qc)).toBe(true);
  const hidden = await api(seller, 'get', '/tasks/' + task.id + '/submissions').expect(200);
  expect(JSON.stringify(hidden.body)).not.toContain(oldFile);
  await patch(v1, qc, 'reject', { submissionId: oldId, rejectReason: ' ' }, 400);
  await patch(v1, { ...designer, permissions: ['DESIGN:REVIEW'] }, 'approve',
    { submissionId: oldId, approvedAssetId: oldFile }, 403);
  const rejected = await patch(v1, qc, 'reject', { submissionId: oldId, rejectReason: 'Improve contrast' });
  expect(rejected.assignedDesignerId).toBe(designer.accountId);
  expect(score.recordDesignSubmissionScore).not.toHaveBeenCalled();
  const files = [...outputs(), { kind: 'PNG', assetId: id() }];
  const v2 = await submit(rejected, files);
  expect(v2.latestSubmission.version).toBe(2);
  expect(v2.status).toBe('APPROVED');
  await patch(v2, qc, 'approve', { submissionId: oldId, approvedAssetId: oldFile }, 403);
  expect(score.recordDesignSubmissionScore).toHaveBeenCalledTimes(1);
  expect(catalog.setListingPsdTemplateAsset).not.toHaveBeenCalled();
  const result = (await api(seller, 'get', '/tasks/' + task.id).expect(200)).body.data;
  expect(result.allowedActions).toEqual(['DOWNLOAD_APPROVED']);
  expect(result.latestSubmission.outputs).toHaveLength(3);
  expect(result.submissions[0]).toMatchObject({ outputs: [], rejectReason: 'Improve contrast' });
  expect(result.history.map(entry => entry.action)).toEqual(['CREATE', 'ASSIGN', 'START', 'REJECT', 'SUBMIT']);
  for (const output of files) {
    expect(await design.canReadIdeaAsset(output.assetId, seller)).toBe(true);
    expect(await design.canReadIdeaAsset(output.assetId, other)).toBe(false);
  }
  expect(await design.canReadIdeaAsset(oldFile, seller)).toBe(false);
  expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'DESIGN_TASK_APPROVED', recipientAccountId: seller.accountId }));
  expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ scopeType: 'TEAM', scopeId: brief.ownerTeamId }));
  await api(lead, 'patch', '/tasks/' + task.id + '/reopen', { reason: 'reopen' }).expect(403);
  await api(lead, 'delete', '/tasks/' + task.id + '/submissions/' + oldId).expect(403);
});

test('cancellation keeps history and notifies the assigned designer and requester', async () => {
  const task = await create();
  const assigned = await assign(task);
  await patch(assigned, seller, 'cancel', { cancelReason: 'Late' }, 403);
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
  const v1 = await submit(await patch(await assign(await create()), designer, 'start'));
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
