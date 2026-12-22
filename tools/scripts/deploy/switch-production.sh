#!/usr/bin/env bash
set -euo pipefail
base=/srv/lng-web-be-live
legacy=/srv/lng-web-be
site=/etc/nginx/sites-available/lng-web
upstream=/etc/nginx/conf.d/lng-web-upstream.conf
url=https://ecomatrix.lngmerch.co
release=$(pwd -P)
[[ "$release" == "$base/releases/${DEPLOY_SHA:?}-${DEPLOY_RUN_ID:?}" ]]
health=tools/scripts/deploy/production-health.js
access=/var/log/nginx/access.log
old=$legacy
if [[ -L "$base/current" ]]; then old=$(readlink -e "$base/current"); fi
worker=lng-web-be-worker
scheduler=lng-web-be-scheduler
if [[ "$old" == "$legacy" ]]; then
  oldSlot=combined
  oldApi=lng-web-be
else
  [[ "$old" == "$base"/releases/* ]]
  oldSlot=$(cat "$old/.slot")
  [[ "$oldSlot" == blue || "$oldSlot" == green ]]
  oldApi=lng-web-be-$oldSlot
fi
slot=green; port=3001; oldPort=3000
if [[ "$oldSlot" == green ]]; then slot=blue; port=3000; oldPort=3001; fi
api=lng-web-be-$slot
echo "$slot" > .slot

# Only replace the known healthy topology. Reject unmanaged or overlapping consumers.
pm2 jlist | node -e '
  const [dir, name, slot] = process.argv.slice(1);
  const expected = new Map([[name, slot === "combined" ? "combined" : "api"]]);
  if (slot !== "combined") {
    expected.set("lng-web-be-worker","worker");
    expected.set("lng-web-be-scheduler","scheduler");
  }
  for (const app of JSON.parse(require("fs").readFileSync(0,"utf8"))) {
    if (!/^lng-web-be($|-)/.test(app.name)) continue;
    const p = app.pm2_env;
    if (!expected.has(app.name) || p.pm_cwd !== dir || p.status !== "online"
        || p.RUNTIME_ROLE !== expected.get(app.name)) throw new Error("Unexpected PM2 topology");
    expected.delete(app.name);
  }
  if (expected.size) throw new Error("Incomplete PM2 topology");
' "$old" "$oldApi" "$oldSlot"
grep -Fq "server 127.0.0.1:$oldPort " "$upstream"
grep -Fq 'proxy_pass http://lng_web_backend;' "$site"
test -z "$(ss -Hlt "sport = :$port")"
curl -fsS --max-time 5 "http://127.0.0.1:$oldPort/health" >/dev/null
since=$(timeout 25 node "$health" dependencies)
[[ "$since" =~ ^[0-9]+$ ]]
cp "$site" .site-before
cp "$upstream" .upstream-before
start() {
  local dir=$1 color=$2 name=$3 role=$4
  (cd "$dir" && LNG_RELEASE_SLOT="$color" pm2 start ecosystem.split.config.js --only "$name") || return 1
  local pid
  pid=$(pm2 pid "$name")
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [[ "$(readlink -e "/proc/$pid/cwd")" == "$dir" ]] &&
    [[ "$(cat "$dir/.ready-$role")" == "$pid" ]]
}
route() {
  nginx -t && systemctl reload nginx
}
https() {
  curl -fsS --max-time 5 --resolve ecomatrix.lngmerch.co:443:127.0.0.1 "$@"
}
wait_route() {
  # During a graceful reload consecutive connections can hit different Nginx workers.
  local expected=$1 i stable=false
  for i in {1..10}; do
    if https -D - -o /dev/null "$url/health" | tr -d '\r' | awk -v expected="$expected" '
      BEGIN { slot = "combined" }
      /^HTTP\// { status = $2 }
      tolower($1) == "x-lng-slot:" { slot = $2 }
      END { exit (status != 200 || slot != expected) }' && probe; then
      if $stable; then return 0; fi
      stable=true
    else
      stable=false
    fi
    sleep 1
  done
  return 1
}
probe() {
  [[ "$(https -o /dev/null -w '%{http_code}' "$url/api/mapping/health")" == 200 ]] &&
    https "$url/socket.io/?EIO=4&transport=polling" | grep -q '^0{"sid"'
}
remove() {
  if pm2 describe "$1" >/dev/null 2>&1; then pm2 delete "$1"; fi
}
link_current() {
  ln -sfn "$1" "$base/current.next" && mv -Tf "$base/current.next" "$base/current"
}
switched=false
replacing=false
rollback() {
  rc=$?
  trap - EXIT
  set +e
  local failed=false restored=true workerRemoved=true schedulerRemoved=true
  echo "Activation failed, restoring $oldSlot" >&2
  if $replacing; then
    remove "$scheduler" || schedulerRemoved=false
    remove "$worker" || workerRemoved=false
    if ! $schedulerRemoved || ! $workerRemoved; then failed=true; fi
    if [[ "$oldSlot" == combined ]]; then
      if ! $failed && ! pm2 describe "$oldApi" >/dev/null 2>&1; then
        # Preserve work accepted by the new API before a first-cutover rollback.
        (cd "$legacy" && MAPPING_DURABLE_SIDE_EFFECTS_ENABLED=true FINANCE_DURABLE_RECALCULATION_ENABLED=true \
          VENDOR_TRACKING_QUEUE_ENABLED=true pm2 start ecosystem.config.js --only "$oldApi") || failed=true
      fi
    else
      if ! pm2 describe "$oldApi" >/dev/null 2>&1; then start "$old" "$oldSlot" "$oldApi" api || failed=true; fi
    fi
  fi
  if $switched; then
    curl -fsS --retry-connrefused --retry 20 --retry-delay 1 --max-time 3 "http://127.0.0.1:$oldPort/health" >/dev/null &&
      cp .site-before "$site" && cp .upstream-before "$upstream" && route &&
      wait_route "$oldSlot" || restored=false
  fi
  if $restored; then
    link_current "$old" || failed=true
    remove "$api" || failed=true
  else
    echo 'Previous route not verified, retaining candidate API' >&2
    failed=true
  fi
  if $replacing && [[ "$oldSlot" != combined ]]; then
    if $workerRemoved; then start "$old" "$oldSlot" "$worker" worker || failed=true; fi
    if $schedulerRemoved; then start "$old" "$oldSlot" "$scheduler" scheduler || failed=true; fi
  fi
  if ! $failed; then pm2 save || failed=true; fi
  if $failed; then echo 'Rollback incomplete, check Nginx and PM2 immediately' >&2; fi
  exit "$rc"
}
trap rollback EXIT
start "$release" "$slot" "$api" api
pid=$(pm2 pid "$api")
curl -fsS --max-time 5 "http://127.0.0.1:$port/api/mapping/health" >/dev/null
curl -fsS --max-time 5 "http://127.0.0.1:$port/socket.io/?EIO=4&transport=polling" | grep -q '^0{"sid"'
inode=$(stat -c %i "$access")
offset=$(stat -c %s "$access")
switched=true
# The legacy socket fallback always targets 3000. Never send green traffic back to blue.
printf 'upstream lng_web_backend {\n    server 127.0.0.1:%s max_fails=0;\n}\n' "$port" > "$upstream"
sed -i 's|proxy_pass http://127.0.0.1:3000/health;|proxy_pass http://lng_web_backend/health;|' "$site"
route
wait_route "$slot"
replacing=true
if [[ "$oldSlot" == combined ]]; then
  pm2 delete "$oldApi"
else
  pm2 delete "$scheduler"
  pm2 delete "$worker"
fi
start "$release" "$slot" "$worker" worker
start "$release" "$slot" "$scheduler" scheduler
workerPid=$(pm2 pid "$worker")
schedulerPid=$(pm2 pid "$scheduler")
observation=60
untilTime=$((SECONDS + observation))
while true; do
  probe
  pm2 jlist | node "$health" pm2 "$slot" "$oldApi" "$pid" "$workerPid" "$schedulerPid"
  for role in api worker scheduler; do
    running=$(cat ".ready-$role")
    test "$(readlink -e "/proc/$running/cwd")" = "$release"
  done
  test "$(stat -c %i "$access")" = "$inode"
  test "$(stat -c %s "$access")" -ge "$offset"
  errors=$(tail -c "+$((offset + 1))" "$access" |
    awk '$7 ~ /^\/(api|socket[.]io)\// && $9 ~ /^5[0-9][0-9]$/ {n++} END {print n+0}')
  if (( errors >= 3 )); then echo "Observed $errors new backend HTTP 5xx responses" >&2; exit 1; fi
  if (( SECONDS >= untilTime )); then break; fi
  sleep 2
done
timeout 25 node "$health" dependencies "$since" >/dev/null
wait_route "$slot"
pm2 jlist | node "$health" pm2 "$slot" "$oldApi" "$pid" "$workerPid" "$schedulerPid"
link_current "$release"
ln -sfn "$old" "$base/previous.next"
mv -Tf "$base/previous.next" "$base/previous"
if [[ "$oldSlot" != combined ]]; then pm2 delete "$oldApi"; fi
pm2 save
trap - EXIT
