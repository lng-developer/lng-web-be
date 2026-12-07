function toFulfillmentOrderDto(row, shopNames, children) {
  let lastTrackingCheckedAt = null;
  for (const shipment of children.shipments) {
    if (!shipment.isCurrent || !shipment.lastCheckedAt) continue;
    if (!lastTrackingCheckedAt || new Date(shipment.lastCheckedAt) > new Date(lastTrackingCheckedAt)) {
      lastTrackingCheckedAt = shipment.lastCheckedAt;
    }
  }
  return {
    orderId: String(row._id.orderId),
    externalOrderId: row.externalOrderId || null,
    shopId: String(row._id.shopId),
    shopName: shopNames.get(String(row._id.shopId)) || null,
    itemCount: row.itemCount,
    updatedAt: row.updatedAt ?? null,
    lastSubmittedAt: row.lastSubmittedAt ?? null,
    lastShippedAt: row.lastShippedAt ?? null,
    lastTrackingCheckedAt,
    submissions: children.submissions,
    shipments: children.shipments,
  };
}

module.exports = { toFulfillmentOrderDto };
