const { orderItemStatuses, orderStatuses } = require('../constants/orderStatuses');

function trackingSlaPageStages({ direction, itemStatusPath, offset, limit }) {
  const closedStatuses = [orderStatuses.SHIPPED, orderStatuses.CANCELLED, orderStatuses.REFUNDED, orderStatuses.FAILED];
  const hasDeadline = { $eq: [{ $type: '$shipByDate' }, 'date'] };
  return [
    { $set: { trackingPending: { $and: [
      { $not: [{ $in: ['$status', closedStatuses] }] },
      { $in: [orderItemStatuses.TRACKING_PENDING, { $ifNull: [itemStatusPath, []] }] },
    ] } } },
    { $set: {
      trackingSlaDate: { $cond: [{ $and: ['$trackingPending', hasDeadline] }, '$shipByDate', null] },
      trackingSlaMissing: { $and: ['$trackingPending', { $not: [hasDeadline] }] },
    } },
    { $sort: { trackingPending: -1, trackingSlaMissing: 1, trackingSlaDate: direction, orderedAt: -1, _id: -1 } },
    { $skip: offset },
    { $limit: limit },
    { $unset: ['trackingPending', 'trackingSlaMissing', 'trackingSlaDate'] },
  ];
}

module.exports = { trackingSlaPageStages };
