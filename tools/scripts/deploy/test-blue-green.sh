#!/usr/bin/env bash
# Run from the repository root on Linux with PM2, Nginx, OpenSSL, curl, Node and ss.
set -euo pipefail
tmp=$(mktemp -d)
export PM2_HOME="$tmp/pm2"
export APP_ENV=production NODE_ENV=production
test -n "$PM2_HOME" && [[ "$tmp" == /tmp/tmp.* ]]
test -z "$(ss -Hlt 'sport = :24371 or sport = :24372 or sport = :24373')"
cleanup() {
  rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then
    tail -n 180 "$tmp/trace" || true
    tail -n 20 "$tmp/nginx.log" || true
    tail -n 20 "$tmp/access.log" || true
  fi
  if [[ -f "$tmp/poll.pid" ]]; then kill "$(cat "$tmp/poll.pid")" 2>/dev/null || true; fi
  if [[ -f "$tmp/nginx.pid" ]]; then nginx -p "$tmp" -c nginx.conf -s quit; fi
  if [[ -f "$PM2_HOME/pm2.pid" ]]; then pm2 kill >/dev/null; fi
  rm -rf -- "$tmp"
  exit "$rc"
}
trap cleanup EXIT
mkdir -p "$tmp/legacy/src" "$tmp/live/releases" "$tmp/legacy/tools/scripts/deploy"
cp tools/scripts/deploy/production-health.js "$tmp/legacy/tools/scripts/deploy/"
cp ecosystem.config.js "$tmp/legacy/"
sed "s/'3000'/'24371'/g; s/'3001'/'24372'/g" ecosystem.split.config.js > "$tmp/legacy/ecosystem.split.config.js"
sed -e "s|/srv/lng-web-be-live|$tmp/live|g; s|/srv/lng-web-be|$tmp/legacy|g" \
  -e "s|/etc/nginx/sites-available/lng-web|$tmp/site|g; s|/etc/nginx/conf.d/lng-web-upstream.conf|$tmp/upstream|g" \
  -e "s|https://ecomatrix.lngmerch.co|https://127.0.0.1:24373|g; s|/var/log/nginx/access.log|$tmp/access.log|g" \
  -e "s|nginx -t|nginx -p $tmp -c nginx.conf -t|g; s|systemctl reload nginx|nginx -p $tmp -c nginx.conf -s reload|g" \
  -e 's/3000/24371/g; s/3001/24372/g; s/observation=60/observation=2/g; s/sleep 2/sleep 0.2/g' \
  tools/scripts/deploy/switch-production.sh > "$tmp/switch.sh"
if grep -Eq '/etc/nginx|systemctl|/srv/lng|/var/log/nginx|https://ecomatrix|127\.0\.0\.1:300[01]' "$tmp/switch.sh"; then exit 1; fi
cd "$tmp"
export CURL_CA_BUNDLE="$tmp/cert.pem"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 \
  -keyout key.pem -out cert.pem 2>/dev/null
mkdir -p legacy/src/config
cat > legacy/src/config/database.js <<'JS'
exports.connectDatabase = async () => ({ db: { command: async () => ({ ok: 1 }) } });
exports.disconnectDatabase = async () => {};
JS
cat > legacy/src/config/redis.js <<'JS'
exports.connectRedis = async () => ({ ping: async () => 'PONG', time: async () => ['123','0'], scan: async () => ['0', []] });
exports.disconnectRedis = async () => {};
JS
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
    // A draining Nginx worker can still serve one failed request after the slot header changes.
    if (req.url==='/api/mapping/health' && fs.existsSync('transient') && fs.existsSync('../test-failed/.ready-scheduler')) {
      fs.unlinkSync('transient');
      res.statusCode=503;
    }
    if (req.url==='/api/orders') res.statusCode=502;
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
for name in first second failed; do cp -r legacy "live/releases/test-$name"; done
echo 'upstream lng_web_backend { server 127.0.0.1:24371 max_fails=0; }' > upstream
cat > site <<'CONF'
server {
 listen 127.0.0.1:24373 ssl;
 ssl_certificate cert.pem;
 ssl_certificate_key key.pem;
 location = /health { proxy_pass http://127.0.0.1:24371/health; }
 location / { proxy_pass http://lng_web_backend; }
}
CONF
cat > nginx.conf <<'CONF'
pid nginx.pid;
error_log nginx.log;
events {}
http {
  access_log access.log;
  client_body_temp_path body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  uwsgi_temp_path uwsgi;
  scgi_temp_path scgi;
  include upstream;
  include site;
}
CONF
(cd legacy && pm2 start ecosystem.config.js) >trace
nginx -p "$tmp" -c nginx.conf
sleep 1
url=https://127.0.0.1:24373/health
test "$(curl -fsS "$url")" = combined
(while true; do curl -sS -o /dev/null --max-time 3 -w '%{http_code} %{time_total}\n' "$url" || echo failed; sleep 0.1; done) > probes &
echo "$!" > poll.pid
switch() { (cd "live/releases/test-$1" && DEPLOY_SHA=test DEPLOY_RUN_ID="$1" bash -ex "$tmp/switch.sh") >>trace 2>&1; }
touch live/releases/test-failed/unready
if switch failed; then echo 'accepted unhealthy API' >&2; exit 1; fi
rm live/releases/test-failed/unready
test "$(curl -fsS "$url")" = combined
switch first
test "$(curl -fsS "$url")" = green
switch second
test "$(curl -fsS "$url")" = blue
touch live/releases/test-failed/fail live/releases/test-second/transient
if switch failed; then echo 'expected rollback' >&2; exit 1; fi
test ! -f live/releases/test-second/transient
test "$(curl -fsS "$url")" = blue
test "$(readlink -e live/current)" = "$tmp/live/releases/test-second"
pm2 jlist | node -e '
const apps=JSON.parse(require("fs").readFileSync(0));
if (apps.length !== 3 || apps.some(x=>x.pm2_env.status!=="online" || !x.pm2_env.pm_cwd.endsWith("/test-second"))) process.exit(1);
console.log(apps.map(x=>x.name))'
rm live/releases/test-failed/fail live/releases/test-failed/.ready-*
# A failed consumer restore must not prevent restoring HTTPS to the healthy API.
pm2() {
  if [[ "$PWD" == */test-second && "$*" == 'start ecosystem.split.config.js --only lng-web-be-worker' ]]; then
    touch "$PM2_HOME/restore-failed"
    return 1
  fi
  command pm2 "$@"
}
export -f pm2
(
  for i in {1..200}; do
    if [[ -f live/releases/test-failed/.ready-scheduler ]]; then
      for j in 1 2 3; do curl -sS -o /dev/null "${url%/health}/api/orders"; done
      exit
    fi
    sleep 0.1
  done
  exit 1
) &
injector=$!
if switch failed; then echo 'accepted new HTTP 5xx errors' >&2; exit 1; fi
wait "$injector"
test -f "$PM2_HOME/restore-failed"
grep -q 'Observed 3 new backend HTTP 5xx responses' trace
grep -q 'Rollback incomplete' trace
test "$(curl -fsS "$url")" = blue
test "$(readlink -e live/current)" = "$tmp/live/releases/test-second"
awk '$1 != 200 {bad++} $2>max {max=$2} END {print NR,"probes",bad+0,"failures",max,"max seconds";exit (bad || NR<10)}' probes
