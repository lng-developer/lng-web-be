#!/usr/bin/env bash
# Linux fixture. Neither SSH nor the application is run against a real host.
set -euo pipefail
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export TMPDIR="$tmp" GITHUB_RUN_ID=123 ARTIFACT_RUN_ID=123 DEPLOY_RUN_ID=456-1
export ECOMATRIX_USER=deploy ECOMATRIX_HOST=fixture.invalid
mkdir -p "$tmp/repo"/{.github/scripts,tools/scripts/deploy} "$tmp/bin" "$tmp/shared/storage" "$tmp/live/rollback"
cp .github/scripts/{package,verify,upload}-release.sh "$tmp/repo/.github/scripts/"
sed -e "s|/srv/lng-web-be-live|$tmp/live|g; s|/srv/lng-web-be|$tmp/shared|g" \
  -e 's|^test "$(id -u)" = 0$|:|' tools/scripts/deploy/production.sh > "$tmp/repo/tools/scripts/deploy/production.sh"
cd "$tmp/repo"
if grep -q '/srv/lng' tools/scripts/deploy/production.sh; then exit 1; fi
mkdir -p src/modules/vendor/data tools/scripts/{smoke,maintenance} data storage
touch package{,-lock}.json ecosystem{,.split}.config.js src/server.js \
  src/modules/vendor/data/vendorProductCanonicalMap.json tools/scripts/deploy/develop.sh \
  tools/scripts/smoke/loadApp.js tools/scripts/maintenance/ensureBackgroundFlowIndexes.js \
  data/private storage/private .env.production src/.env.local "$tmp/shared/.env.production"
cat > tools/scripts/deploy/switch-production.sh <<'SH'
set -eu
ln -s "$PWD" "$TMPDIR/live/current"
ln -s "$TMPDIR/live/rollback" "$TMPDIR/live/previous"
SH
git init -q
git add .
git -c user.name=fixture -c user.email=test@fixture.invalid commit -qm fixture
DEPLOY_SHA=$(git rev-parse HEAD)
ARTIFACT_TREE=$(git rev-parse HEAD^{tree})
export DEPLOY_SHA ARTIFACT_TREE
echo dirty > src/server.js
artifact="$tmp/artifact"
bash .github/scripts/package-release.sh "$artifact"
tar -tf "$artifact/source.tar" > "$tmp/files"
if grep -Eq '^(data|storage)/|(^|/)\.env' "$tmp/files"; then exit 1; fi
test -z "$(tar -xOf "$artifact/source.tar" src/server.js)"
for file in src/server.js tools/scripts/deploy/develop.sh tools/scripts/smoke/loadApp.js \
  tools/scripts/maintenance/ensureBackgroundFlowIndexes.js ecosystem.split.config.js; do
  grep -Fxq "$file" "$tmp/files"
done

cat > "$tmp/bin/ssh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
touch "$TMPDIR/contacted"
if [[ ${TRUNCATE:-} == 1 ]]; then
  head -c 1024 | bash -c "${!#}"
else
  bash -c "${!#}"
fi
SH
printf '%s\n' '#!/bin/bash' 'test "$1" = -n || exit 1' 'shift' 'exec "$@"' > "$tmp/bin/sudo"
printf '%s\n' '#!/bin/bash' 'echo "$@" >> "$TMPDIR/commands"' > "$tmp/bin/npm"
cp "$tmp/bin/npm" "$tmp/bin/node"
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"
upload() { bash .github/scripts/upload-release.sh "$artifact"; }
reject() { if upload > "$tmp/log" 2>&1; then echo 'Unexpected deployment' >&2; exit 1; fi; }
ARTIFACT_RUN_ID=124 reject
ARTIFACT_TREE=$DEPLOY_SHA reject
DEPLOY_RUN_ID='bad;exit 0' reject
cp "$artifact/source.tar" "$tmp/original"
echo corrupt >> "$artifact/source.tar"
reject
test ! -e "$tmp/contacted"
cp "$tmp/original" "$artifact/source.tar"
TRUNCATE=1 reject
test -f "$tmp/contacted"
test ! -e "$tmp/live/releases"
test ! -e "$tmp/commands"
grep -q 'FAILED' "$tmp/log"
upload
release="$tmp/live/releases/$DEPLOY_SHA-$DEPLOY_RUN_ID"
test "$(readlink "$tmp/live/current")" = "$release"
test "$(readlink "$release/storage")" = "$tmp/shared/storage"
test "$(readlink "$release/.env.production")" = "$tmp/shared/.env.production"
grep -Fxq 'ci --omit=dev' "$tmp/commands"
grep -Fxq 'run smoke:startup' "$tmp/commands"
grep -Fxq 'run indexes:finance-import' "$tmp/commands"
grep -Fxq 'run indexes:background-flow' "$tmp/commands"
grep -Fxq 'src/modules/integration/listingImageSync/scripts/ensureListingImageSyncIndexes.js' "$tmp/commands"

ln -s ../.env.production src/link.js
git add src/link.js
git -c user.name=fixture -c user.email=test@fixture.invalid commit -qm link
if bash .github/scripts/package-release.sh "$tmp/unsafe" > "$tmp/log" 2>&1; then exit 1; fi
grep -q 'Unexpected link' "$tmp/log"
echo 'Release artifact checks passed'
