const assert = require('node:assert/strict');
const { test } = require('node:test');
const verify = require('./verify-pr-ci.cjs');

function fixture() {
  const pr = {
    number: 42,
    merged: true,
    merge_commit_sha: 'merged',
    base: { ref: 'develop' },
    head: { ref: 'feature/test', sha: 'head', repo: { full_name: 'org/repo' } },
  };
  const run = {
    id: 7,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_branch: pr.head.ref,
    head_sha: 'head',
    head_repository: { full_name: 'org/repo' },
    path: '.github/workflows/ci.yml',
    run_attempt: 1,
  };
  const artifact = {
    id: 8,
    digest: 'sha256:' + '1'.repeat(64),
    name: 'build-develop-tree123',
    expired: false,
    workflow_run: { id: 7, head_sha: 'head' },
  };
  const jobs = [
    { name: 'test', conclusion: 'success' },
    { name: 'build', conclusion: 'success' },
  ];
  const state = { prs: [pr], runs: [run], artifacts: [artifact], jobs, tip: 'merged' };
  const github = {
    rest: {
      repos: { listPullRequestsAssociatedWithCommit: 'prs' },
      pulls: { get: async ({ pull_number }) => ({ data: state.prs.find((p) => p.number === pull_number) }) },
      git: {
        getCommit: async () => ({ data: { tree: { sha: 'tree123' } } }),
        getRef: async () => ({ data: { object: { sha: state.tip } } }),
      },
      actions: { listWorkflowRuns: 'runs', listJobsForWorkflowRun: 'jobs', listWorkflowRunArtifacts: 'artifacts' },
    },
    paginate: async (method, params) => {
      if (method === 'runs' && params.event === 'push') return state.deployments;
      if (method === 'runs' && params.head_sha === 'merged') return state.releaseRuns;
      if (method === 'jobs' && params.run_id === 10) return state.deployJobs;
      if (method === 'jobs' && params.run_id === 11) return state.releaseJobs;
      return state[method];
    },
  };
  const args = {
    github,
    context: { repo: { owner: 'org', repo: 'repo' }, sha: 'merged', eventName: 'push', ref: 'refs/heads/develop' },
    workflow: 'ci.yml',
    artifactPrefix: 'build',
    requiredJobs: ['test', 'build'],
  };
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

function promotion() {
  const f = fixture();
  f.args.context.ref = 'refs/heads/main';
  f.args.context.sha = f.state.tip = 'release';
  f.state.prs.push({
    ...f.pr,
    number: 43,
    base: { ref: 'main' },
    merge_commit_sha: 'release',
    head: { ...f.pr.head, ref: 'develop', sha: 'merged' },
  });
  f.state.deployments = [{ ...f.run, id: 10, event: 'push', head_sha: 'merged', head_branch: 'develop' }];
  f.state.releaseRuns = [{ ...f.run, id: 11, head_sha: 'merged', head_branch: 'develop' }];
  f.state.releaseJobs = [{ name: 'release-source', conclusion: 'success' }];
  f.state.deployJobs = ['verify-pr-ci', 'deploy-develop'].map((name) => ({ name, conclusion: 'success' }));
  return f;
}

test('promotion can recover the exact develop PR when GitHub associates only the release', async () => {
  const { args, state, pr } = promotion();
  const { github } = args;
  const paginate = github.paginate;
  github.paginate = (method, params) =>
    method === 'prs' ? [state.prs[1]] : paginate(method, params);
  let closed = [{ ...pr, merge_commit_sha: 'other' }, pr];
  github.rest.pulls.list = async ({ base, state, per_page }) => {
    assert.deepEqual([base, state, per_page], ['develop', 'closed', 100]);
    return { data: closed };
  };
  assert.equal((await verify(args)).prNumber, pr.number);
  closed = [pr, { ...pr, number: 44 }];
  await assert.rejects(verify(args), /No unique merged PR/);
  closed = [pr];
  pr.merged = false;
  await assert.rejects(verify(args), /provenance/);
  closed = [];
  await assert.rejects(verify(args), /No unique merged PR/);
});

test('a deliberately offline dev server still requires original PR CI and the production package', async () => {
  const f = promotion();
  f.state.deployJobs.push({ name: 'dev-offline', conclusion: 'success' });
  f.state.deployJobs.find((job) => job.name === 'deploy-develop').conclusion = 'skipped';
  assert.ok((await verify(f.args)).artifactId);
  f.state.jobs[0].conclusion = 'failure';
  await assert.rejects(verify(f.args));
  f.state.jobs[0].conclusion = 'success';
  f.state.artifacts = [];
  await assert.rejects(verify(f.args));
});

for (const [reason, change] of [
  [
    'queued runner',
    (f) => {
      Object.assign(f.state.deployments[0], { status: 'queued', conclusion: null });
      Object.assign(
        f.state.deployJobs.find((job) => job.name === 'deploy-develop'),
        {
          status: 'queued',
          conclusion: null,
          runner_id: 0,
          runner_name: '',
          labels: ['self-hosted'],
          created_at: new Date(0).toISOString(),
        },
      );
    },
  ],
  [
    'failed deployment despite offline marker',
    (f) => {
      f.state.deployJobs.push({ name: 'dev-offline', conclusion: 'success' });
      f.state.deployJobs.find((job) => job.name === 'deploy-develop').conclusion = 'failure';
    },
  ],
  [
    'missing dev verification',
    (f) => {
      f.state.deployJobs = f.state.deployJobs.filter((job) => job.name !== 'verify-pr-ci');
    },
  ],
  [
    'skipped deploy without offline marker',
    (f) => {
      f.state.deployJobs.find((job) => job.name === 'deploy-develop').conclusion = 'skipped';
    },
  ],
  [
    'cancelled develop workflow',
    (f) => {
      f.state.deployments[0].conclusion = 'cancelled';
    },
  ],
  [
    'other branch at same commit',
    (f) => {
      f.run.head_branch = 'other';
    },
  ],
  [
    'missing release check',
    (f) => {
      f.state.releaseJobs = [];
    },
  ],
  [
    'mismatched develop tree',
    (f) => {
      f.args.github.rest.git.getCommit = async ({ commit_sha }) => ({
        data: { tree: { sha: commit_sha === 'merged' ? 'other' : 'tree123' } },
      });
    },
  ],
  [
    'no digest',
    (f) => {
      f.state.artifacts.forEach((item) => {
        delete item.digest;
      });
    },
  ],
]) {
  test('promotion blocks ' + reason, async () => {
    const f = promotion();
    change(f);
    await assert.rejects(verify(f.args));
  });
}

test('promotion uses the original develop PR artifact, never the release PR', async () => {
  const f = promotion();
  assert.deepEqual(await verify(f.args), { runId: 7, artifactId: 8, tree: 'tree123', prNumber: 42 });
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
