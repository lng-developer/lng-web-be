const { checkDependencies, verifyProcesses } = require('../../tools/scripts/deploy/production-health');

function services() {
  return {
    db: { command: jest.fn().mockResolvedValue({ ok: 1 }) },
    redis: {
      ping: jest.fn().mockResolvedValue('PONG'),
      time: jest.fn().mockResolvedValue(['123', '456000']),
      scan: jest.fn().mockResolvedValue(['0', ['bull:import:events']]),
      call: jest.fn().mockResolvedValue('ok'),
    },
  };
}

test('checks a real ping response and inspects only new queue events with read-only Redis commands', async () => {
  const { db, redis } = services();
  expect(await checkDependencies(db, redis, '120000')).toBe('123456');
  expect(db.command).toHaveBeenCalledWith({ ping: 1 });
  expect(redis.call).toHaveBeenCalledWith('EVAL_RO', expect.any(String), 2,
    'bull:import:events', 'bull:import:active', '120000', 'bull:import:');
});

test.each(['mongo', 'redis', 'stalled', 'lockless', 'overflow'])('fails closed on %s', async (problem) => {
  const { db, redis } = services();
  if (problem === 'mongo') db.command.mockResolvedValue({ ok: 0 });
  else if (problem === 'redis') redis.ping.mockResolvedValue('unexpected');
  else redis.call.mockResolvedValue(problem);
  await expect(checkDependencies(db, redis, '120000')).rejects.toThrow();
});

test('checks later pages without replaying the last event and bounds continuous traffic', async () => {
  const { db, redis } = services();
  redis.call.mockResolvedValueOnce('(122000-0').mockResolvedValueOnce('stalled');
  await expect(checkDependencies(db, redis, '120000')).rejects.toThrow('BullMQ');
  expect(redis.call.mock.calls[1][5]).toBe('(122000-0');
  redis.call.mockReset().mockResolvedValue('(122001-0');
  await expect(checkDependencies(db, redis, '120000')).rejects.toThrow('BullMQ');
  expect(redis.call).toHaveBeenCalledTimes(40);
});

function topology() {
  return ['api', 'worker', 'scheduler'].map((role, index) => ({
    name: 'lng-web-be-' + (role === 'api' ? 'blue' : role),
    pid: 10 + index,
    pm2_env: {
      pm_cwd: '/release', status: 'online', RUNTIME_ROLE: role, LNG_RELEASE_SLOT: 'blue', restart_time: 0,
    },
  }));
}

test('requires one stable process per role on the candidate release', () => {
  const verify = apps => verifyProcesses(apps, '/release', 'blue', 'lng-web-be-green', [10, 11, 12]);
  const apps = topology();
  const standby = { name: 'lng-web-be-green', pm2_env: { RUNTIME_ROLE: 'api' } };
  expect(() => verify([...apps, standby])).not.toThrow();
  expect(() => verify([...apps, standby, standby])).toThrow();
  expect(() => verify([...apps, { ...standby, pm2_env: { RUNTIME_ROLE: 'worker' } }])).toThrow();
  expect(() => verifyProcesses([...apps, { name: 'lng-web-be', pm2_env: { RUNTIME_ROLE: 'combined' } }],
    '/release', 'blue', 'lng-web-be', [10, 11, 12])).toThrow();
  expect(() => verify([...apps, apps[1]])).toThrow();
  expect(() => verify(apps.slice(0, 2))).toThrow();
  for (const change of [{ pm_cwd: '/old' }, { restart_time: 1 }, { LNG_RELEASE_SLOT: 'green' },
    { status: 'stopped' }, { RUNTIME_ROLE: 'worker' }]) {
    const changed = topology();
    Object.assign(changed[2].pm2_env, change);
    expect(() => verify(changed)).toThrow();
  }
  apps[1].pid = 42;
  expect(() => verify(apps)).toThrow();
});
