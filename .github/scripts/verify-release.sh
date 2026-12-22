#!/usr/bin/env bash
set -euo pipefail
dir=${1:?artifact directory required}
[[ ${ARTIFACT_RUN_ID:?} =~ ^[0-9]+$ && ${ARTIFACT_TREE:?} =~ ^[0-9a-f]{40}$ ]]
[[ ${DEPLOY_SHA:?} == "$(git rev-parse HEAD)" && $ARTIFACT_TREE == "$(git rev-parse HEAD^{tree})" ]]
digest=$(sha256sum < "$dir/source.tar")
printf 'tree=%s\nrun_id=%s\nsha256=%s\n' "$ARTIFACT_TREE" "$ARTIFACT_RUN_ID" "${digest%% *}" |
  cmp - "$dir/manifest.txt" >&2 || { echo 'Release tree, CI run or checksum mismatch' >&2; exit 1; }
echo "${digest%% *}"
