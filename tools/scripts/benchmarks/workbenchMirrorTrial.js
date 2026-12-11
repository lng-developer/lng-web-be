// Isolated read-only-source experiment for the four workbench list services.
// Start with an empty local mongod listening only on a private Unix socket.
const fs = require('node:fs');
const { MongoClient } = require('mongoose').mongo;

const databaseName = 'workbench_read_trial';
const fields = {
  orderworkbenchprojections: null, productiontasks: null, designtasks: null, listings: null,
  listingvariants: null,
  vendorsubmissions: 'productionTaskId updatedAt status submittedAt failedAt failureReason',
  shops: 'name status',
  hremployeeprofiles: 'accountId employeeCode fullName departmentId teamId status isDeleted isProfileUpdated avatarAssetId avatarUrl',
  mediaassets: 'originalFilename mimeType size createdAt',
  vendorcostcenters: 'metadata.burgerprints.partnerName',
  orderitems: 'listingId orderId quantity createdAt',
};
const maxLagMs = 3000;

function localUri(socket) {
  if (!socket?.startsWith('/') || !fs.statSync(socket).isSocket() || (fs.statSync(socket).mode & 0o077)) {
    throw new Error('A private Unix socket is required');
  }
  return 'mongodb://' + encodeURIComponent(socket) + '/' + databaseName;
}

function projection(name) {
  return fields[name] ? Object.fromEntries(fields[name].split(' ').map(key => [key, 1])) : undefined;
}

function isReady(state, now = Date.now()) {
  const age = now - state?.checkedAt?.getTime();
  return state?.ready === true && age >= 0 && age <= maxLagMs;
}

async function copyCollection(source, local, name) {
  const cursor = source.collection(name).find({}, { projection: projection(name) }).sort({ _id: 1 }).batchSize(128);
  let batch = [];
  for await (const row of cursor) {
    batch.push(row);
    if (batch.length === 128) {
      await local.collection(name).insertMany(batch);
      batch = [];
    }
  }
  if (batch.length) await local.collection(name).insertMany(batch);
}

// Advance the checkpoint only after the local write has completed. A fresh read
// by ID also handles deletes, replacements, and multiple edits during the copy.
async function applyChange(source, local, change) {
  if (!['insert', 'update', 'replace', 'delete'].includes(change.operationType)) {
    throw new Error('Collection topology changed; rebuild this trial database');
  }
  const name = change.ns.coll;
  if (!Object.hasOwn(fields, name)) return;
  const key = { _id: change.documentKey._id };
  const row = await source.collection(name).findOne(key, { projection: projection(name) });
  if (row) await local.collection(name).replaceOne(key, row, { upsert: true });
  else await local.collection(name).deleteOne(key);
}

async function synchronize(source, local, stopping) {
  const state = local.collection('_trial_state');
  if ((await local.listCollections({}, { nameOnly: true }).toArray()).length) throw new Error('Trial database must be empty');
  await state.insertOne({ _id: 'mirror', ready: false, generation: 0 });
  // Project away update payloads. Database-wide DDL invalidates the copy.
  const pipeline = [{ $match: { $or: [
    { 'ns.coll': { $in: Object.keys(fields) } },
    { operationType: { $in: ['invalidate', 'drop', 'rename', 'dropDatabase'] } },
  ] } }, { $project: { documentKey: 1, operationType: 1, ns: 1 } }];
  const options = { maxAwaitTimeMS: 250, batchSize: 64 };
  const start = source.watch(pipeline, options);
  let resumeAfter;
  try {
    await start.tryNext();
    resumeAfter = start.resumeToken;
    if (!resumeAfter) throw new Error('Source did not provide a change stream checkpoint');
  } finally { await start.close(); }
  // Capture mutations from before the first copy, including those to collections copied last.
  const names = Object.keys(fields);
  for (let i = 0; i < names.length; i += 2) {
    await Promise.all(names.slice(i, i + 2).map(name => copyCollection(source, local, name)));
    if (stopping()) return;
  }
  // These indexes belong only to the disposable local copy.
  const indexes = [
    ['orderworkbenchprojections', { salesChannelCode: 1, orderedAt: -1, _id: -1 }],
    ['orderitems', { listingId: 1 }], ['productiontasks', { blockers: 1 }],
    ['productiontasks', { orderItemId: 1 }], ['vendorsubmissions', { productionTaskId: 1, updatedAt: -1, _id: -1 }],
    ['listings', { salesChannelCode: 1, createdAt: -1, _id: -1 }],
  ];
  for (const [name, key] of indexes) await local.collection(name).createIndex(key);
  const stream = source.watch(pipeline, { ...options, resumeAfter });
  let ready = false;
  try {
    while (!stopping()) {
      const started = Date.now();
      const change = await stream.tryNext();
      if (stream.closed || !stream.resumeToken) throw new Error('Lost source checkpoint');
      if (change) {
        if (ready) await state.updateOne({ _id: 'mirror' }, { $set: { ready: false }, $inc: { generation: 1 } });
        ready = false;
        await applyChange(source, local, change);
      } else if (Date.now() - started < maxLagMs) {
        await state.updateOne({ _id: 'mirror' }, { $set: { ready: true, checkedAt: new Date(started) } });
        ready = true;
      }
    }
  } finally {
    await state.updateOne({ _id: 'mirror' }, { $set: { ready: false }, $inc: { generation: 1 } });
    await stream.close();
  }
}

async function main() {
  const source = new MongoClient(require('../../../src/config').database.uri, { readPreference: 'primary', readConcern: { level: 'majority' } });
  const local = new MongoClient(localUri(process.argv[2]));
  let stopped = false;
  process.once('SIGTERM', () => { stopped = true; });
  process.once('SIGINT', () => { stopped = true; });
  try {
    await Promise.all([source.connect(), local.connect()]);
    await synchronize(source.db(), local.db(), () => stopped);
  } finally { await Promise.all([source.close(), local.close()]); }
}

if (require.main === module) main().catch(error => {
  // Driver messages may include connection details; only print the error class/code.
  process.stderr.write('Mirror stopped: ' + (error.code || error.name) + '\n');
  process.exitCode = 1;
});

module.exports = { applyChange, fields, isReady, localUri, synchronize };
