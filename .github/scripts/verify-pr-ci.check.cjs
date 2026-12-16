const assert = require('node:assert/strict');
const { test } = require('node:test');
const verify = require('./verify-pr-ci.cjs');

function fixture() {
  const pr = { number: 42, merged: true, merge_commit_sha: 'merged', base: { ref: 'develop' }, head: { ref: 'feature/test', sha: 'head', repo: { full_name: 'org/repo' } } };
  const run = { id: 7, event: 'pull_request', status: 'completed', conclusion: 'success', head_branch: pr.head.ref, head_sha: 'head', head_repository: { full_name: 'org/repo' }, path: '.github/workflows/ci.yml', run_attempt: 1 };
  const artifact = { id: 8, name: 'build-develop-tree123', expired: false, workflow_run: { id: 7, head_sha: 'head' } };
  const jobs = [{ name: 'test', conclusion: 'success' }, { name: 'build', conclusion: 'success' }];
  const state = { prs: [pr], runs: [run], artifacts: [artifact], jobs, tip: 'merged' };
  const github = { rest: { repos: { listPullRequestsAssociatedWithCommit: 'prs' },
    pulls: { get: async () => ({ data: state.prs[0] }) },
    git: { getCommit: async () => ({ data: { tree: { sha: 'tree123' } } }), getRef: async () => ({ data: { object: { sha: state.tip } } }) },
    actions: { listWorkflowRuns: 'runs', listJobsForWorkflowRun: 'jobs', listWorkflowRunArtifacts: 'artifacts' } },
    paginate: async (method) => state[method],
  };
  const args = { github, context: { repo: { owner: 'org', repo: 'repo' }, sha: 'merged', eventName: 'push', ref: 'refs/heads/develop' },
    workflow: 'ci.yml', artifactPrefix: 'build', requiredJobs: ['test', 'build'] };
  return { state, args, pr, run, artifact };
}

test('merge commit with identical tested tree selects immutable PR artifact', async () => {
  const { args } = fixture();
  assert.deepEqual(await verify(args), { runId: 7, artifactId: 8, tree: 'tree123', prNumber: 42 });
});

function release(source = 'hotfix/urgent') {
  const f = fixture();
  f.args.context.ref = 'refs/heads/main';
  f.pr.base.ref = 'main';
  f.run.head_branch = f.pr.head.ref = source;
  f.artifact.name = 'build-main-tree123';
  f.state.jobs.push({ name: 'release-source', conclusion: 'success' });
  return f;
}

test('hotfix deploys using the exact main PR tree without develop', async () => {
  const f = release();
  assert.equal((await verify(f.args)).artifactId, 8);
});

test('manual main deployments still require the tested hotfix tree', async () => {
  const f = release();
  f.args.context.eventName = 'workflow_dispatch';
  assert.equal((await verify(f.args)).artifactId, 8);
  f.state.artifacts = [];
  await assert.rejects(verify(f.args), /artifact/);
});

test('a develop promotion only requires the successful release-source check', async () => {
  const f = release('develop');
  f.state.jobs = f.state.jobs.slice(-1);
  f.state.artifacts = [];
  assert.equal((await verify(f.args)).prNumber, 42);
  f.state.jobs = [];
  await assert.rejects(verify(f.args), /release-source/);
});

for (const [name, change] of [
  ['unapproved source', f => { f.run.head_branch = f.pr.head.ref = 'feature/urgent'; }],
  ['empty hotfix name', f => { f.run.head_branch = f.pr.head.ref = 'hotfix/'; }],
  ['nested hotfix branch', f => { f.run.head_branch = f.pr.head.ref = 'hotfix/one/two'; }],
  ['fork', f => { f.pr.head.repo.full_name = 'other/repo'; }],
  ['direct push', f => { f.state.prs = []; }],
  ['stale main', f => { f.state.tip = 'newer'; }],
  ['other branch with same SHA', f => { f.run.head_branch = 'develop'; }],
  ['failed test', f => { f.state.jobs[0].conclusion = 'failure'; }],
  ['skipped source check', f => { f.state.jobs.at(-1).conclusion = 'skipped'; }],
  ['develop artifact', f => { f.artifact.name = 'build-develop-tree123'; }],
  ['different merged tree', f => { f.artifact.name = 'build-main-other'; }],
]) {
  test(`main blocks ${name}`, async () => {
    const f = release(); change(f);
    await assert.rejects(verify(f.args));
  });
}
for (const [name, change] of [
  ['direct push', f => { f.state.prs = []; }],
  ['unmerged PR', f => { f.pr.merged = false; }],
  ['different merge SHA', f => { f.pr.merge_commit_sha = 'other'; }],
  ['different base', f => { f.pr.base.ref = 'main'; }],
  ['fork', f => { f.pr.head.repo.full_name = 'other/repo'; }],
  ['wrong head', f => { f.run.head_sha = 'old'; }],
  ['manual run', f => { f.run.event = 'workflow_dispatch'; }],
  ['failed run', f => { f.run.conclusion = 'failure'; }],
  ['wrong workflow', f => { f.run.path = '.github/workflows/other.yml'; }],
  ['wrong run repository', f => { f.run.head_repository.full_name = 'other/repo'; }],
  ['skipped gate', f => { f.state.jobs[0].conclusion = 'skipped'; }],
  ['missing gate', f => { f.state.jobs.pop(); }],
  ['different tested tree', f => { f.artifact.name = 'build-other-tree'; }],
  ['expired artifact', f => { f.artifact.expired = true; }],
  ['artifact wrong run', f => { f.artifact.workflow_run.id = 9; }],
  ['stale develop push', f => { f.state.tip = 'newer'; }],
  ['manual event', f => { f.args.context.eventName = 'workflow_dispatch'; }],
]) {
  test(`rejects ${name}`, async () => {
    const f = fixture(); change(f);
    await assert.rejects(verify(f.args));
  });
}
