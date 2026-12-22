const fs = require('node:fs');

// BullMQ's stalled set includes healthy jobs. Inspect emitted events and check
// active membership and locks atomically, without returning job data to Node.
const queueHealth = `
  local active = redis.call('LRANGE', KEYS[2], 0, 128)
  if #active > 128 then return 'overflow' end
  for _, id in ipairs(active) do
    if string.sub(id, 1, 2) ~= '0:' and redis.call('EXISTS', ARGV[2] .. id .. ':lock') == 0 then
      return 'lockless'
    end
  end
  local events = redis.call('XRANGE', KEYS[1], ARGV[1], '+', 'COUNT', 256)
  for _, entry in ipairs(events) do
    local fields = entry[2]
    for i = 1, #fields, 2 do
      if fields[i] == 'event' and fields[i+1] == 'stalled' then return 'stalled' end
    end
  end
  if #events == 256 then return '(' .. events[256][1] end
  return 'ok'
`;

async function checkDependencies(db, redis, since) {
  if ((await db.command({ ping: 1 })).ok !== 1) throw new Error('Mongo ping failed');
  if (await redis.ping() !== 'PONG') throw new Error('Redis ping failed');
  const [seconds, micros] = await redis.time();
  const now = String(Number(seconds) * 1000 + Math.floor(Number(micros) / 1000));
  let cursor = '0';
  let remaining = 1000;
  do {
    if (!remaining--) throw new Error('Redis scan limit exceeded');
    const [next, streams] = await redis.scan(cursor, 'MATCH', 'bull:*:events', 'COUNT', 500);
    cursor = next;
    for (const stream of streams) {
      const prefix = stream.slice(0, -'events'.length);
      let from = since || now;
      for (let page = 0; page < 40; page++) {
        const result = await redis.call('EVAL_RO', queueHealth, 2, stream, prefix + 'active', from, prefix);
        if (result === 'ok') break;
        if (!/^\(\d+-\d+$/.test(result) || page === 39) throw new Error('BullMQ check failed');
        from = result;
      }
    }
  } while (cursor !== '0');
  return now;
}

function verifyProcesses(apps, release, slot, oldApi, pids) {
  const expected = new Map([
    [`lng-web-be-${slot}`, 'api'],
    ['lng-web-be-worker', 'worker'],
    ['lng-web-be-scheduler', 'scheduler'],
  ]);
  const byRole = { api: pids[0], worker: pids[1], scheduler: pids[2] };
  let standby = oldApi !== 'lng-web-be';
  for (const { name, pid, pm2_env: env } of apps) {
    if (!/^lng-web-be($|-)/.test(name)) continue;
    if (standby && name === oldApi && env.RUNTIME_ROLE === 'api') {
      standby = false;
      continue;
    }
    const role = expected.get(name);
    if (!role || env.RUNTIME_ROLE !== role || env.pm_cwd !== release || env.LNG_RELEASE_SLOT !== slot
        || env.status !== 'online' || env.restart_time !== 0 || pid !== byRole[role]) {
      throw new Error('Unexpected PM2 process or restart');
    }
    expected.delete(name);
  }
  if (expected.size) throw new Error('Missing PM2 process');
}

async function main() {
  const [mode, arg, oldApi, ...pids] = process.argv.slice(2);
  if (mode === 'pm2') {
    verifyProcesses(JSON.parse(fs.readFileSync(0, 'utf8')), process.cwd(), arg, oldApi, pids.map(Number));
    return;
  }
  if (mode !== 'dependencies') throw new Error('Unknown health check');
  const { connectDatabase, disconnectDatabase } = require('../../../src/config/database');
  const { connectRedis, disconnectRedis } = require('../../../src/config/redis');
  try {
    const { db } = await connectDatabase();
    const redis = await connectRedis();
    process.stdout.write(await checkDependencies(db, redis, arg));
  } finally {
    await Promise.all([disconnectRedis(), disconnectDatabase()]);
  }
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(process.argv[2] === 'pm2' ? 'Unhealthy PM2 release\n' : 'Mongo, Redis or BullMQ health check failed\n');
    process.exitCode = 1;
  });
}

module.exports = { checkDependencies, verifyProcesses };
