const { media, id, seller, other, salesLead, designer, lead, brief, queue, api, DesignTask, catalog } = require('../ideaFixture');
jest.setTimeout(90000);

test('only attached references are readable and the uploader must own the asset', async () => {
  const { canReadIdeaAsset } = require('../../../src/modules/design/public');
  const reference = id();
  media.storeUploadedFile.mockImplementationOnce(async file => {
    await require('fs').promises.unlink(file.path);
    return { id: reference, originalFilename: 'ref.png' };
  });
  await api(seller, 'post', '/assets?purpose=IDEA_REFERENCE').attach('file', Buffer.from('png'), 'ref.png').expect(201);
  expect(media.storeUploadedFile).toHaveBeenCalledWith(expect.anything(),
    { source: 'IDEA_REFERENCE', uploadedBy: seller.accountId },
    { ownerType: 'DESIGN_TASK', ownerId: null, assetPurpose: 'IDEA_REFERENCE' });
  await api(seller, 'post', '/assets').expect(403);
  await api(seller, 'post', '/assets?purpose=IDEA_OUTPUT&taskId=' + id()).expect(403);
  expect(await canReadIdeaAsset(reference, seller)).toBe(false);
  const payload = { ...brief, referenceAssetIds: [reference] };
  const created = await api(seller, 'post', '/tasks', payload).expect(201);
  expect(created.body.data.referenceAssets[0].id).toBe(reference);
  expect(media.assertIdeaAssetReady).toHaveBeenCalledWith(reference, { purpose: 'IDEA_REFERENCE', accountId: seller.accountId });
  expect(await canReadIdeaAsset(reference, seller)).toBe(true);
  expect(await canReadIdeaAsset(reference, lead)).toBe(true);
  expect(await canReadIdeaAsset(reference, designer)).toBe(false);
  expect(await canReadIdeaAsset(reference, { ...other, permissions: ['MEDIA:READ'] })).toBe(false);
  media.assertIdeaAssetReady.mockRejectedValueOnce(new (require('../../../src/shared/errors/appError'))('Forbidden', 403, true));
  await api(other, 'post', '/tasks', payload).expect(403);
  await api(seller, 'post', '/tasks', { ...brief, referenceAssetIds: Array.from({ length: 11 }, id) }).expect(400);
  await api(seller, 'patch', '/tasks/' + created.body.data.id, { revision: 0, referenceAssetIds: [] }).expect(200);
  expect(await canReadIdeaAsset(reference, seller)).toBe(false);
});

test('an Idea-only caller cannot probe legacy listing IDs or discover teams from a shop-only grant', async () => {
  const legacy = { taskType: 'IDEA', listingId: id(), brief: 'Listing' };
  await api(seller, 'post', '/tasks', legacy).expect(403);
  await api(lead, 'post', '/tasks', { ...legacy, requestedByAccountId: id() }).expect(400);
  await api(lead, 'post', '/tasks', { ...legacy, shopId: id() }).expect(400);
  const shop = { accountId: id(), scopes: [{ scopeType: 'shop', scopeId: id(), permissions: ['DESIGN:READ'] }] };
  const options = await api(shop, 'get', '/tasks/idea-options').expect(200);
  expect(options.body.data).toEqual({ ownerTeams: [], designTeams: [], canCreate: false });
  await api(shop, 'get', '/tasks' + queue).expect(403);
});

test('only a brief is required with one eligible team, and an optional title follows brief edits', async () => {
  const payload = { taskType: 'IDEA', brief: '  Fishing Dad\n  with bass  ' };
  const task = (await api(seller, 'post', '/tasks', payload).expect(201)).body.data;
  expect(task).toMatchObject({ title: 'Fishing Dad with bass', productTypeGroupId: null, productTypeName: null,
    requestedOutputs: [], ownerTeamId: brief.ownerTeamId, designTeamId: brief.designTeamId });
  const edited = await api(seller, 'patch', '/tasks/' + task.id, { revision: 0, brief: 'Retro design' }).expect(200);
  expect(edited.body.data.title).toBe('Retro design');
  await api(seller, 'post', '/tasks', { ...payload, requestedOutputs: [] }).expect(201);
  expect(catalog.getProductTypeGroupById).not.toHaveBeenCalled();
  await api(seller, 'post', '/tasks', { taskType: 'IDEA' }).expect(400);
});

test('Seller creates and edits their brief, identity and team cannot be forged', async () => {
  const options = await api(seller, 'get', '/tasks/idea-options').expect(200);
  expect(options.body.data).toMatchObject({ canCreate: true, ownerTeams: [{ id: brief.ownerTeamId }] });
  const created = await api(seller, 'post', '/tasks', brief).expect(201);
  const task = created.body.data;
  const automatic = await api(seller, 'post', '/tasks', { ...brief, ownerTeamId: undefined, designTeamId: undefined }).expect(201);
  expect(automatic.body.data).toMatchObject({ ownerTeamId: brief.ownerTeamId, designTeamId: brief.designTeamId });
  expect(task).toMatchObject({ requestedByAccountId: seller.accountId, revision: 0, ownerTeamName: 'Sales',
    designTeamName: 'Design', productTypeName: 'Tee', listingId: null, shopId: null, allowedActions: ['EDIT', 'CANCEL'] });
  const url = '/tasks/' + task.id;
  await api(other, 'patch', url, { revision: 0, title: 'Stolen' }).expect(403);
  await api(seller, 'patch', url, { revision: 0, ownerTeamId: id() }).expect(400);
  const edit = await api(seller, 'patch', url, { revision: 0, title: ' New ', referenceLink: null }).expect(200);
  expect(edit.body.data).toMatchObject({ revision: 1, title: 'New', referenceLink: null });
  await api(seller, 'patch', url, { revision: 0, title: 'Old' }).expect(409);
  for (const invalid of [{ requestedByAccountId: id() }, { listingId: id() }, { shopId: id() }, { brief: ' ' },
    { referenceLink: 'http://example.com' }, { requestedOutputs: ['INVALID'] }, { designTeamId: id() }, { ownerTeamId: id() }]) {
    await api(seller, 'post', '/tasks', { ...brief, ...invalid }).expect(400);
  }
  catalog.getProductTypeGroupById.mockResolvedValueOnce({ status: 'INACTIVE' });
  await api(seller, 'post', '/tasks', brief).expect(400);
});

test('platform queues include untagged Ideas once and still enforce team and seller scope', async () => {
  const payload = { taskType: 'IDEA', brief: 'Channel design' };
  const create = async (actor, salesChannelCode) =>
    (await api(actor, 'post', '/tasks', { ...payload, salesChannelCode }).expect(201)).body.data;
  const untagged = await create(seller);
  const amazon = await create(seller, 'AMAZON');
  const etsy = await create(seller, 'ETSY');
  await create(other, 'AMAZON');
  expect(untagged.salesChannelCode).toBeNull();
  expect(amazon).toMatchObject({ salesChannelCode: 'AMAZON', listingId: null, shopId: null });
  expect((await api(seller, 'get', '/tasks/' + etsy.id).expect(200)).body.data.salesChannelCode).toBe('ETSY');
  await api(seller, 'patch', '/tasks/' + etsy.id, { revision: 0, salesChannelCode: 'AMAZON' }).expect(400);
  await api(seller, 'post', '/tasks', { ...payload, salesChannelCode: 'SHOPIFY' }).expect(400);
  for (const task of [amazon, etsy]) {
    const params = queue + '&salesChannelCode=' + task.salesChannelCode + '&search=Channel&designTeamId=' + brief.designTeamId;
    const list = (await api(seller, 'get', '/tasks' + params).expect(200)).body.data;
    expect(list.items.map(row => row.id).sort()).toEqual([untagged.id, task.id].sort());
    expect(list.items.find(row => row.id === task.id).salesChannelCode).toBe(task.salesChannelCode);
    expect((await api(seller, 'get', '/tasks/summary' + params).expect(200)).body.data.total).toBe(2);
    const outside = params + '&ownerTeamId=' + id();
    expect((await api(seller, 'get', '/tasks/summary' + outside).expect(200)).body.data.total).toBe(0);
  }
  expect((await api(seller, 'get', '/tasks/summary' + queue).expect(200)).body.data.total).toBe(3);
  expect((await api(lead, 'get', '/tasks/summary' + queue).expect(200)).body.data.total).toBe(4);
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
  expect(task).not.toHaveProperty('ideaScope');
  expect((await api(lead, 'get', '/tasks?taskType=IDEA')).body.data.items).toHaveLength(2);
  expect((await api(lead, 'get', '/tasks?taskType=IDEA&ideaScope=TEAM')).body.data.items).toHaveLength(2);
  expect((await api(lead, 'get', '/tasks/workload')).body.data.totals.activeCount).toBe(0);
  await api({ ...seller, scopes: [], permissions: ['DESIGN:PSD_REQUEST'] }, 'get', '/tasks?taskType=IDEA').expect(403);
  await api(seller, 'get', '/tasks?taskType=PSD_TEMPLATE').expect(403);
  await api(seller, 'get', '/tasks' + queue + '&salesChannelCode=OTHER').expect(400);
  await api(lead, 'delete', '/tasks/' + task.id).expect(404);
  await api(lead, 'patch', '/tasks/' + task.id + '/priority', { priority: 'HIGH' }).expect(403);
  const bulk = await api(lead, 'patch', '/tasks/bulk-assign', { taskIds: [task.id], assignedDesignerId: designer.accountId }).expect(200);
  expect(bulk.body.data.assigned).toEqual([]);
  expect((await DesignTask.findById(task.id).lean()).revision).toBe(0);
});
