const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const OrderTimeline = require('../models/orderTimeline.model');

const automaticMappingRecheck = {
  eventType: orderTimelineEventTypes.FULFILLMENT_PLAN_RECHECKED,
  source: orderTimelineSources.MAPPING,
  actorId: null,
};

async function create(payload, { session } = {}) {
  if (session) {
    const [timeline] = await OrderTimeline.create([payload], { session });
    return timeline.toObject();
  }
  const timeline = await OrderTimeline.create(payload);
  return timeline.toObject();
}

async function createOnce(payload, { session } = {}) {
  return OrderTimeline.findOneAndUpdate(
    { idempotencyKey: payload.idempotencyKey },
    { $setOnInsert: payload },
    { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, runValidators: true, session },
  ).lean();
}

async function listByOrder(orderId, { page = 1, limit = 20 } = {}) {
  const filter = { orderId, $nor: [automaticMappingRecheck] };
  const [items, total] = await Promise.all([
    OrderTimeline.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    OrderTimeline.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listByOrderItem(orderItemId, { page = 1, limit = 20 } = {}) {
  const filter = { orderItemId, $nor: [automaticMappingRecheck] };
  const [items, total] = await Promise.all([
    OrderTimeline.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    OrderTimeline.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listByShop(shopId, { page = 1, limit = 20 } = {}) {
  const filter = { shopId };
  const [items, total] = await Promise.all([
    OrderTimeline.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    OrderTimeline.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listQuantityUpdates(orderItemIds, { session } = {}) {
  const query = OrderTimeline.find({ orderItemId: { $in: orderItemIds }, eventType: 'ORDER_ITEM_QUANTITY_UPDATED' })
    .select('orderItemId metadata.previousQuantity').sort({ createdAt: 1, _id: 1 });
  if (session) query.session(session);
  return query.lean();
}

async function hasShipmentTrackingEvent(orderItemId) {
  return Boolean(await OrderTimeline.findOne({
    orderItemId,
    source: 'SHIPMENT',
    eventType: 'TRACKING_AVAILABLE',
    'metadata.trackingNumber': /\S/,
  }).select('_id').lean());
}

async function firstTrackingDates(shipments) {
  const expected = new Map(shipments.map(row => [String(row._id), row]));
  const events = await OrderTimeline.find({
    orderId: { $in: shipments.map(row => row.orderId) },
    source: 'SHIPMENT', eventType: 'TRACKING_AVAILABLE',
    'metadata.trackingNumber': { $in: shipments.map(row => row.trackingNumber) },
  }).select('shopId orderId idempotencyKey metadata.trackingNumber createdAt').lean();
  const dates = new Map();
  for (const event of events) {
    const id = /^SHIPMENT_TRACKING_AVAILABLE:([a-f0-9]{24}):/.exec(event.idempotencyKey)?.[1];
    const row = expected.get(id);
    if (!row || String(row.shopId) !== String(event.shopId) || String(row.orderId) !== String(event.orderId)
      || event.metadata?.trackingNumber !== row.trackingNumber || !event.createdAt) continue;
    if (!dates.has(id) || event.createdAt < dates.get(id)) dates.set(id, event.createdAt);
  }
  return dates;
}

module.exports = {
  firstTrackingDates,
  hasShipmentTrackingEvent,
  listQuantityUpdates,
  create,
  createOnce,
  listByOrder,
  listByOrderItem,
  listByShop,
};
