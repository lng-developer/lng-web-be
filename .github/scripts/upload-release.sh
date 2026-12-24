#!/usr/bin/env bash
set -euo pipefail
dir=${1:?artifact directory required}
[[ ${DEPLOY_RUN_ID:?} =~ ^[0-9]+-[0-9]+$ ]]
digest=$(bash .github/scripts/verify-release.sh "$dir")
[[ $digest =~ ^[0-9a-f]{64}$ && ${DEPLOY_SHA:?} =~ ^[0-9a-f]{40}$ ]]

# Reserve stdin for the archive. Verify all bytes before reading even the deploy script.
remote='
  set -euo pipefail
  archive=$(mktemp)
  trap "rm -f -- \"\$archive\"" EXIT
  cat > "$archive"
  echo "$ARTIFACT_SHA256  $archive" | sha256sum -c -
  script=$(tar -xOf "$archive" tools/scripts/deploy/production.sh)
  test -n "$script"
  bash -c "$script" production.sh "$archive"
'
ssh -T -- "${ECOMATRIX_USER:?}@${ECOMATRIX_HOST:?}" \
  "sudo -n env DEPLOY_SHA=$DEPLOY_SHA DEPLOY_RUN_ID=$DEPLOY_RUN_ID ARTIFACT_SHA256=$digest bash -c '$remote'" \
  < "$dir/source.tar"
