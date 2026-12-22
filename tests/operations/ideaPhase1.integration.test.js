const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const request = require('supertest');

process.env.MEDIA_STORAGE_PROVIDER = 'local';
process.env.AUTH_LOGIN_RATE_LIMIT_ENABLED = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString('hex');

const createApp = require('../../src/app');
const { hashPassword } = require('../../src/shared/utils/crypto');
const { rolePermissions } = require('../../src/modules/auth/scripts/seedRbac');
const { migrateIdeaPermissions } = require('../../src/modules/auth/scripts/migrateIdeaPermissions');
const { backfillWorkScores } = require('../../src/modules/workScore/scripts/backfillWorkScores');
const Account = require('../../src/modules/auth/models/account.model');
const Role = require('../../src/modules/auth/models/role.model');
const Permission = require('../../src/modules/auth/models/permission.model');
const Assignment = require('../../src/modules/auth/models/accessAssignment.model');
const Department = require('../../src/modules/organization/models/department.model');
const Team = require('../../src/modules/organization/models/team.model');
const Membership = require('../../src/modules/organization/models/teamMembership.model');
const Profile = require('../../src/modules/hr/models/employeeProfile.model');
const Product = require('../../src/modules/catalog/models/productTypeGroup.model');
const DesignTask = require('../../src/modules/design/models/designTask.model');
const WorkScore = require('../../src/modules/workScore/models/workScore.model');

jest.setTimeout(90000);
const app = createApp();
const accounts = {};
const tokens = {};
const queue = '?taskType=IDEA&ideaScope=TEAM';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let db;
let root;
let brief;

function api(name, method, url) {
  return request(app)[method]('/api' + url).auth(tokens[name], { type: 'bearer' });
}

async function upload(name, taskId) {
  const query = taskId ? { purpose: 'IDEA_OUTPUT', taskId } : { purpose: 'IDEA_REFERENCE' };
  const result = await api(name, 'post', '/design/assets').query(query).attach('file', png, 'image.png').expect(201);
  return result.body.data.id;
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'idea-phase1-'));
  process.env.MEDIA_STORAGE_ROOT = root;
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri('idea_phase1_test'), { autoIndex: false, autoCreate: false });
  await Promise.all([DesignTask.createIndexes(), WorkScore.createIndexes()]);
  const dept = await Department.create({ name: 'Studio', code: 'STUDIO' });
  const [sales, studio] = await Team.create(['SALES', 'DESIGN'].map(code => ({ code, name: code, departmentId: dept.id })));
  const product = await Product.create({ name: 'Mug', code: 'MUG' });
  brief = { taskType: 'IDEA', title: 'Fishing Dad', brief: 'Vintage bass', requestedOutputs: ['PNG', 'MOCKUP'],
    ownerTeamId: sales.id, designTeamId: studio.id, productTypeGroupId: product.id };
  const actors = { seller: 'SALES', peer: 'SALES', manager: 'SALES_LEADER', lead: 'DESIGN_LEADER',
    artist: 'DESIGNER', colleague: 'DESIGNER', qc: 'DESIGN_REVIEWER' };
  const roles = [...new Set(Object.values(actors))];
  const codes = [...new Set(roles.flatMap(role => rolePermissions[role]))].filter(code => !code.startsWith('DESIGN:IDEA_'));
  const permissions = await Permission.create(codes.map(code => ({ code })));
  const models = await Role.create(roles.map(code => ({ name: code, code,
    permissions: permissions.filter(p => rolePermissions[code].includes(p.code)).map(p => p.id) })));
  const password = crypto.randomUUID();
  const credentials = await hashPassword(password);
  for (const [name, role] of Object.entries(actors)) {
    const team = role.startsWith('SALES') ? sales : studio;
    const account = await Account.create({ email: name + '@example.test', ...credentials });
    accounts[name] = account.id;
    await Assignment.create({ roleId: models.find(row => row.code === role).id, accountId: account.id,
      scopeType: name === 'artist' ? 'own' : 'team', scopeId: name === 'artist' ? null : team.id });
    await Membership.create({ teamId: team.id, accountId: account.id });
    await Profile.create({ teamId: team.id, departmentId: dept.id, accountId: account.id, fullName: name,
      employeeCode: name, status: 'ACTIVE', isProfileUpdated: true });
  }
  // A designer with a second, shop-scoped reporting role must retain their own shopless scores.
  const reporting = await Role.create({ code: 'REPORTER', name: 'Reporter',
    permissions: [permissions.find(row => row.code === 'WORK_SCORES:READ').id] });
  await Assignment.create({ accountId: accounts.artist, roleId: reporting.id, scopeType: 'shop',
    scopeId: new mongoose.Types.ObjectId() });
  await migrateIdeaPermissions({ apply: true, expectedDatabase: 'idea_phase1_test' });
  for (const name of Object.keys(actors)) {
    const login = await request(app).post('/api/auth/login').send({ email: name + '@example.test', password }).expect(200);
    tokens[name] = login.body.data.accessToken;
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test('real RBAC, teams, product, private files and scoring from request to V2 approval', async () => {
  const get = async (name, url) => (await api(name, 'get', url).expect(200)).body.data;
  expect(await get('seller', '/design/tasks/idea-options')).toMatchObject({ canCreate: true,
    ownerTeams: [{ id: brief.ownerTeamId }], designTeams: [{ id: brief.designTeamId }] });
  expect((await get('seller', '/catalog/product-type-groups?status=ACTIVE')).items[0].id).toBe(brief.productTypeGroupId);
  const reference = await upload('seller');
  const create = name => api(name, 'post', '/design/tasks').send({ ...brief, referenceAssetIds: [reference] });
  await create('peer').expect(403);
  const first = (await create('seller').expect(201)).body.data;
  const second = (await api('seller', 'post', '/design/tasks').send(brief).expect(201)).body.data;
  const url = '/design/tasks/' + first.id;
  const media = id => '/media/assets/' + id + '/download';
  expect((await get('seller', '/design/tasks' + queue)).pagination.total).toBe(2);
  expect((await get('manager', '/design/tasks/summary' + queue)).total).toBe(2);
  expect((await get('peer', '/design/tasks/summary' + queue)).total).toBe(0);
  await api('peer', 'get', url).expect(403);
  await api('peer', 'get', media(reference)).expect(403);
  await api('seller', 'patch', '/design/tasks/' + second.id + '/cancel').send({ revision: 0, cancelReason: 'Duplicate' }).expect(200);
  const assignees = await get('lead', '/design/assignees?taskType=IDEA&designTeamId=' + brief.designTeamId);
  expect(assignees.items.map(item => item.id)).toContain(accounts.artist);
  const step = async (name, action, revision, payload = {}) =>
    (await api(name, 'patch', url + action).send({ revision, ...payload }).expect(200)).body.data;
  await step('seller', '', 0, { title: 'Updated title' });
  await step('lead', '/assign', 1, { assignedDesignerId: accounts.artist });
  await api('colleague', 'get', media(reference)).expect(403);
  expect((await api('artist', 'get', media(reference)).expect(200)).body).toEqual(png);
  await step('artist', '/start', 2);
  const submit = async revision => {
    const outputs = [];
    for (const kind of brief.requestedOutputs) outputs.push({ kind, assetId: await upload('artist', first.id) });
    const data = await step('artist', '/submit', revision, { outputs });
    return { submissionId: data.latestSubmission.id, approvedAssetId: outputs[0].assetId, mockup: outputs[1].assetId };
  };
  const v1 = await submit(3);
  await step('qc', '/reject', 4, { submissionId: v1.submissionId, rejectReason: 'Change color' });
  expect(await WorkScore.countDocuments()).toBe(0);
  const v2 = await submit(5);
  const approve = version => api('qc', 'patch', url + '/approve').send({ revision: 6,
    submissionId: version.submissionId, approvedAssetId: version.approvedAssetId });
  await approve(v1).expect(409);
  const responses = await Promise.all([approve(v2), approve(v2)]);
  expect(responses.map(res => res.status).sort()).toEqual([200, 409]);
  expect(responses.find(res => res.status === 200).body.data.warnings).toBeUndefined();
  await api('seller', 'get', media(v1.approvedAssetId)).expect(403);
  for (const id of [v2.approvedAssetId, v2.mockup]) {
    await api('seller', 'get', media(id)).expect(200);
    await api('peer', 'get', media(id)).expect(403);
    await request(app).get('/api/media/public/assets/' + id + '/download').expect(403);
  }
  const scores = await get('artist', '/work-scores?taskType=IDEA');
  expect(scores.items).toHaveLength(1);
  expect(scores.items[0]).toMatchObject({ shopId: null, workerId: accounts.artist, finalPoints: 2, sourceUnitId: v2.submissionId });
  expect((await get('artist', '/work-scores/' + scores.items[0].id)).finalPoints).toBe(2);
  expect((await get('artist', '/work-scores/summary')).totalPoints).toBe(2);
  expect((await get('artist', '/work-scores?workerId=' + accounts.colleague)).items).toHaveLength(0);
  expect((await get('lead', '/work-scores/summary')).totalPoints).toBe(2);
  expect((await get('colleague', '/work-scores/summary')).totalPoints).toBe(0);
  await expect(backfillWorkScores({ designTaskId: first.id, dryRun: false })).resolves.toMatchObject({ skipped: 1 });
  expect(await WorkScore.countDocuments()).toBe(1);
  for (const name of ['listings', 'internaltemplates', 'productiontasks', 'vendorsubmissions', 'fulfillmentplans']) {
    expect(await mongoose.connection.db.collection(name).countDocuments()).toBe(0);
  }
});

test('approval survives a score outage, and losing design membership revokes access to the file', async () => {
  const task = (await api('seller', 'post', '/design/tasks').send({ ...brief, requestedOutputs: ['PNG'] }).expect(201)).body.data;
  const url = '/design/tasks/' + task.id;
  const step = async (name, action, revision, payload = {}) =>
    (await api(name, 'patch', url + '/' + action).send({ revision, ...payload }).expect(200)).body.data;
  await step('lead', 'assign', 0, { assignedDesignerId: accounts.artist });
  await step('artist', 'start', 1);
  const assetId = await upload('artist', task.id);
  const submission = await step('artist', 'submit', 2, { outputs: [{ kind: 'PNG', assetId }] });
  const scoring = jest.spyOn(require('../../src/modules/workScore/public'), 'recordDesignSubmissionScore')
    .mockRejectedValueOnce(new Error('simulated score outage'));
  try {
    const approved = await step('qc', 'approve', 3, { submissionId: submission.latestSubmission.id, approvedAssetId: assetId });
    expect(approved).toMatchObject({ status: 'APPROVED', warnings: [{ code: 'SCORE_CREATION_FAILED' }] });
  } finally {
    scoring.mockRestore();
  }
  const options = { designTaskId: task.id };
  await expect(backfillWorkScores(options)).resolves.toMatchObject({ eligible: 1, created: 0 });
  expect(await WorkScore.countDocuments({ sourceTaskId: task.id })).toBe(0);
  await expect(backfillWorkScores({ ...options, dryRun: false })).resolves.toMatchObject({ created: 1, failed: 0 });
  await expect(backfillWorkScores({ ...options, dryRun: false })).resolves.toMatchObject({ skipped: 1 });
  expect(await WorkScore.countDocuments({ sourceTaskId: task.id })).toBe(1);

  const media = '/media/assets/' + assetId + '/download';
  await api('artist', 'get', media).expect(200);
  const member = { teamId: brief.designTeamId, accountId: accounts.artist };
  await Membership.updateOne(member, { status: 'inactive' });
  try {
    await api('artist', 'get', url).expect(403);
    await api('artist', 'get', media).expect(403);
    await api('seller', 'get', media).expect(200);
  } finally {
    await Membership.updateOne(member, { status: 'active' });
  }
});
