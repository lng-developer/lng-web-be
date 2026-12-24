#!/usr/bin/env bash
set -euo pipefail
dir=${1:?artifact directory required}
[[ ${GITHUB_RUN_ID:?} =~ ^[0-9]+$ ]]
mkdir -p "$dir"
# Archive tracked runtime files only. The repository also contains data and local tooling.
git archive --format=tar -o "$dir/source.tar" HEAD -- \
  package.json package-lock.json ecosystem.config.js ecosystem.split.config.js \
  ':(glob)src/**/*.js' src/modules/vendor/data/vendorProductCanonicalMap.json \
  ':(glob)tools/scripts/**/*.js' tools/scripts/deploy/{develop,production,switch-production}.sh \
  ':(exclude,glob)**/.env*'
tar -tvf "$dir/source.tar" | awk '$1 !~ /^[-d]/ { print "Unexpected link in source archive" > "/dev/stderr"; exit 1 }'
tree=$(git rev-parse HEAD^{tree})
digest=$(sha256sum < "$dir/source.tar")
printf 'tree=%s\nrun_id=%s\nsha256=%s\n' "$tree" "$GITHUB_RUN_ID" "${digest%% *}" > "$dir/manifest.txt"
