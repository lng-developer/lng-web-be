#!/usr/bin/env bash
set -euo pipefail
[[ ${DEPLOY_SHA:?} =~ ^[a-f0-9]{40}$ && ${DEPLOY_RUN_ID:?} =~ ^[0-9]+-[0-9]+$ ]]
base=/srv/lng-web-be-live
source_dir=/srv/lng-web-be
test "$(id -u)" = 0
mkdir -p "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9
export PM2_HOME=/root/.pm2
cd "$source_dir"
git fetch --depth=1 origin main
test "$(git rev-parse FETCH_HEAD)" = "$DEPLOY_SHA"
release="$base/releases/$DEPLOY_SHA-$DEPLOY_RUN_ID"
mkdir "$release"
git archive "$DEPLOY_SHA" | tar -xf - -C "$release"
cd "$release"
test -f "$source_dir/.env.production"
test -d "$source_dir/storage"
ln -sT "$source_dir/.env.production" .env.production
ln -sT "$source_dir/storage" storage
export APP_ENV=production NODE_ENV=production
npm ci --omit=dev
npm run smoke:startup
node <<'NODE'
const config = require('./src/config');
const { connectRedis, disconnectRedis } = require('./src/config/redis');
const path = require('node:path');
const fs = require('node:fs');
if (!config.redis.enabled || !config.backgroundJobsEnabled) throw new Error('Split runtime needs Redis and background jobs');
if (process.env.MEDIA_STORAGE_ROOT && !path.isAbsolute(process.env.MEDIA_STORAGE_ROOT)) {
  const media = process.env.MEDIA_STORAGE_ROOT;
  if (fs.realpathSync(media) !== fs.realpathSync(path.resolve('/srv/lng-web-be', media))) {
    throw new Error('Media storage must be shared across releases');
  }
}
(async () => {
  const redis = await connectRedis();
  const info = await redis.info();
  if (!/^maxmemory_policy:noeviction\r?$/m.test(info) || !/^aof_enabled:1\r?$/m.test(info)) {
    throw new Error('Check Redis persistence and eviction policy before splitting');
  }
  // The first combined process only has a 10-second drain window.
  if (!fs.existsSync('/srv/lng-web-be-live/current/.slot')) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:*:active', 'COUNT', 200);
      cursor = next;
      if (keys.length && (await Promise.all(keys.map(key => redis.llen(key)))).some(Boolean)) {
        throw new Error('Active jobs in combined mode');
      }
    } while (cursor !== '0');
  }
})().finally(disconnectRedis).catch(error => {
  console.error(error.message === 'Active jobs in combined mode' ? 'Wait for active jobs before cutover' : 'Redis preflight failed');
  process.exit(1);
});
NODE
npm run indexes:finance-import
npm run indexes:background-flow
node src/modules/integration/listingImageSync/scripts/ensureListingImageSyncIndexes.js
# Keep the lock in this shell, never in a long-lived PM2 child.
bash tools/scripts/deploy/switch-production.sh 9>&-
echo "Production BE deployed $DEPLOY_SHA"

# Only remove our own expired releases, never the running or rollback directory.
previous=$(readlink -e "$base/previous")
test "$(readlink -e "$base/current")" = "$release"
for old in "$base"/releases/*; do
  [[ ${old##*/} =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ && -d "$old" && ! -L "$old" ]] || continue
  [[ "$old" != "$release" && "$old" != "$previous" && -f "$old/.slot" ]] || continue
  [[ -n $(find "$old" -maxdepth 0 -mtime +6 -print) ]] || continue
  rm -rf -- "$old"
done
