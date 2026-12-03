# Pull request CI

Draft PRs against `develop` run `draft-targeted-tests`: ordinary module or test JavaScript changes use Jest's changed-file selection. Deletions, shared code, configuration, unknown files, an empty diff, or a failed diff check fall back to the full Linux Jest suite. These checks are early feedback, not release evidence.

Marking a PR ready for review runs both complete Jest shards, the Windows PowerShell test and startup smoke. Every later ready-PR commit runs them again. A full green PR run creates the source artifact; `verify-pr-ci` still requires the successful jobs and an artifact whose tree exactly matches the merge before deploying develop. Never treat a draft run as a release gate.

For a transient failure on an unchanged commit, use GitHub Actions **Re-run failed jobs** or `gh run rerun RUN_ID --failed`; dependent jobs may also rerun. This cannot validate a later commit.
