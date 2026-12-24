const original = process.env;

function database(env) {
  process.env = { ...original, NODE_ENV: 'production', JWT_ACCESS_SECRET: 'test', CORS_ORIGIN: 'http://localhost', ...env };
  jest.resetModules();
  return require('../../src/config').database;
}

afterEach(() => { process.env = original; });

test.each([
  ['api', 1, 20, 300000], ['worker', 0, 20, 120000],
  ['scheduler', 0, 10, 60000], ['combined', 0, 20, 120000],
])('%s production defaults', (role, minPoolSize, maxPoolSize, maxIdleTimeMS) => {
  expect(database({ RUNTIME_ROLE: role })).toMatchObject({
    minPoolSize, maxPoolSize, maxIdleTimeMS, poolMetricsEnabled: true,
  });
});

test.each(['development', 'test'])('%s API does not keep production connections warm', (env) => {
  expect(database({ NODE_ENV: env, RUNTIME_ROLE: 'api' })).toMatchObject({
    minPoolSize: 0, maxIdleTimeMS: env === 'development' ? 60000 : 120000,
  });
});

test.each([
  ['api', 0, 8, 0], ['worker', 2, 6, 45000], ['scheduler', 1, 4, 30000], ['combined', 0, 7, 90000],
])('%s uses only its own overrides before shared settings', (role, minPoolSize, maxPoolSize, maxIdleTimeMS) => {
  expect(database({
    RUNTIME_ROLE: role, MONGODB_MAX_POOL_SIZE: '7', MONGODB_MAX_IDLE_TIME_MS: '90000',
    MONGODB_API_MIN_POOL_SIZE: '0', MONGODB_API_MAX_POOL_SIZE: '8', MONGODB_API_MAX_IDLE_TIME_MS: '0',
    MONGODB_WORKER_MIN_POOL_SIZE: '2', MONGODB_WORKER_MAX_POOL_SIZE: '6', MONGODB_WORKER_MAX_IDLE_TIME_MS: '45000',
    MONGODB_SCHEDULER_MIN_POOL_SIZE: '1', MONGODB_SCHEDULER_MAX_POOL_SIZE: '4', MONGODB_SCHEDULER_MAX_IDLE_TIME_MS: '30000',
  })).toMatchObject({ minPoolSize, maxPoolSize, maxIdleTimeMS });
});

test('rejects a minimum exceeding the effective role or shared maximum', () => {
  const env = { RUNTIME_ROLE: 'api', MONGODB_API_MIN_POOL_SIZE: '4' };
  expect(() => database({ ...env, MONGODB_API_MAX_POOL_SIZE: '3' })).toThrow('MONGODB_API_MIN_POOL_SIZE');
  expect(() => database({ ...env, MONGODB_MAX_POOL_SIZE: '3' })).toThrow('MONGODB_API_MIN_POOL_SIZE');
});

test('local defaults and per-process overrides work with a production environment', () => {
  expect(database({ NODE_ENV: 'development' })).toMatchObject({ maxPoolSize: 5, maxIdleTimeMS: 60000 });
  expect(database({
    MONGODB_MAX_POOL_SIZE: '5', MONGODB_MAX_IDLE_TIME_MS: '0', MONGODB_POOL_METRICS_ENABLED: 'false',
  })).toMatchObject({ maxPoolSize: 5, maxIdleTimeMS: 0, poolMetricsEnabled: false });
});

test.each([
  ['MONGODB_API_MIN_POOL_SIZE', '-1'], ['MONGODB_WORKER_MIN_POOL_SIZE', '0.5'],
  ['MONGODB_SCHEDULER_MAX_POOL_SIZE', '0'], ['MONGODB_API_MAX_IDLE_TIME_MS', '-1'],
  ['MONGODB_MAX_POOL_SIZE', '0'], ['MONGODB_MAX_POOL_SIZE', '1.5'],
  ['MONGODB_MAX_IDLE_TIME_MS', '-1'], ['MONGODB_POOL_METRICS_ENABLED', 'maybe'],
])('rejects invalid %s=%s', (key, value) => {
  expect(() => database({ [key]: value })).toThrow(key);
});
