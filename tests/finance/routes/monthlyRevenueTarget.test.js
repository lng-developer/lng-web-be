const express = require('express');
const request = require('supertest');
const router = require('../../../src/modules/finance/routes');
const errorHandler = require('../../../src/middlewares/errorHandler');
const repository = require('../../../src/modules/finance/repositories/monthlyRevenueTarget.repository');

jest.mock('../../../src/modules/auth/public', () => ({
  ...jest.requireActual('../../../src/modules/auth/public'),
  authenticate(req, res, next) {
    req.auth = JSON.parse(req.get('X-Test-Auth') || '{}');
    next();
  },
}));
jest.mock('../../../src/modules/finance/repositories/monthlyRevenueTarget.repository', () => ({
  findByMonth: jest.fn(),
  upsert: jest.fn(),
}));

const app = express();
app.use(express.json(), router, errorHandler);
const path = '/monthly-revenue-targets/2026-12';
const reportReader = { permissions: ['REPORTS:READ'] };
const admin = { ...reportReader, roles: ['ADMIN'] };
const financeOperator = {
  roles: ['FINANCE_OPERATOR'],
  permissions: ['REPORTS:READ', 'FINANCE:WRITE'],
};
const auth = (context) => JSON.stringify(context);

beforeEach(() => jest.resetAllMocks());

test('action grants separate global target reads and updates from admin role and REPORTS:READ', async () => {
  const actor = (permissions, roles = []) => auth({
    actionRbac: true, permissions: ['REPORTS:READ'], actionGrants: { permissions, roles },
  });
  const reader = actor(['REVENUE_TARGETS:READ'], ['ADMIN']);
  const editor = actor(['REVENUE_TARGETS:UPDATE']);
  const both = actor(['REVENUE_TARGETS:READ', 'REVENUE_TARGETS:UPDATE']);
  repository.findByMonth.mockResolvedValue(null);
  repository.upsert.mockResolvedValue({ _id: '2026-12', targetAmount: 3000 });
  expect((await request(app).get(path).set('X-Test-Auth', reader)).body.data.canEdit).toBe(false);
  expect((await request(app).get(path).set('X-Test-Auth', both)).body.data.canEdit).toBe(true);
  expect((await request(app).put(path).set('X-Test-Auth', reader).send({ targetAmount: 3000 })).status).toBe(403);
  expect((await request(app).get(path).set('X-Test-Auth', editor)).status).toBe(403);
  expect((await request(app).put(path).set('X-Test-Auth', editor).send({ targetAmount: 3000 })).status).toBe(200);
  expect(repository.upsert).toHaveBeenCalledTimes(1);
});

test('returns an unset target as null for the requested month', async () => {
  repository.findByMonth.mockResolvedValue(null);
  const response = await request(app).get(path).set('X-Test-Auth', auth(reportReader));
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({ month: '2026-12', targetAmount: null, canEdit: false });
});

test.each(['ADMIN', 'SUPER_ADMIN'])('allows %s to save a target in USD cents', async (role) => {
  const editor = { ...reportReader, roles: [role] };
  repository.findByMonth.mockResolvedValue(null);
  const existing = await request(app).get(path).set('X-Test-Auth', auth(editor));
  expect(existing.status).toBe(200);
  expect(existing.body.data.canEdit).toBe(true);
  repository.upsert.mockResolvedValue({ _id: '2026-12', targetAmount: 5000125 });
  const response = await request(app).put(path).set('X-Test-Auth', auth(editor))
    .send({ targetAmount: 5000125 });
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({ month: '2026-12', targetAmount: 5000125, canEdit: true });
  expect(repository.upsert).toHaveBeenCalledWith('2026-12', 5000125);
});

test('allows finance operators to read the target but rejects their write requests', async () => {
  repository.findByMonth.mockResolvedValue({ _id: '2026-12', targetAmount: 5000125 });
  const response = await request(app).get(path).set('X-Test-Auth', auth(financeOperator));
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({ month: '2026-12', targetAmount: 5000125, canEdit: false });
  expect((await request(app).put(path).set('X-Test-Auth', auth(financeOperator))
    .send({ targetAmount: 5000000 })).status).toBe(403);
  expect(repository.upsert).not.toHaveBeenCalled();
});

test('requires global report access to read and a global admin role to save', async () => {
  const scopedEditor = { ...reportReader, scopes: [{ scopeType: 'shop', roles: ['ADMIN'] }] };
  const scopedReader = { scopes: [{ scopeType: 'shop', permissions: ['REPORTS:READ'] }] };
  expect((await request(app).get(path).set('X-Test-Auth', auth(scopedReader))).status).toBe(403);
  expect((await request(app).put(path).set('X-Test-Auth', auth(scopedEditor))
    .send({ targetAmount: 5000000 })).status).toBe(403);
  expect(repository.findByMonth).not.toHaveBeenCalled();
  expect(repository.upsert).not.toHaveBeenCalled();
});

test('rejects invalid months and nonpositive or fractional minor units', async () => {
  expect((await request(app).get('/monthly-revenue-targets/2026-13')
    .set('X-Test-Auth', auth(reportReader))).status).toBe(400);
  expect((await request(app).put(path).set('X-Test-Auth', auth(admin))).status).toBe(400);
  for (const targetAmount of [0, -1, 1.5]) {
    expect((await request(app).put(path).set('X-Test-Auth', auth(admin))
      .send({ targetAmount })).status).toBe(400);
  }
  expect(repository.upsert).not.toHaveBeenCalled();
});
