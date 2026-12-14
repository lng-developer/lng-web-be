const [combined] = require('./ecosystem.config').apps;
const slot = process.env.LNG_RELEASE_SLOT;
if (slot && !['blue', 'green'].includes(slot)) throw new Error('Unknown API slot');
const env = slot ? {
  ...combined.env,
  LNG_RELEASE_SLOT: slot,
  MAPPING_DURABLE_SIDE_EFFECTS_ENABLED: 'true',
  FINANCE_DURABLE_RECALCULATION_ENABLED: 'true',
  VENDOR_TRACKING_QUEUE_ENABLED: 'true',
} : combined.env;

const split = {
  ...combined,
  wait_ready: true,
  listen_timeout: 30_000,
  kill_timeout: 120_000,
};

module.exports = {
  apps: [
    {
      ...split,
      name: slot ? `lng-web-be-${slot}` : combined.name,
      ...(slot && process.env.PM2_HOME && {
        out_file: `${process.env.PM2_HOME}/logs/lng-web-be-out.log`,
        error_file: `${process.env.PM2_HOME}/logs/lng-web-be-error.log`,
      }),
      env: { ...env, RUNTIME_ROLE: 'api', ...(slot && { HOST: '127.0.0.1', PORT: slot === 'blue' ? '3000' : '3001' }) },
    },
    { ...split, name: 'lng-web-be-worker', script: 'src/workers/run.js', env: { ...env, RUNTIME_ROLE: 'worker' } },
    { ...split, name: 'lng-web-be-scheduler', script: 'src/schedulers/run.js', env: { ...env, RUNTIME_ROLE: 'scheduler' } },
  ],
};
