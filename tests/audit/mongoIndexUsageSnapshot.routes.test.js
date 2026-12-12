process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/lng_web_be_test';

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../src/modules/audit/services/auditEvent.service');
jest.mock('../../src/shared/utils/logger', () => ({ warn: jest.fn(), error: jest.fn() }));
jest.mock('../../src/modules/auth/public', () => {
  const AppError = require('../../src/shared/errors/appError');
  return {
    authenticate: (req, res, next) => {
      const context = req.headers['x-auth-context'];
      if (!context) return next(new AppError('Authentication required', 401, true, 'AUTHENTICATION_ERROR'));
      req.auth = JSON.parse(context);
      return next();
    },
    authorizePermissions: (...permissions) => (req, res, next) => {
      const granted = req.auth.permissions || [];
      if (permissions.every((permission) => granted.includes(permission))) return next();
      return next(new AppError('Forbidden', 403, true, 'AUTHORIZATION_ERROR'));
    },
    authorizeAnyPermission: () => (req, res, next) => next(),
  };
});

const router = require('../../src/modules/audit/routes');
const service = require('../../src/modules/audit/services/mongoIndexUsageSnapshot.service');
const repository = require('../../src/modules/audit/repositories/mongoIndexUsageSnapshot.repository');
const Snapshot = require('../../src/modules/audit/models/mongoIndexUsageSnapshot.model');
const errorHandler = require('../../src/middlewares/errorHandler');

function createServer() {
  const app = express(); app.use(router); app.use(errorHandler); return http.createServer(app);
}

function request(server, path, authContext) {
  return new Promise((resolve, reject) => {
    server.listen(0, () => {
      const req = http.request({ port: server.address().port, path, headers: authContext ? { 'X-Auth-Context': JSON.stringify(authContext) } : {} }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => server.close(() => resolve({ statusCode: res.statusCode, body: body ? JSON.parse(body) : null })));
      });
      req.on('error', (error) => server.close(() => reject(error))); req.end();
    });
  });
}

afterEach(() => jest.restoreAllMocks());

test('GET /mongo-index-usage-snapshots exposes bounded history only to global audit readers', async () => {
  jest.spyOn(service, 'listRecent').mockResolvedValue([{ capturedOn: '2026-08-25', collections: [] }]);

  const anonymous = await request(createServer(), '/mongo-index-usage-snapshots');
  const scoped = await request(createServer(), '/mongo-index-usage-snapshots', {
    permissions: [], scopes: [{ permissions: ['AUDIT:READ'] }],
  });
  const allowed = await request(createServer(), '/mongo-index-usage-snapshots?limit=7', { permissions: ['AUDIT:READ'] });
  const invalid = await request(createServer(), '/mongo-index-usage-snapshots?limit=31', { permissions: ['AUDIT:READ'] });

  expect(anonymous.statusCode).toBe(401);
  expect(scoped.statusCode).toBe(403);
  expect(allowed).toMatchObject({ statusCode: 200, body: { success: true, data: [{ capturedOn: '2026-08-25', collections: [] }] } });
  expect(service.listRecent).toHaveBeenCalledWith({ limit: 7 });
  expect(invalid.statusCode).toBe(400);
});

test('Monitoring reads all 30 days after daily writes, mixed backfill and rollback', async () => {
  const mongo = await MongoMemoryServer.create();
  const env = { ...process.env, MONGO_INDEX_USAGE_PACKED_WRITE: 'false', MONGO_PAGE_READ_STRATEGY: '' };
  jest.replaceProperty(process, 'env', env);
  try {
    await mongoose.connect(mongo.getUri('lng_web_be_develop'), { monitorCommands: true });
    await Snapshot.init();
    const snapshots = Array.from({ length: 30 }, (_, day) => {
      const capturedAt = new Date(Date.UTC(2026, 10, day + 1));
      return {
        capturedOn: capturedAt.toISOString().slice(0, 10), capturedAt, database: 'lng_web_be_develop',
        totals: { dataBytes: 228000, storageBytes: 60000, indexBytes: 30000, collections: 60, indexes: 60 },
        collections: Array.from({ length: 60 }, (_, index) => ({
          name: `collection${index}`, documentCount: 70, dataBytes: 3800, storageBytes: 1000, indexBytes: 500, indexCount: 1,
          usageAvailable: day !== 2,
          indexes: [{ name: 'shopId_1_createdAt_-1', key: { shopId: 1, createdAt: -1 }, operations: [0, 17, null, 0][day % 4] }],
          findings: [{ indexName: 'shopId_1_createdAt_-1', classification: 'COVERED', coveredBy: 'compound_1', reason: 'compatible compound left prefix' }],
        })),
      };
    });
    await Snapshot.insertMany(snapshots);
    const read = () => request(createServer(), '/mongo-index-usage-snapshots?limit=30', { permissions: ['AUDIT:READ'] });
    const batches = [];
    const client = mongoose.connection.getClient();
    const monitor = ({ commandName, command }) => {
      if (commandName === 'find' && command.find === Snapshot.collection.name) batches.push(command.filter._id?.$in);
    };
    client.on('commandStarted', monitor);
    const before = await read().finally(() => client.off('commandStarted', monitor));
    expect(batches).toHaveLength(10);
    expect(batches.flat()).toHaveLength(30);
    expect(batches.every(ids => Array.isArray(ids))).toBe(true);
    expect(before.statusCode).toBe(200);
    expect(before.body.data).toHaveLength(30);
    const stats = () => mongoose.connection.db.command({ collStats: Snapshot.collection.name });
    const inline = await stats();

    env.MONGO_INDEX_USAGE_PACKED_WRITE = 'true';
    await repository.upsertDaily(snapshots.at(-1));
    await repository.upsertDaily(snapshots.at(-1));
    const latest = await Snapshot.findOne({ capturedOn: snapshots.at(-1).capturedOn }).lean();
    expect(latest).toHaveProperty('_packedBson');
    expect(latest).not.toHaveProperty('collections');
    expect(await read()).toEqual(before);

    expect(await repository.rewriteHistory({ mode: 'pack' })).toMatchObject({ eligible: 29, written: 0 });
    expect(await repository.rewriteHistory({ mode: 'pack', dryRun: false })).toMatchObject({ eligible: 29, written: 29, conflicts: 0 });
    expect(await repository.rewriteHistory({ mode: 'pack', dryRun: false })).toMatchObject({ eligible: 0, written: 0 });
    expect(await read()).toEqual(before);
    const packed = await stats();
    expect(packed.count).toBe(inline.count);
    expect(packed.size).toBeLessThan(inline.size);

    env.MONGO_INDEX_USAGE_PACKED_WRITE = 'false';
    await repository.upsertDaily(snapshots.at(-1));
    const latestInline = await Snapshot.findOne({ capturedOn: snapshots.at(-1).capturedOn }).lean();
    expect(latestInline).toHaveProperty('collections');
    expect(latestInline).not.toHaveProperty('_packedBson');
    expect(await repository.rewriteHistory({ mode: 'inline', dryRun: false })).toMatchObject({ eligible: 29, written: 29, conflicts: 0 });
    expect(await read()).toEqual(before);
    expect((await stats()).size).toBe(inline.size);

    env.MONGO_INDEX_USAGE_PACKED_WRITE = 'true';
    const nextDay = { ...snapshots.at(-1), capturedOn: '2026-12-01', capturedAt: new Date('2026-12-01') };
    await repository.upsertDaily(nextDay);
    const inserted = await Snapshot.findOne({ capturedOn: nextDay.capturedOn }).lean();
    expect(inserted).toHaveProperty('_packedBson');
    expect(inserted).not.toHaveProperty('collections');
    const recent = await read();
    expect(recent.body.data[0].capturedOn).toBe(nextDay.capturedOn);
    expect(recent.body.data.slice(1)).toEqual(before.body.data.slice(0, 29));
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 30000);
