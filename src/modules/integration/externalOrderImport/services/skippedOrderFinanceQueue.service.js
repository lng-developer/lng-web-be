const { createQueue, createWorker } = require('../../../../config/queue');
const orderPublic = require('../../../order/public');

const QUEUE_NAME = 'external-order-skipped-finance';
let queue;

async function enqueueSkippedOrderFinance(importJobId, orders) {
  if (!queue) queue = createQueue(QUEUE_NAME);
  await queue.addBulk(orders.map(({ orderId }) => ({
    name: 'relink-order-finance',
    data: { orderId: String(orderId) },
    opts: {
      jobId: `skipped-finance-${importJobId}-${orderId}`,
      attempts: 4,
      backoff: { type: 'exponential', delay: 30000 },
      removeOnComplete: { age: 7 * 24 * 60 * 60 },
      removeOnFail: false,
    },
  })));
}

function startSkippedOrderFinanceWorker() {
  return createWorker(QUEUE_NAME, (job) => orderPublic.relinkImportedOrderFinance(job.data.orderId));
}

module.exports = { enqueueSkippedOrderFinance, startSkippedOrderFinanceWorker };
