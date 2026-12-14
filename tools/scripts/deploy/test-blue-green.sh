#!/usr/bin/env bash
# Run from the repository root on Linux with PM2, Nginx, curl, Node and ss.
set -euo pipefail
tmp=$(mktemp -d)
export PM2_HOME="$tmp/pm2"
export APP_ENV=production NODE_ENV=production
test -n "$PM2_HOME" && [[ "$tmp" == /tmp/tmp.* ]]
test -z "$(ss -Hlt 'sport = :24371 or sport = :24372 or sport = :24373')"
cleanup() {
  rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then tail -22 "$tmp/trace" || true; fi
  if [[ -f "$tmp/poll.pid" ]]; then kill "$(cat "$tmp/poll.pid")" 2>/dev/null || true; fi
  if [[ -f "$tmp/nginx.pid" ]]; then nginx -p "$tmp" -c nginx.conf -s quit; fi
  if [[ -f "$PM2_HOME/pm2.pid" ]]; then pm2 kill >/dev/null; fi
  rm -rf -- "$tmp"
  exit "$rc"
}
trap cleanup EXIT
mkdir -p "$tmp/legacy/src" "$tmp/live/releases"
cp ecosystem.config.js "$tmp/legacy/"
sed "s/'3000'/'24371'/g; s/'3001'/'24372'/g" ecosystem.split.config.js > "$tmp/legacy/ecosystem.split.config.js"
sed -e "s|/srv/lng-web-be-live|$tmp/live|g; s|/srv/lng-web-be|$tmp/legacy|g" \
  -e "s|/etc/nginx/sites-available/lng-web|$tmp/site|g; s|/etc/nginx/conf.d/lng-web-upstream.conf|$tmp/upstream|g" \
  -e "s|https://ecomatrix.lngmerch.co|http://127.0.0.1:24373|g" \
  -e "s|nginx -t|nginx -p $tmp -c nginx.conf -t|g; s|systemctl reload nginx|nginx -p $tmp -c nginx.conf -s reload|g" \
  -e 's/3000/24371/g; s/3001/24372/g; s/{1..15}/{1..2}/g; s/sleep 2/sleep 0.2/g' \
  tools/scripts/deploy/switch-production.sh > "$tmp/switch.sh"
if grep -Eq '/etc/nginx|systemctl|/srv/lng|127\.0\.0\.1:300[01]' "$tmp/switch.sh"; then exit 1; fi
cd "$tmp"
cat > legacy/src/server.js <<'JS'
const fs = require('node:fs');
const {RUNTIME_ROLE:role,LNG_RELEASE_SLOT:slot,PORT}=process.env;
const ready=()=>{
  if(slot) fs.writeFileSync('.ready-'+role,String(process.pid));
  process.send?.('ready');
};
if (['combined','api'].includes(role)) {
  const server=require('node:http').createServer((req,res)=>{
    res.setHeader('X-LNG-Slot',slot||'combined');
    if (req.url.startsWith('/socket.io/')) return res.end('0{"sid":"probe"}');
    if (req.url==='/api/mapping/health' && fs.existsSync('unready')) res.statusCode=503;
    if (req.url==='/api/mapping/health' && fs.existsSync('fail') && fs.existsSync('.ready-scheduler')) res.statusCode=503;
    res.end(slot||'combined');
  });
  setTimeout(()=>server.listen(slot?Number(PORT):24371,'127.0.0.1',ready),600);
} else {
  setInterval(()=>{},5000);
  ready();
}
JS
mkdir -p legacy/src/{workers,schedulers}
for name in workers schedulers; do echo "require('../server')" > "legacy/src/$name/run.js"; done
for name in first second failed; do cp -r legacy "live/releases/$name"; done
echo 'upstream lng_web_backend { server 127.0.0.1:24371 max_fails=0; }' > upstream
cat > site <<'CONF'
server {
 listen 127.0.0.1:24373;
 location = /health { proxy_pass http://127.0.0.1:24371/health; }
 location / { proxy_pass http://lng_web_backend; }
}
CONF
printf 'pid nginx.pid; error_log nginx.log; events {} http { access_log off; include upstream; include site; }\n' > nginx.conf
(cd legacy && pm2 start ecosystem.config.js) >trace
nginx -p "$tmp" -c nginx.conf
sleep 1
url=http://127.0.0.1:24373/health
test "$(curl -fsS "$url")" = combined
(while true; do curl -sS -o /dev/null --max-time 3 -w '%{http_code} %{time_total}\n' "$url" || echo failed; sleep 0.1; done) > probes &
echo "$!" > poll.pid
switch() { (cd "live/releases/$1" && bash -ex "$tmp/switch.sh") >>trace 2>&1; }
touch live/releases/failed/unready
if switch failed; then echo 'accepted unhealthy API' >&2; exit 1; fi
rm live/releases/failed/unready
test "$(curl -fsS "$url")" = combined
switch first
test "$(curl -fsS "$url")" = green
switch second
test "$(curl -fsS "$url")" = blue
touch live/releases/failed/fail
if switch failed; then echo 'expected rollback' >&2; exit 1; fi
test "$(curl -fsS "$url")" = blue
test "$(readlink -e live/current)" = "$tmp/live/releases/second"
pm2 jlist | node -e '
const apps=JSON.parse(require("fs").readFileSync(0));
if (apps.length !== 3 || apps.some(x=>x.pm2_env.status!=="online" || !x.pm2_env.pm_cwd.endsWith("/second"))) process.exit(1);
console.log(apps.map(x=>x.name))'
awk '$1 != 200 {bad++} $2>max {max=$2} END {print NR,"probes",bad+0,"failures",max,"max seconds";exit (bad || NR<10)}' probes
