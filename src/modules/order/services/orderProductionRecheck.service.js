const logger = require('../../../shared/utils/logger');
const orderItemRepository = require('../repositories/orderItem.repository');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

async function recheckProductionForOrder(orderId, authContext = {}, source = 'ORDER_UNBLOCKED', {
  existingOnly = false, onlyItemId, onlyItemIds = onlyItemId ? new Set([String(onlyItemId)]) : null,
} = {}) {
  const productionPublic = require('../../production/public');
  const orderItemIds = existingOnly
    ? (await productionPublic.getTasksByOrderId(orderId, { system: true }))
      .filter((task) => task.status !== 'CANCELLED')
      .map((task) => String(task.orderItemId))
    : (await orderItemRepository.listAllByOrder(orderId)).map(toId);
  const result = { checked: orderItemIds.length, rechecked: 0, failed: 0, failures: [] };

  for (const orderItemId of orderItemIds) {
    if (onlyItemIds && !onlyItemIds.has(orderItemId)) { result.checked -= 1; continue; }
    try {
      const context = { ...authContext, system: true, source };
      if (existingOnly) {
        const task = await productionPublic.createOrRecheckTaskForOrderItem(orderItemId, context, {
          existingOnly: true,
          includeDisplayDetails: false,
        });
        if (!task) continue;
      } else {
        await productionPublic.createOrRecheckTaskForOrderItem(orderItemId, context);
      }
      result.rechecked += 1;
    } catch (error) {
      result.failed += 1;
      result.failures.push({
        orderItemId,
        code: error?.code || 'PRODUCTION_RECHECK_FAILED',
        message: error?.message || 'Production recheck failed',
      });
      const message = existingOnly
        ? 'Production recheck after opening order case skipped'
        : 'Production recheck after order unblock skipped';
      logger.warn(message, { orderId, orderItemId, source, error });
    }
  }

  return result;
}

module.exports = {
  recheckProductionForOrder,
};
