const original = process.env;

function database(env) {
  process.env = { ...original, NODE_ENV: 'production', JWT_ACCESS_SECRET: 'test', CORS_ORIGIN: 'http://localhost', ...env };
  jest.resetModules();
  return require('../../src/config').database;
}

afterEach(() => { process.env = original; });

test.each([
  ['api', 20, 120000], ['worker', 20, 120000], ['scheduler', 10, 60000], ['combined', 20, 120000],
])('%s production defaults', (role, maxPoolSize, maxIdleTimeMS) => {
  expect(database({ RUNTIME_ROLE: role })).toMatchObject({ maxPoolSize, maxIdleTimeMS, poolMetricsEnabled: true });
});

test('local defaults and per-process overrides work with a production environment', () => {
  expect(database({ NODE_ENV: 'development' })).toMatchObject({ maxPoolSize: 5, maxIdleTimeMS: 60000 });
  expect(database({
    MONGODB_MAX_POOL_SIZE: '5', MONGODB_MAX_IDLE_TIME_MS: '0', MONGODB_POOL_METRICS_ENABLED: 'false',
  })).toMatchObject({ maxPoolSize: 5, maxIdleTimeMS: 0, poolMetricsEnabled: false });
});

test.each([
  ['MONGODB_MAX_POOL_SIZE', '0'], ['MONGODB_MAX_POOL_SIZE', '1.5'],
  ['MONGODB_MAX_IDLE_TIME_MS', '-1'], ['MONGODB_POOL_METRICS_ENABLED', 'maybe'],
])('rejects invalid %s=%s', (key, value) => {
  expect(() => database({ [key]: value })).toThrow(key);
});
