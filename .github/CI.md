# Pull request CI

Open work in progress with `gh pr create --draft --base develop`. Opening, reopening or updating a draft PR skips all automatic jobs. Converting a PR back to draft cancels its in-progress PR workflow. GitHub may still list a skipped run.

Opening a PR as ready, marking a draft ready for review (`gh pr ready PR_NUMBER`), reopening a ready PR or pushing another commit to it triggers the checks for its target branch. A normal release from `develop` to `main` keeps the fast `release-source` check. The only other allowed source for `main` is a same-repository `hotfix/<name>` branch.

Ready PRs into `develop` select related Jest suites for module and test source edits. Documentation-only changes skip core Jest. If the change includes a deletion, shared code, configuration or an unknown path, or if Jest finds no related tests for a source change, CI runs the full system suite.

Local `npm test` and automatic PR checks into `develop` exclude Postman collection-generator tests. Use `npm run test:full` for all backend tests or `npm run test:full -- --testPathPatterns=PostmanCollection` for the generators alone. Manual workflow runs on `develop` include the generators.

Ready PRs into `develop` split the selected Jest suites across two jobs and run the Windows PowerShell test and startup smoke. The green PR run creates the source artifact. Before deploying develop, `verify-pr-ci` requires the successful jobs and an artifact whose tree exactly matches the merge.

If a CI failure can be retried without a code change, use GitHub Actions **Re-run failed jobs** or `gh run rerun RUN_ID --failed`. To retry a single job, use `gh run rerun --job JOB_ID`. GitHub uses the original event's `GITHUB_SHA` and `GITHUB_REF`, reruns the selected jobs and their downstream dependencies, and reuses outputs from the other jobs. Confirm the run is for the final PR revision before merging. [GitHub Docs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

## Develop availability

Set the Actions repository variable `DEV_ENABLED` consistently on both repositories.

- `false` records a deliberate `dev-offline` decision on a hosted runner. No self-hosted job is queued.
- `true` requires a successful deployment. Use it when the server is on and inventory access is unavailable.
- `auto` or unset queries the repository runner API. Configure the `DEV_RUNNER_TOKEN` secret with read-only repository Administration permission and, if renamed, set `DEV_RUNNER_NAME` (default `ubuntu-dev`). Online runners wait when busy. Only a confirmed offline runner allows skipping. Missing permissions, unknown status or a label mismatch block promotion.

An unassigned job is never proof that the server is off. The latest develop push must pass `verify-pr-ci` and either deploy successfully or record `dev-offline` with the deploy job skipped. A failed or cancelled run is ineligible. If availability changes, rerun the entire latest develop push to refresh that decision. Never cancel a deployment in progress. A superseded job checks the branch tip before activating. When both applications change, verify backend production health before promoting the frontend.

## Production package

For a promotion, `main` must match the released develop tree. Check the merged release PR, its source check, develop push, original PR jobs and exact unexpired `backend-develop-<tree>` archive. Independent tested hotfixes use `backend-main-<tree>`. Downloads fail on digest mismatch. Compare the run, tree and SHA-256 in `manifest.txt` before streaming `source.tar` over SSH. The VPS verifies the checksum before reading the deployment script and uses local environment and storage links. No Git credentials are needed on the VPS.

Activation observes Nginx and PM2 for 60 seconds. Three new HTTP 5xx responses on /api/ or /socket.io/, log rotation, a process restart or a failed probe trigger rollback. Check `current`, Nginx routing and the three PM2 roles if restoration is incomplete. The script does not reverse database changes.

MongoDB ping, Redis PONG and read-only BullMQ checks run before and after cutover with a 25-second budget per check. Redis 7+ is required for EVAL_RO. The scan covers up to 1,000 SCAN pages with COUNT 500, 128 active jobs and 40 pages of 256 new events per queue. Exceeding a limit, a missing active lock or a new stalled event blocks activation.

The archive includes only runtime paths selected in `.github/scripts/package-release.sh`. Update the allowlist and packaging tests when adding non-JavaScript runtime assets. CI exercises transfer failures, activation and rollback in isolation.

## Before merging into develop

Fetch the latest `develop` and run `git merge-base --is-ancestor origin/develop HEAD` on the PR branch. If the check fails, update the branch and push it so CI tests the combined changes. Wait for the latest ready-for-review run to pass and confirm its artifact name matches `backend-develop-$(git rev-parse HEAD^{tree})` in Bash. Repeat if another PR lands before merge.

If deployment reports a tree mismatch after merge, rerunning the failed deploy cannot rebuild the artifact. Use a fresh PR based on the current develop tip and verify its artifact before merging.

## Independent production hotfix

1. Branch from the latest `origin/main` using `hotfix/<name>` with a single nonempty name. Open the PR against `main`. Keep unrelated changes from `develop` out of the branch.
2. Mark the PR ready. Both full Jest shards (including Postman), Windows PowerShell and startup smoke must pass. The `release-source` check waits for `package-pr` to upload `backend-main-<tree>`.
3. Recheck the current main tip and CI before merging with a merge commit. The production gate verifies the latest commit, same-repository merged PR and successful release check. For hotfixes it also requires all test jobs and the unexpired artifact matching the merged tree. The VPS deploys that commit SHA. Direct pushes cannot deploy.
4. Backport the hotfix into `develop` through a separate PR so the next release includes it.

Manual runs on `main` also require the original PR evidence and successful manual tests before deployment. If the hotfix artifact expired or its tree differs, retest through a fresh PR.
