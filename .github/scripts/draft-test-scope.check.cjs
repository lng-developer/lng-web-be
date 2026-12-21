const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('./draft-test-scope.cjs');

test('targets only ordinary module and test source edits', () => {
  assert.equal(classify([['M', 'src/modules/finance/services/example.js'], ['A', 'tests/finance/example.test.js']]), 'targeted');
});
test('fails closed for deletions, shared code, configuration and unknown files', () => {
  for (const change of [['D', 'src/modules/order/a.js'], ['M', 'src/shared/utils/a.js'], ['M', 'package-lock.json'], ['M', '.github/workflows/develop.yml'], ['M', 'unknown.js']]) {
    assert.equal(classify([change]), 'full');
  }
  assert.equal(classify([]), 'full');
});
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

test('classifies a real committed git diff and fails closed on an invalid base', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-draft-scope-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const run = (base) => execFileSync(process.execPath, [join(__dirname, 'draft-test-scope.cjs'), base], { cwd: dir, encoding: 'utf8' });
  try {
    git('init', '-q'); git('config', 'user.name', 'CI test'); git('config', 'user.email', 'ci@example.invalid');
    mkdirSync(join(dir, 'src', 'modules', 'finance'), { recursive: true });
    writeFileSync(join(dir, 'src', 'modules', 'finance', 'a.js'), 'module.exports = 1;');
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'src', 'modules', 'finance', 'a.js'), 'module.exports = 2;');
    git('add', '.'); git('commit', '-qm', 'change');
    assert.equal(run(base), 'targeted');
    assert.equal(run('invalid'), 'full');
    git('rm', '-q', 'src/modules/finance/a.js'); git('commit', '-qm', 'delete');
    assert.equal(run(base), 'full');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('skips documentation-only changes and targets runtime edits accompanied by generated docs', () => {
  for (const path of ['AGENTS.md', 'README.md', 'CONTRIBUTING.md', '.github/CI.md', '.github/PULL_REQUEST_TEMPLATE.md']) {
    assert.equal(classify([['M', path]]), 'docs');
    assert.equal(classify([['M', path], ['M', 'src/modules/finance/services/example.js']]), 'targeted');
  }
  const docs = ['M', 'docs/api/postman/mapping.postman_collection.json'];
  assert.equal(classify([docs]), 'docs');
  assert.equal(classify([
    ['M', 'tools/api-contract/buildAggregatePostmanCollection.js'],
  ]), 'docs');
  assert.equal(classify([['M', 'tests/tools/api-contract/routeInventory.test.js']]), 'targeted');
  assert.equal(classify([docs, ['M', 'src/modules/mapping/services/mappingRule.service.js']]), 'targeted');
  assert.equal(classify([docs, ['M', 'src/config/index.js']]), 'full');
});

test('module selection includes both test locations and rejects empty or invalid scopes', () => {
  const { modulePaths } = require('./test-modules.cjs');
  assert.deepEqual(modulePaths(['order', 'integration', 'order']), [
    'tests/order/', 'src/modules/order/', 'tests/integration/', 'src/modules/integration/',
  ]);
  for (const names of [[], ['missingModule'], ['finance', '../tools'], ['.*']]) {
    assert.throws(() => modulePaths(names));
  }
});
