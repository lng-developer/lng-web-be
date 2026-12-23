// Run only on a hosted runner after validating the merged develop artifact.
module.exports = async function shouldDeploy({ github, repo, name, enabled }) {
  const mode = (enabled || 'auto').trim().toLowerCase();
  if (mode === 'false') return false;
  if (mode === 'true') return true;
  if (mode !== 'auto') throw new Error('DEV_ENABLED must be true, false or auto');
  const runners = await github.paginate(github.rest.actions.listSelfHostedRunnersForRepo, {
    ...repo,
    per_page: 100,
  });
  const matches = runners.filter((runner) => runner.name === name);
  const runner = matches[0];
  if (
    matches.length !== 1 ||
    !['online', 'offline'].includes(runner.status) ||
    !['self-hosted', 'linux', 'x64'].every((label) =>
      runner.labels.some((item) => item.name.toLowerCase() === label),
    )
  ) {
    throw new Error('Cannot verify the configured develop runner');
  }
  // A busy online runner must still receive the job.
  return runner.status === 'online';
};
