const rawRecords = require('../repositories/externalOrderRawRecord.repository');

// A production blocker (for example a missing PSD) is independent of the completed mapping.
async function resolveManualMapping(plan, task) {
  if (plan?.status !== 'READY' || plan.selectionMode !== 'MANUAL' || !plan.resolvedAt
    || !plan.id || !plan.orderId || !plan.orderItemId || !task?.id
    || plan.id !== task.fulfillmentPlanId || plan.orderItemId !== task.orderItemId
    || !plan.vendorProduct?.id || plan.vendorProduct.id !== task.vendorProduct?.id
    || !plan.vendorCostCenter?.id || plan.vendorCostCenter.id !== task.vendorCostCenter?.id) return 0;
  return rawRecords.completeManualMapping(plan, task.id);
}

async function reconcileMappingReviews({ afterId, limit = 50 } = {}) {
  const rows = await rawRecords.listMappingReviews({ afterId, limit });
  if (!rows.length) return { completed: 0, nextId: null };
  const ids = [...new Set(rows.map(row => String(row.orderItemId)))];
  const auth = { system: true, source: 'POST_IMPORT_RECOVERY' };
  const [plans, tasks] = await Promise.all([
    require('../../../mapping/public').listFulfillmentPlansByOrderItemIds(ids, auth),
    require('../../../production/public').listWorkbenchTaskSummariesByOrderItemIds(ids, auth),
  ]);
  const tasksByItem = new Map(tasks.map(task => [task.orderItemId, task]));
  let completed = 0;
  for (const plan of plans) {
    completed += await resolveManualMapping(plan, tasksByItem.get(plan.orderItemId));
  }
  return { completed, nextId: rows.length === limit ? rows.at(-1)._id : null };
}

module.exports = { resolveManualMapping, reconcileMappingReviews };
