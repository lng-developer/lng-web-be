const express = require('express');
const request = require('supertest');
const auth = require('../../../src/modules/auth/public');
const repository = require('../../../src/modules/integration/extensionCommand/repositories/extensionCommand.repository');

const agentId = '507f1f77bcf86cd799439013';
const shopId = '507f1f77bcf86cd799439014';
const app = express();
let context;
jest.spyOn(auth, 'authenticate').mockImplementation((req, res, next) => { req.auth = context; next(); });
app.use(express.json());
app.use('/extension-commands', require('../../../src/modules/integration/extensionCommand/routes/extensionCommand.routes'));
app.use((error, req, res, next) => res.sendStatus(error.statusCode || 500));
afterAll(() => jest.restoreAllMocks());

test('the client switch uses the stored shop, validates the body and never accepts an extension token', async () => {
  const agent = { _id: agentId, shopId, clientId: 'client', extensionTokenId: 'hidden' };
  jest.spyOn(repository, 'findAgentById').mockResolvedValue(agent);
  const update = jest.spyOn(repository, 'setAgentPaused').mockResolvedValue({ ...agent, paused: true });
  const set = (paused) => request(app).patch('/extension-commands/management-agents/' + agentId + '/pause')
    .send({ paused, shopId: 'other' });
  context = { permissions: ['ORDERS:READ'] };
  await set(true).expect(403);
  context = { scopes: [{ scopeType: 'shop', scopeId: 'other', permissions: ['ORDERS:WRITE'] }] };
  await set(true).expect(403);
  context = { tokenType: 'EXTENSION', permissions: ['ORDERS:WRITE'] };
  await set(true).expect(403);
  context = { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] };
  await set('false').expect(400);
  expect(update).not.toHaveBeenCalled();
  const result = await set(true).expect(200);
  expect(update).toHaveBeenCalledWith(agentId, shopId, true);
  expect(result.body.data).toMatchObject({ id: agentId, paused: true, shopId });
  expect(result.body.data).not.toHaveProperty('extensionTokenId');
});
