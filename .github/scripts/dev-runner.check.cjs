const { test } = require('node:test');
const assert = require('node:assert/strict');
const shouldDeploy = require('./dev-runner.cjs');

const runner = {
  name: 'test-dev',
  status: 'online',
  busy: false,
  labels: ['self-hosted', 'Linux', 'X64'].map((name) => ({ name })),
};
const check = (entries, enabled = 'auto') =>
  shouldDeploy({
    enabled,
    name: 'test-dev',
    repo: { owner: 'org', repo: 'repo' },
    github: { rest: { actions: { listSelfHostedRunnersForRepo: 'list' } }, paginate: async () => entries },
  });

test('explicit dev controls do not require runner inventory access', async () => {
  assert.equal(await shouldDeploy({ enabled: 'false' }), false);
  assert.equal(await shouldDeploy({ enabled: 'true' }), true);
  await assert.rejects(shouldDeploy({ enabled: 'disabled' }), /DEV_ENABLED/);
});
test('auto waits for a busy runner, skips only a confirmed offline runner', async () => {
  assert.equal(await check([runner], ''), true);
  assert.equal(await check([{ ...runner, busy: true }]), true);
  assert.equal(await check([{ ...runner, status: 'offline' }]), false);
});
test('missing, unexpected, ambiguous or inaccessible runner status blocks deployment', async () => {
  for (const entries of [
    [],
    [runner, runner],
    [{ ...runner, name: 'other' }],
    [{ ...runner, labels: [] }],
    [{ ...runner, status: 'unknown' }],
  ]) {
    await assert.rejects(check(entries), /runner/);
  }
  await assert.rejects(check(Promise.reject(new Error('denied'))), /denied/);
});
