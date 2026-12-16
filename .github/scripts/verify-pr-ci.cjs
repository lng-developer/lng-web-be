// Verify the merged revision on a hosted runner without executing artifact contents.
module.exports = async function verifyPrCi({ github, context, workflow, artifactPrefix, requiredJobs }) {
  const target = /^refs\/heads\/(develop|main)$/.exec(context.ref)?.[1];
  const fail = (message) => { throw new Error(`${message}. Verify PR checks against the current target branch.`); };
  const production = target === 'main';
  if (!target || !(context.eventName === 'push' || (production && context.eventName === 'workflow_dispatch'))) {
    fail('Invalid deployment event or branch');
  }
  const repo = context.repo;
  const fullName = `${repo.owner}/${repo.repo}`;
  const { data: tip } = await github.rest.git.getRef({ ...repo, ref: `heads/${target}` });
  if (tip.object.sha !== context.sha) fail(`This ${target} revision has been superseded`);
  const prs = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, {
    ...repo, commit_sha: context.sha, per_page: 100,
  });
  const candidates = prs.filter(pr => pr.merge_commit_sha === context.sha && pr.base.ref === target);
  if (candidates.length !== 1) fail(`No unique merged ${target} PR for this commit`);
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: candidates[0].number });
  if (!pr.merged || pr.merge_commit_sha !== context.sha || pr.base.ref !== target
      || pr.head.repo?.full_name !== fullName) fail('PR provenance does not match this deployment');
  const promotion = production && pr.head.ref === 'develop';
  if (production && !promotion && !/^hotfix\/[^/]+$/.test(pr.head.ref)) fail('Invalid production release source');

  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...repo, workflow_id: workflow, event: 'pull_request', head_sha: pr.head.sha, per_page: 100,
  });
  const run = runs.filter(item => item.event === 'pull_request' && item.head_sha === pr.head.sha && item.head_branch === pr.head.ref
    && item.head_repository?.full_name === fullName && item.path === `.github/workflows/${workflow}`)
    .sort((a, b) => b.id - a.id)[0];
  if (!run || run.status !== 'completed' || run.conclusion !== 'success') fail('Latest matching PR CI is not successful');
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    ...repo, run_id: run.id, filter: 'latest', per_page: 100,
  });
  const gates = production ? ['release-source', ...(promotion ? [] : requiredJobs)] : requiredJobs;
  for (const name of gates) {
    if (!jobs.some(job => job.name === name && job.conclusion === 'success')) fail(`Missing successful gate: ${name}`);
  }
  const { data: commit } = await github.rest.git.getCommit({ ...repo, commit_sha: context.sha });
  const tree = commit.tree.sha;
  if (promotion) return { runId: run.id, tree, prNumber: pr.number };
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    ...repo, run_id: run.id, per_page: 100,
  });
  const matches = artifacts.filter(item => item.name === `${artifactPrefix}-${target}-${tree}` && !item.expired
    && item.workflow_run?.id === run.id && item.workflow_run?.head_sha === pr.head.sha);
  if (matches.length !== 1) fail('No unexpired PR artifact for the exact merged Git tree');
  return { runId: run.id, artifactId: matches[0].id, tree, prNumber: pr.number };
};
