function toFulfillmentOrderDto(row, shopNames, children) {
  return {
    orderId: String(row._id.orderId),
    externalOrderId: row.externalOrderId || null,
    shopId: String(row._id.shopId),
    shopName: shopNames.get(String(row._id.shopId)) || null,
    itemCount: row.itemCount,
    updatedAt: row.updatedAt ?? null,
    lastSubmittedAt: row.lastSubmittedAt ?? null,
    lastShippedAt: row.lastShippedAt ?? null,
    submissions: children.submissions,
    shipments: children.shipments,
  };
}

module.exports = { toFulfillmentOrderDto };
