const { createScheduledRunTracker } = require('../../../shared/utils/scheduledRunTracker');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const notificationPublic = require('../../notification/public');
const organizationPublic = require('../../organization/public');
const logger = require('../../../shared/utils/logger');
const { withDistributedLock } = require('../../../shared/utils/distributedLock');

let timer = null;
let running = false;
const runs = createScheduledRunTracker();
const SCANNER_LOCK_KEY = 'scheduler:order_tracking_deadline';
const SCANNER_LOCK_TTL_MS = 120000;
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

const MAX_DELIVERY_KEYS = 20000;
let deliveryDay;
let deliveredKeys;

function deadlineStage(hoursLeft) {
  if (hoursLeft <= 0) return { type: 'ORDER_TRACKING_OVERDUE', title: 'overdue', count: 'overdue' };
  if (hoursLeft <= 24) return { type: 'ORDER_TRACKING_DUE_24H', title: 'due in 24h', count: 'due24h' };
  if (hoursLeft <= 48) return { type: 'ORDER_TRACKING_DUE_48H', title: 'due in 48h', count: 'due48h' };
  return null;
}

async function scanOrderTrackingDeadlines({ now = new Date() } = {}) {
  const baseTime = new Date(now);
  const dayKey = baseTime.toISOString().slice(0, 10);
  if (dayKey !== deliveryDay) {
    deliveryDay = dayKey;
    deliveredKeys = new Set();
  }
  // Mongo's unique key still protects concurrent workers, cold starts and evicted entries.
  const confirmed = deliveredKeys;
  const cutoffDate = new Date(baseTime.getTime() + 48 * 3600000);
  const candidates = await orderRepository.findTrackingDeadlineCandidates({ cutoffDate });
  const result = { scanned: candidates.length, due48h: 0, due24h: 0, overdue: 0, notified: 0, alreadyDelivered: 0 };
  const leadersByStaffGroup = new Map();
  const pending = [];

  for (const order of candidates) {
    const stage = deadlineStage((new Date(order.shipByDate) - baseTime) / 3600000);
    if (!stage) continue;
    const staffIds = [...new Set((order.assignedStaffIds || []).filter(Boolean).map(String))].sort();
    const recipients = new Set(staffIds);
    if (stage.count !== 'due48h' && staffIds.length) {
      const groupKey = JSON.stringify(staffIds);
      try {
        if (!leadersByStaffGroup.has(groupKey)) {
          leadersByStaffGroup.set(groupKey, await organizationPublic.listLeadersForAccountIds(staffIds));
        }
        for (const id of leadersByStaffGroup.get(groupKey)) recipients.add(String(id));
      } catch (error) {
        logger.warn('order_tracking_deadline_leader_lookup_failed', { orderId: order._id, error: error.message });
      }
    }
    const missing = [];
    for (const recipientAccountId of recipients) {
      const deduplicationKey = `${stage.type}:${order._id}:${recipientAccountId}:${dayKey}`;
      if (confirmed.has(deduplicationKey)) result.alreadyDelivered++;
      else missing.push({ recipientAccountId, deduplicationKey });
    }
    if (missing.length) pending.push({ order, stage, missing });
  }

  if (!pending.length) return result;
  const fulfilled = new Set(await orderItemRepository.findFullyFulfilledOrderIds(pending.map(({ order }) => order._id)));
  for (const { order, stage, missing } of pending) {
    if (fulfilled.has(String(order._id))) continue;
    result[stage.count]++;
    const label = order.externalOrderId || order._id;
    const formattedDate = new Date(order.shipByDate).toISOString().slice(0, 10);
    for (const { recipientAccountId, deduplicationKey } of missing) {
      try {
        const delivery = await notificationPublic.notify({
          recipientAccountId, deduplicationKey, type: stage.type,
          title: `Order tracking ${stage.title}: ${label}`,
          message: `Order ${label} has shipByDate on ${formattedDate} but is missing tracking.`,
          relatedResource: { type: 'order', id: String(order._id) },
        });
        if (delivery.delivered) {
          if (confirmed.size >= MAX_DELIVERY_KEYS) confirmed.delete(confirmed.values().next().value);
          confirmed.add(deduplicationKey);
          result.notified++;
        }
      } catch (error) {
        logger.warn('order_tracking_deadline_notify_failed', { recipientAccountId, orderId: order._id, error: error.message });
      }
    }
  }
  return result;
}

async function runOnce() {
  if (running) return null;
  return withDistributedLock(SCANNER_LOCK_KEY, SCANNER_LOCK_TTL_MS, async () => {
    if (running) return null;
    running = true;
    try {
      const result = await scanOrderTrackingDeadlines();
      logger.info('order_tracking_deadline_scan_completed', result);
      return result;
    } catch (error) {
      logger.warn('order_tracking_deadline_scan_failed', { error });
      return null;
    } finally {
      running = false;
    }
  });
}

function startOrderTrackingDeadlineScheduler(intervalMs = DEFAULT_INTERVAL_MS) {
  if (timer) return timer;
  timer = setInterval(() => {
    return runs.track(runOnce().catch((error) => logger.warn('order_tracking_deadline_scheduler_error', { error })));
  }, intervalMs);
  timer.unref?.();
  logger.info('order_tracking_deadline_scheduler_started', { intervalMs });
  return timer;
}

function stopOrderTrackingDeadlineScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
    logger.info('order_tracking_deadline_scheduler_stopped');
  }
  return runs.drain();
}

module.exports = {
  scanOrderTrackingDeadlines,
  runOnce,
  startOrderTrackingDeadlineScheduler,
  stopOrderTrackingDeadlineScheduler,
};
