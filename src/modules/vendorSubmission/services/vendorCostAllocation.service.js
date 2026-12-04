function allocateVendorOrderCost({ vendorOrderId, currency, totalAmount, items, sourceVersion = null }) {
  if (!vendorOrderId || !currency || !Number.isSafeInteger(totalAmount) || !items?.length) throw new Error('Incomplete vendor cost evidence');
  const sorted = [...items].sort((a, b) => String(a.orderItemId).localeCompare(String(b.orderItemId)));
  const ids = sorted.map(item => String(item.orderItemId || ''));
  if (ids.some(id => !id) || new Set(ids).size !== ids.length || sorted.some(item => item.currency !== currency)) throw new Error('Ambiguous vendor cost membership or currency');
  let weights = sorted.map(item => item.estimatedAmount);
  let basis = 'ESTIMATED_COST';
  if (weights.some(value => !Number.isSafeInteger(value) || value <= 0)) {
    basis = 'FULFILLMENT_QUANTITY';
    weights = sorted.map(item => item.quantity);
    if (weights.some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Missing vendor allocation weights');
  }
  const weightTotal = weights.reduce((sum, value) => sum + BigInt(value), 0n);
  const absolute = BigInt(Math.abs(totalAmount));
  const shares = weights.map((weight, index) => ({ index, amount: absolute * BigInt(weight) / weightTotal, remainder: absolute * BigInt(weight) % weightTotal }));
  let remaining = absolute - shares.reduce((sum, share) => sum + share.amount, 0n);
  for (const share of [...shares].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) {
    if (!remaining) break;
    share.amount += 1n;
    remaining -= 1n;
  }
  return {
    allocations: shares.map(share => ({ orderItemId: ids[share.index], totalAmount: Number(share.amount) * (totalAmount < 0 ? -1 : 1) })),
    provenance: { vendorOrderId, currency, totalAmount, basis, sourceVersion, orderItemIds: ids },
  };
}

function snapshotItem(row) {
  return row.payloadSnapshot?.orderItemSnapshot || row.payloadSnapshot?.orderItem;
}

function allocateSubmittedOrderCost(primary, submissions, cost) {
  const items = submissions.map(row => ({
    orderItemId: String(row.orderItemId),
    currency: snapshotItem(row)?.price?.currency || snapshotItem(row)?.currency || row.payloadSnapshot?.vendorCostCenter?.currency,
    estimatedAmount: row.payloadSnapshot?.costEstimate?.totalAmount
      ?? (row.payloadSnapshot?.vendorCostCenter?.baseCostAmount != null
        ? row.payloadSnapshot.vendorCostCenter.baseCostAmount * row.payloadSnapshot.fulfillQty : null),
    quantity: Number(row.payloadSnapshot?.fulfillQty ?? snapshotItem(row)?.quantity),
  }));
  const allocate = amount => allocateVendorOrderCost({ vendorOrderId: primary.vendorExternalOrderId,
    currency: cost.currency, totalAmount: amount, items, sourceVersion: primary.submittedAt || null });
  // A single item needs no weighting, but still retains source evidence.
  if (items.length === 1) items[0].quantity = 1;
  const result = allocate(cost.totalAmount);
  const components = Object.fromEntries(['vendorBaseCostAmount', 'shippingAmount', 'taxAmount', 'additionalFeesAmount']
    .map(key => [key, cost[key] == null ? null : allocate(cost[key]).allocations]));
  return submissions.map(row => {
    const itemId = String(row.orderItemId);
    const vendorCost = { ...cost, capturedAt: cost.capturedAt,
      totalAmount: result.allocations.find(part => part.orderItemId === itemId).totalAmount,
      allocation: result.provenance,
    };
    for (const [key, shares] of Object.entries(components)) vendorCost[key] = shares?.find(part => part.orderItemId === itemId)?.totalAmount ?? null;
    vendorCost.baseCostAmount = vendorCost.vendorBaseCostAmount;
    return { submissionId: String(row._id || row.id), orderItemId: String(row.orderItemId), vendorCost };
  });
}

module.exports = { allocateVendorOrderCost, allocateSubmittedOrderCost };
