# Pull request CI

Open work in progress with `gh pr create --draft --base develop`. Draft PRs run `draft-targeted-tests`: ordinary module or test JavaScript changes use Jest's changed-file selection. Deletions, shared code, configuration, unknown files, an empty diff, or a failed diff check fall back to the full Linux Jest suite. These checks provide early feedback during development.

After pushing the final commit, mark the PR ready for review with `gh pr ready PR_NUMBER`. This runs both complete Jest shards, the Windows PowerShell test and startup smoke. Every later ready-PR commit runs them again. A full green PR run creates the source artifact; `verify-pr-ci` still requires the successful jobs and an artifact whose tree exactly matches the merge before deploying develop.

If a CI failure can be retried without a code change, use GitHub Actions **Re-run failed jobs** or `gh run rerun RUN_ID --failed`. To retry a single job, use `gh run rerun --job JOB_ID`. GitHub uses the original event's `GITHUB_SHA` and `GITHUB_REF`, reruns the selected jobs and their downstream dependencies, and reuses outputs from the other jobs. Confirm the run is for the final PR revision before merging. [GitHub Docs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
