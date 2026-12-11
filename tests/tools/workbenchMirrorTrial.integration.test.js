const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongoose').mongo;
const { synchronize, isReady } = require('../../tools/scripts/benchmarks/workbenchMirrorTrial');

jest.setTimeout(60000);

async function until(check) {
  const deadline = Date.now() + 15000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for mirror');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

test('copies only read fields, catches up after edits and deletion, and closes its readiness lease', async () => {
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = new MongoClient(replica.getUri());
  let stop = false, job;
  try {
    await client.connect();
    const source = client.db('source'), local = client.db('trial');
    const id = new ObjectId();
    const shops = source.collection('shops'), copy = local.collection('shops');
    await shops.insertOne({ _id: id, name: 'First', privateNote: 'excluded' });
    job = synchronize(source, local, () => stop);
    const state = () => local.collection('_trial_state').findOne({ _id: 'mirror' });
    await until(async () => isReady(await state()));
    expect(await copy.findOne({ _id: id })).toEqual({ _id: id, name: 'First' });
    expect(isReady(await state(), Date.now() + 10000)).toBe(false);
    await shops.updateOne({ _id: id }, { $set: { name: 'Second' } });
    await until(async () => (await copy.findOne({ _id: id }))?.name === 'Second' && isReady(await state()));
    expect((await state()).generation).toBeGreaterThan(0);
    const other = await shops.insertOne({ name: 'Inserted later' });
    await until(() => copy.findOne({ _id: other.insertedId }));
    await shops.deleteOne({ _id: id });
    await until(async () => !(await copy.findOne({ _id: id })) && isReady(await state()));
    stop = true;
    await job;
    expect(isReady(await state())).toBe(false);
    await expect(synchronize(source, local, () => true)).rejects.toThrow('empty');
  } finally {
    stop = true;
    try { await job; } finally { await client.close(); await replica.stop(); }
  }
});
