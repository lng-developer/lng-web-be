# Pull request CI

Open work in progress with `gh pr create --draft --base develop`. Opening, reopening or updating a draft PR skips all automatic jobs. Converting a PR back to draft cancels its in-progress PR workflow. GitHub may still list a skipped run.

Opening a PR as ready, marking a draft ready for review (`gh pr ready PR_NUMBER`), reopening a ready PR or pushing another commit to it triggers the checks for its target branch. A normal release from `develop` to `main` keeps the fast `release-source` check. The only other allowed source for `main` is a same-repository `hotfix/<name>` branch.

Ready PRs into `develop` select related Jest suites for module and test source edits. Documentation-only changes skip core Jest. If the change includes a deletion, shared code, configuration or an unknown path, or if Jest finds no related tests for a source change, CI runs the full system suite.

The automatic PR run into `develop` excludes Postman collection-generator tests. Run them locally with `npm test -- --testPathPatterns=PostmanCollection` or use a manual workflow run on `develop` to run the full backend suite including these tests.

Ready PRs into `develop` split the selected Jest suites across two jobs and run the Windows PowerShell test and startup smoke. The green PR run creates the source artifact. Before deploying develop, `verify-pr-ci` requires the successful jobs and an artifact whose tree exactly matches the merge.

If a CI failure can be retried without a code change, use GitHub Actions **Re-run failed jobs** or `gh run rerun RUN_ID --failed`. To retry a single job, use `gh run rerun --job JOB_ID`. GitHub uses the original event's `GITHUB_SHA` and `GITHUB_REF`, reruns the selected jobs and their downstream dependencies, and reuses outputs from the other jobs. Confirm the run is for the final PR revision before merging. [GitHub Docs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

## Before merging into develop

Fetch the latest `develop` and run `git merge-base --is-ancestor origin/develop HEAD` on the PR branch. If the check fails, update the branch and push it so CI tests the combined changes. Wait for the latest ready-for-review run to pass and confirm its artifact name matches `backend-develop-$(git rev-parse HEAD^{tree})` in Bash. Repeat if another PR lands before merge.

If deployment reports a tree mismatch after merge, rerunning the failed deploy cannot rebuild the artifact. Use a fresh PR based on the current develop tip and verify its artifact before merging.

## Independent production hotfix

1. Branch from the latest `origin/main` using `hotfix/<name>` with a single nonempty name. Open the PR against `main`. Keep unrelated changes from `develop` out of the branch.
2. Mark the PR ready. Both full Jest shards (including Postman), Windows PowerShell and startup smoke must pass. The `release-source` check waits for `package-pr` to upload `backend-main-<tree>`.
3. Recheck the current main tip and CI before merging with a merge commit. The production gate verifies the latest commit, same-repository merged PR and successful release check. For hotfixes it also requires all test jobs and the unexpired artifact matching the merged tree. The VPS deploys that commit SHA. Direct pushes cannot deploy.
4. Backport the hotfix into `develop` through a separate PR so the next release includes it.

Manual runs on `main` also require the original PR evidence and successful manual tests before deployment. If the hotfix artifact expired or its tree differs, retest through a fresh PR.
