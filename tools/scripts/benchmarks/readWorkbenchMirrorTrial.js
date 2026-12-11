// Run one fixed read in a new process. This CLI never routes application traffic.
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const mongoose = require('mongoose');
const { fields, isReady, localUri } = require('./workbenchMirrorTrial');
const config = require('../../../src/config');
const orders = require('../../../src/modules/order/services/orderQuery.service');
const production = require('../../../src/modules/production/services/productionTask.service');
const design = require('../../../src/modules/design/services/designTask.service');
const listings = require('../../../src/modules/catalog/services/listing.service');

const actor = { system: true, roles: ['SUPER_ADMIN'], permissions: [
  'ORDERS:READ', 'PRODUCTION:READ', 'DESIGN:READ', 'CATALOG:READ', 'PRODUCTION_TASKS:READ', 'DESIGN_TASKS:READ',
] };
const page = { page: 1, limit: 50, salesChannelCode: 'AMAZON' };

function read(screen, from, to) {
  switch (screen) {
    case 'Orders': {
      const dateFrom = new Date(from);
      const dateTo = new Date(to);
      if (![dateFrom, dateTo].every(date => Number.isFinite(date.getTime())) || dateFrom > dateTo) {
        throw new Error('Supply the Orders date bounds in ISO format');
      }
      return orders.listOrderWorkbench({ ...page, dateFrom, dateTo }, actor);
    }
    case 'Production': return production.listTasks({ ...page, view: 'SCALE', sort: 'urgency', psdReadyOnly: true }, actor);
    case 'Design': return design.listTasks({ ...page, taskType: 'PSD_TEMPLATE', view: 'table', sortBy: 'urgency', requireAsin: true }, actor);
    case 'Listings': return listings.listListings(page, actor);
    default: throw new Error('Unknown screen');
  }
}

async function run() {
  const [socket, screen, from, to] = process.argv.slice(2);
  const options = { autoCreate: false, autoIndex: false, monitorCommands: true };
  const start = performance.now();
  let result, source = 'Atlas', reason = 'direct', serviceStart = start;
  if (socket !== 'atlas') {
    try {
      await mongoose.connect(localUri(socket), { ...options, serverSelectionTimeoutMS: 500 });
      serviceStart = performance.now();
      const meta = mongoose.connection.db.collection('_trial_state');
      const before = await meta.findOne({ _id: 'mirror' });
      if (isReady(before)) {
        // The Unix socket can carry the entire page in one reply.
        process.env.MONGO_PAGE_READ_STRATEGY = 'direct';
        let covered = true;
        mongoose.connection.getClient().on('commandStarted', ({ commandName, command }) => {
          const name = command[commandName];
          if (['find', 'aggregate', 'count', 'distinct'].includes(commandName) && name !== '_trial_state' && !Object.hasOwn(fields, name)) covered = false;
        });
        const candidate = await read(screen, from, to);
        const after = await meta.findOne({ _id: 'mirror' });
        if (covered && isReady(after) && before.generation === after.generation) {
          result = candidate;
          source = 'VPS';
          reason = 'fresh';
        } else reason = covered ? 'changed-during-read' : 'missing-collection';
      } else reason = 'unready-or-late';
    } catch { reason = 'local-read-failed'; }
  }
  if (!result) {
    delete process.env.MONGO_PAGE_READ_STRATEGY;
    await mongoose.disconnect();
    await mongoose.connect(config.database.uri, options);
    if (socket === 'atlas') serviceStart = performance.now();
    result = await read(screen, from, to);
  }
  const end = performance.now();
  console.log(JSON.stringify({ screen, source, reason, rows: result.items.length,
    serviceMs: Math.round(end - serviceStart), withConnectionMs: Math.round(end - start),
    digest: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
  }));
}

if (require.main === module) run().catch(error => {
  process.stderr.write('Trial read failed: ' + (error.code || error.name) + '\n');
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
