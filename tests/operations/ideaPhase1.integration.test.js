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
const Notification = require('../../src/modules/notification/models/notification.model');
const DesignTask = require('../../src/modules/design/models/designTask.model');
const WorkScore = require('../../src/modules/workScore/models/workScore.model');

jest.setTimeout(90000);
const app = createApp();
const accounts = {};
const tokens = {};
const queue = '?taskType=IDEA';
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
  brief = { taskType: 'IDEA', brief: 'Vintage bass on a coffee mug' };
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

const get = async (name, url) => (await api(name, 'get', url).expect(200)).body.data;
const media = id => '/media/assets/' + id + '/download';
const submit = (name, task, ...ids) => api(name, 'patch', '/design/tasks/' + task.id + '/submit')
  .send({ revision: task.revision, outputs: ids.map(assetId => ({ assetId, kind: 'PNG' })) });

async function start(task) {
  const url = '/design/tasks/' + task.id;
  const assigned = await api('lead', 'patch', url + '/assign')
    .send({ revision: task.revision, assignedDesignerId: accounts.artist }).expect(200);
  return (await api('artist', 'patch', url + '/start')
    .send({ revision: assigned.body.data.revision }).expect(200)).body.data;
}

async function approve(task) {
  return api('seller', 'patch', '/design/tasks/' + task.id + '/approve')
    .send({ revision: task.revision, submissionId: task.latestSubmission.id,
      approvedAssetId: task.latestSubmission.outputs[0].assetId }).expect(200);
}

test('leader assignment, designer submission and seller review complete the request with one score and a private delivery', async () => {
  const options = await get('seller', '/design/tasks/idea-options');
  expect(options).toMatchObject({ canCreate: true, ownerTeams: [{ name: 'SALES' }], designTeams: [{ name: 'DESIGN' }] });
  const task = (await api('seller', 'post', '/design/tasks').send(brief).expect(201)).body.data;
  const url = '/design/tasks/' + task.id;
  expect(task).toMatchObject({ status: 'REQUESTED', revision: 0, shopId: null, listingId: null,
    requestedByAccountId: accounts.seller, ownerTeamId: options.ownerTeams[0].id, designTeamId: options.designTeams[0].id });
  expect((await get('manager', '/design/tasks/summary' + queue)).total).toBe(1);
  expect((await get('peer', '/design/tasks/summary' + queue)).total).toBe(0);
  await api('peer', 'get', url).expect(403);
  for (const name of ['artist', 'colleague']) {
    const list = await get(name, '/design/tasks' + queue);
    expect(list.items).toHaveLength(0);
    expect((await get(name, '/design/tasks/summary' + queue)).total).toBe(0);
  }
  const started = await start(task);
  expect(started.allowedActions).toContain('SUBMIT');
  const first = await upload('artist', task.id);
  const second = await upload('artist', task.id);
  await api('seller', 'get', media(first)).expect(403);
  await submit('colleague', task, first).expect(403);
  await submit('seller', started, first).expect(403);
  const results = await Promise.all([submit('artist', started, first, second), submit('artist', started, first, second)]);
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  const pending = await get('seller', url);
  expect(pending.status).toBe('SUBMITTED');
  await approve(pending);
  const done = await get('seller', url);
  expect(done).toMatchObject({ revision: 4, status: 'APPROVED', assignedDesignerId: accounts.artist,
    allowedActions: ['DOWNLOAD_APPROVED'], approvedAssetId: first });
  expect(done.latestSubmission.outputs.map(o => o.assetId)).toEqual([first, second]);
  expect(done.history.map(entry => entry.action)).toEqual(['CREATE', 'ASSIGN', 'START', 'SUBMIT', 'APPROVE']);
  expect(await Notification.countDocuments({ recipientAccountId: accounts.seller, 'relatedResource.id': task.id })).toBe(1);
  await api('colleague', 'get', url).expect(403);
  for (const id of [first, second]) {
    expect((await api('seller', 'get', media(id)).expect(200)).body).toEqual(png);
    await api('manager', 'get', media(id)).expect(200);
    await api('peer', 'get', media(id)).expect(403);
    await api('colleague', 'get', media(id)).expect(403);
    await request(app).get('/api/media/public/assets/' + id + '/download').expect(403);
  }
  const scores = await get('artist', '/work-scores?taskType=IDEA');
  expect(scores.items).toHaveLength(1);
  expect(scores.items[0]).toMatchObject({ shopId: null, workerId: accounts.artist, finalPoints: 2,
    sourceUnitId: done.latestSubmission.id });
  expect((await get('artist', '/work-scores/' + scores.items[0].id)).finalPoints).toBe(2);
  expect((await get('artist', '/work-scores/summary')).totalPoints).toBe(2);
  expect((await get('artist', '/work-scores?workerId=' + accounts.colleague)).items).toHaveLength(0);
  expect((await get('lead', '/work-scores/summary')).totalPoints).toBe(2);
  expect((await get('colleague', '/work-scores/summary')).totalPoints).toBe(0);
  await expect(backfillWorkScores({ designTaskId: task.id, dryRun: false })).resolves.toMatchObject({ skipped: 1 });
  expect(await WorkScore.countDocuments()).toBe(1);
  for (const name of ['listings', 'internaltemplates', 'productiontasks', 'vendorsubmissions', 'fulfillmentplans']) {
    expect(await mongoose.connection.db.collection(name).countDocuments()).toBe(0);
  }
});

test('only the receiving team can see a pending reference and a stale upload cannot finish an edited or cancelled brief', async () => {
  const reference = await upload('seller');
  const create = name => api(name, 'post', '/design/tasks').send({ ...brief, referenceAssetIds: [reference] });
  await create('peer').expect(403);
  const task = (await create('seller').expect(201)).body.data;
  const url = '/design/tasks/' + task.id;
  await api('peer', 'get', media(reference)).expect(403);
  await api('artist', 'get', media(reference)).expect(403);
  await api('lead', 'get', media(reference)).expect(200);
  const edited = (await api('seller', 'patch', url).send({ revision: 0, brief: 'Change the fish to a trout' }).expect(200)).body.data;
  const started = await start(edited);
  await api('artist', 'get', media(reference)).expect(200);
  const output = await upload('artist', task.id);
  await submit('artist', task, output).expect(409);
  await api('lead', 'patch', url + '/cancel').send({ revision: started.revision, cancelReason: 'Withdrawn' }).expect(200);
  await submit('artist', started, output).expect(409);
  await api('colleague', 'get', media(reference)).expect(403);
  await api('seller', 'get', media(output)).expect(403);
  expect(await WorkScore.countDocuments({ sourceTaskId: task.id })).toBe(0);
});

test('completion survives a score outage and losing membership revokes file access', async () => {
  const task = (await api('seller', 'post', '/design/tasks').send(brief).expect(201)).body.data;
  const url = '/design/tasks/' + task.id;
  const started = await start(task);
  const assetId = await upload('artist', task.id);
  const scoring = jest.spyOn(require('../../src/modules/workScore/public'), 'recordDesignSubmissionScore')
    .mockRejectedValueOnce(new Error('simulated score outage'));
  try {
    const pending = await submit('artist', started, assetId).expect(200);
    const result = await approve(pending.body.data);
    expect(result.body.data).toMatchObject({ status: 'APPROVED', warnings: [{ code: 'SCORE_CREATION_FAILED' }] });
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
  const member = { teamId: task.designTeamId, accountId: accounts.artist };
  await Membership.updateOne(member, { status: 'inactive' });
  try {
    await api('artist', 'get', url).expect(403);
    await api('artist', 'get', media).expect(403);
    await api('seller', 'get', media).expect(200);
  } finally {
    await Membership.updateOne(member, { status: 'active' });
  }
});
