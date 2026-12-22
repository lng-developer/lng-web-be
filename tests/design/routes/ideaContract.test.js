const { id, seller, other, salesLead, designer, lead, brief, queue, api, DesignTask, catalog } = require('../ideaFixture');
jest.setTimeout(90000);

test('Seller creates and edits their brief, identity and team cannot be forged', async () => {
  const options = await api(seller, 'get', '/tasks/idea-options').expect(200);
  expect(options.body.data).toMatchObject({ canCreate: true, ownerTeams: [{ id: brief.ownerTeamId }] });
  const created = await api(seller, 'post', '/tasks', brief).expect(201);
  const task = created.body.data;
  expect(task).toMatchObject({ requestedByAccountId: seller.accountId, revision: 0, ownerTeamName: 'Sales',
    designTeamName: 'Design', productTypeName: 'Tee', listingId: null, shopId: null, allowedActions: ['EDIT', 'CANCEL'] });
  const url = '/tasks/' + task.id;
  await api(other, 'patch', url, { revision: 0, title: 'Stolen' }).expect(403);
  await api(seller, 'patch', url, { revision: 0, ownerTeamId: id() }).expect(400);
  const edit = await api(seller, 'patch', url, { revision: 0, title: ' New ', referenceLink: null }).expect(200);
  expect(edit.body.data).toMatchObject({ revision: 1, title: 'New', referenceLink: null });
  await api(seller, 'patch', url, { revision: 0, title: 'Old' }).expect(409);
  for (const invalid of [{ requestedByAccountId: id() }, { listingId: id() }, { shopId: id() }, { brief: ' ' },
    { referenceLink: 'http://example.com' }, { requestedOutputs: [] }, { designTeamId: id() }, { ownerTeamId: id() }]) {
    await api(seller, 'post', '/tasks', { ...brief, ...invalid }).expect(400);
  }
  catalog.getProductTypeGroupById.mockResolvedValueOnce({ status: 'INACTIVE' });
  await api(seller, 'post', '/tasks', brief).expect(400);
});

test('access precedes search, counts and pagination, including same-team sellers', async () => {
  const created = await api(seller, 'post', '/tasks', brief).expect(201);
  await api(seller, 'post', '/tasks', brief).expect(201);
  const task = created.body.data;
  await api(other, 'get', '/tasks/' + task.id).expect(403);
  await api(other, 'get', '/tasks/' + task.id + '/submissions').expect(403);
  for (const [actor, count] of [[other, 0], [seller, 2], [salesLead, 2], [designer, 0], [lead, 2]]) {
    const path = queue + '&search=bass&requestedByAccountId=' + seller.accountId;
    const list = await api(actor, 'get', '/tasks' + path + '&limit=1').expect(200);
    expect(list.body.data.pagination.total).toBe(count);
    const summary = await api(actor, 'get', '/tasks/summary' + path).expect(200);
    expect(summary.body.data.total).toBe(count);
    expect(summary.body.data.filterOptions.sellers.map(row => row.id)).toEqual(count ? [seller.accountId] : []);
  }
  expect((await api(lead, 'get', '/tasks?taskType=IDEA')).body.data.items).toEqual([]);
  expect((await api(lead, 'get', '/tasks/workload')).body.data.totals.activeCount).toBe(0);
  await api({ ...seller, permissions: ['DESIGN:PSD_REQUEST'] }, 'get', '/tasks?taskType=IDEA').expect(403);
  await api(seller, 'get', '/tasks?taskType=PSD_TEMPLATE').expect(403);
  await api(seller, 'get', '/tasks' + queue + '&salesChannelCode=AMAZON').expect(400);
  await api(lead, 'delete', '/tasks/' + task.id).expect(403);
  await api(lead, 'patch', '/tasks/' + task.id + '/priority', { priority: 'HIGH' }).expect(403);
  const bulk = await api(lead, 'patch', '/tasks/bulk-assign', { taskIds: [task.id], assignedDesignerId: designer.accountId }).expect(200);
  expect(bulk.body.data.assigned).toEqual([]);
  expect((await DesignTask.findById(task.id).lean()).revision).toBe(0);
});
