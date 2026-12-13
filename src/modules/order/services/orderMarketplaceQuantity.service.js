const items = require('../repositories/orderItem.repository');
const timeline = require('../repositories/orderTimeline.repository');

function validQuantity(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function resolveMarketplaceQuantities(orderItems, { session } = {}) {
  // Persisted null means unknown; later manual-edit history must not become evidence of the original.
  const legacy = orderItems.filter((item) => item.marketplaceQuantity === undefined && item.quantityOverride != null);
  const events = legacy.length ? await timeline.listQuantityUpdates(legacy.map((item) => item._id), { session }) : [];
  const originals = new Map();
  for (const event of events) {
    const id = String(event.orderItemId);
    if (!originals.has(id)) originals.set(id, validQuantity(event.metadata?.previousQuantity));
  }
  return orderItems.map((item) => ({
    ...item,
    marketplaceQuantity: item.marketplaceQuantity !== undefined
      ? validQuantity(item.marketplaceQuantity)
      : item.quantityOverride == null ? validQuantity(item.quantity) : originals.get(String(item._id)) ?? null,
  }));
}

const marketplaceConfirmationFields = 'shopId externalOrderId externalItemId quantity marketplaceQuantity quantityOverride replacementOfOrderItemId';

async function findItemsForMarketplaceConfirmation(ids = [], { replacementsOnly = false } = {}) {
  const selected = await items.findByIds(ids, { select: marketplaceConfirmationFields, replacementsOnly });
  const known = new Map(selected.map(item => [String(item._id), item]));
  let parents = selected.filter(item => item.replacementOfOrderItemId).map(item => String(item.replacementOfOrderItemId));
  while (parents.length) {
    const missing = [...new Set(parents.filter(id => !known.has(id)))];
    if (!missing.length) break;
    const found = await items.findByIds(missing, { select: marketplaceConfirmationFields });
    for (const item of found) known.set(String(item._id), item);
    parents = found.filter(item => item.replacementOfOrderItemId).map(item => String(item.replacementOfOrderItemId));
  }
  const roots = selected.map(item => {
    let root = item;
    const visited = new Set();
    while (root?.replacementOfOrderItemId) {
      if (visited.has(String(root._id))) return null;
      visited.add(String(root._id));
      root = known.get(String(root.replacementOfOrderItemId));
    }
    return root && String(root.shopId) === String(item.shopId) ? root : null;
  });
  const resolved = await resolveMarketplaceQuantities(roots.filter(Boolean));
  const byId = new Map(resolved.map(item => [String(item._id), item]));
  return selected.map((item, index) => {
    if (!item.replacementOfOrderItemId) return byId.get(String(item._id));
    const root = roots[index] && byId.get(String(roots[index]._id));
    return { ...item, marketplaceQuantity: root?.marketplaceQuantity ?? null,
      marketplaceExternalOrderId: root?.externalOrderId || null,
      marketplaceExternalItemId: root?.externalItemId || null };
  });
}

module.exports = { resolveMarketplaceQuantities, findItemsForMarketplaceConfirmation };
