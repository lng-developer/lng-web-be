const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../src/shared/utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../../src/modules/auth/middlewares/authenticate', () => (req, res, next) => {
  req.auth = JSON.parse(req.headers['x-auth']);
  next();
});
jest.mock('../../src/modules/organization/public', () => ({
  listAccountOrganizationSummaries: jest.fn(), listDesignTeams: jest.fn(),
  listTeamsByIds: jest.fn(), listTeamMemberAccess: jest.fn(), listTeamMembers: jest.fn(),
}));
jest.mock('../../src/modules/catalog/public', () => ({
  getProductTypeGroupById: jest.fn(), setListingPsdTemplateAsset: jest.fn(),
}));
jest.mock('../../src/modules/hr/public', () => ({
  listAssignableProfiles: jest.fn(), listEmployeeProfilesByAccountIds: jest.fn(),
}));
jest.mock('../../src/modules/media/public', () => ({
  getAssetsByIds: jest.fn(), assertIdeaAssetReady: jest.fn(), storeUploadedFile: jest.fn(),
}));
jest.mock('../../src/modules/workScore/public', () => ({ recordDesignSubmissionScore: jest.fn() }));
jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../src/modules/notification/public', () => ({ notify: jest.fn() }));
jest.mock('../../src/modules/production/public', () => ({ listPsdBlockedTasksByListings: async () => [] }));

const auth = require('../../src/modules/auth/public');
const organization = require('../../src/modules/organization/public');
const hr = require('../../src/modules/hr/public');
const catalog = require('../../src/modules/catalog/public');
const media = require('../../src/modules/media/public');
const router = require('../../src/modules/design/routes');
const DesignTask = require('../../src/modules/design/models/designTask.model');

const id = () => String(new mongoose.Types.ObjectId());
const ownerTeamId = id();
const designTeamId = id();
const productTypeGroupId = id();
const team = (scopeId, ...permissions) => ({ scopeType: 'team', scopeId, permissions });
const actor = (...scopes) => ({ accountId: id(), scopes });
const seller = actor(team(ownerTeamId, 'DESIGN:IDEA_REQUEST'));
const other = actor(team(ownerTeamId, 'DESIGN:IDEA_REQUEST'));
const salesLead = actor(team(ownerTeamId, 'DESIGN:IDEA_TEAM_READ'));
const designer = actor(team(designTeamId, 'DESIGN:SELF_ASSIGN', 'DESIGN:WORK', 'DESIGN:READ'));
const colleague = actor(team(designTeamId, 'DESIGN:WORK', 'DESIGN:READ'));
const lead = actor(team(designTeamId, 'DESIGN:WRITE', 'DESIGN:ASSIGN', 'DESIGN:CANCEL', 'DESIGN:REVIEW'));
const qc = actor(team(designTeamId, 'DESIGN:REVIEW'));
const brief = { taskType: 'IDEA', ownerTeamId, designTeamId, productTypeGroupId, title: 'Fishing Dad',
  brief: 'Vintage bass', requestedOutputs: ['PNG', 'MOCKUP'], referenceLink: 'https://example.com/image' };
const queue = '?taskType=IDEA';
const app = express();
app.use(express.json());
app.use(router);
app.use(require('../../src/middlewares/errorHandler'));
const api = (actor, method, url, payload) => request(app)[method](url).set('x-auth', JSON.stringify(actor)).send(payload);
let db;
beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri(), { dbName: 'idea_contract_test' });
  await DesignTask.init();
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });
beforeEach(async () => {
  if (mongoose.connection.name !== 'idea_contract_test') throw new Error('Unexpected database');
  await DesignTask.deleteMany({});
  jest.clearAllMocks();
  const sales = { id: ownerTeamId, name: 'Sales', status: 'active' };
  const design = { id: designTeamId, name: 'Design', status: 'active' };
  organization.listAccountOrganizationSummaries.mockImplementation(async ([accountId]) => [
    { team: [designer.accountId, colleague.accountId].includes(accountId) ? design : sales },
  ]);
  organization.listDesignTeams.mockResolvedValue([design]);
  organization.listTeamsByIds.mockResolvedValue([sales, design]);
  organization.listTeamMemberAccess.mockResolvedValue([{ accountId: designer.accountId }]);
  catalog.getProductTypeGroupById.mockResolvedValue({ name: 'Tee', status: 'ACTIVE' });
  hr.listEmployeeProfilesByAccountIds.mockImplementation(async ids => ids.map(accountId => ({ accountId, fullName: accountId })));
  hr.listAssignableProfiles.mockResolvedValue([{ accountId: designer.accountId, fullName: 'Designer' }]);
  jest.spyOn(auth, 'filterAssignableAccountIds').mockImplementation(async ids => ids.filter(value => value === designer.accountId));
  media.getAssetsByIds.mockImplementation(async ids => ids.map(assetId => ({ id: assetId, originalFilename: 'image.png' })));
});

module.exports = { id, seller, other, salesLead, designer, colleague, lead, qc, brief, queue, api, DesignTask, catalog, media };
