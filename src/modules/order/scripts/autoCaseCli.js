const mongoose = require('mongoose');
const config = require('../../../config');
const { parseArgs } = require('node:util');
const { connectRedis, disconnectRedis } = require('../../../config/redis');
const { createHash } = require('node:crypto');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const target = () => hash([config.env, mongoose.connection.host, mongoose.connection.port, mongoose.connection.name]);
const internalId = /^[0-9a-f]{24}$/i;

function parseOptions(args, indexes = false) {
  const flags = { apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' } };
  const strings = Object.fromEntries(['shop', 'run-id', 'limit', 'cursor', 'manifest'].map(name => [name, { type: 'string' }]));
  const { values } = parseArgs({ args, options: indexes ? flags : { ...flags, ...strings } });
  const { shop: shopId, 'run-id': runId, manifest, apply = false, cursor } = values;
  const limit = Number(values.limit || 100);
  if (apply && values['dry-run']) throw new Error('Choose one execution mode');
  if (indexes) return { apply };
  if (!internalId.test(shopId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(runId || '') || (cursor && !internalId.test(cursor))
    || !Number.isInteger(limit) || limit < 1 || limit > 500 || (apply && !manifest)) throw new Error('Invalid Auto Case arguments');
  return { shopId, runId, limit, cursor, manifest, apply };
}

async function runCli(work, { indexes = false, readOnly = false } = {}) {
  try {
    const options = parseOptions(process.argv.slice(2), indexes);
    if (readOnly && options.apply) throw new Error('Read-only command');
    mongoose.set('autoCreate', false);
    mongoose.set('autoIndex', false);
    await mongoose.connect(config.database.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    process.stderr.write(JSON.stringify({ database: mongoose.connection.name, env: config.env, apply: options.apply }) + '\n');
    if (options.apply && !indexes) {
      if (!config.redis.enabled) throw new Error('Distributed lock unavailable');
      await connectRedis();
    }
    process.stdout.write(JSON.stringify(await work(options)) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ failed: true, code: error.code || error.name }) + '\n');
    process.exitCode = 1;
  } finally {
    await disconnectRedis();
    await mongoose.disconnect();
  }
}
module.exports = { parseOptions, hash, target, runCli };
