const { escapeRegex } = require('../../../shared/utils/search');
const repository = require('../repositories/orderSearch.repository');
const { isCompleteAmazonOrderId } = require('../repositories/externalOrderIdFilter');
const { personalSellerCode, getReadableShopIds } = require('./orderAccess.service');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');

const partialLimit = 50001;
function checkSize(rows, limit) {
  if (limit && rows.length >= limit) {
    throw new AppError('Too many matches. Please narrow your search.', 400, true, errorCodes.VALIDATION_ERROR);
  }
}

const orderFields = {
  orderId: ['externalOrderId'],
  customer: ['buyer.name', 'buyer.emailMasked', 'shippingAddress.name'],
};
const itemFields = {
  sku: ['sku', 'externalData.originalSku', 'externalData.skuNormalization.originalSku'],
  asin: ['asin'],
  listingId: ['externalListingId', 'externalData.etsy.listingId'],
};

function matchingValues(document, fields, requested) {
  const values = new Set();
  for (const field of fields) {
    const value = field.split('.').reduce((current, key) => current?.[key], document);
    if (value != null && requested.has(String(value))) values.add(String(value));
  }
  return values;
}

async function findLocalReferences({ field, values, partial }, condition, options) {
  const ordersBy = partial ? Object.values(orderFields).flat() : orderFields[field] || [];
  const itemsBy = partial ? [...Object.values(itemFields).flat(), 'title'] : itemFields[field] || [];
  const listing = partial || field === 'listingId';
  const [orders, listings] = await Promise.all([
    ordersBy.length ? repository.findOrders(ordersBy, condition, options) : [],
    listing ? require('../../catalog/public').findExternalListingIds(condition, options.limit) : [],
  ]);
  checkSize(orders, options.limit);
  checkSize(listings, options.limit);
  const externalIds = new Map(listings.map(row => [String(row._id), row.etsyListingId]));
  const listingIds = listing ? [...externalIds.keys(), ...values.filter(value => /^[a-f0-9]{24}$/i.test(value))] : [];
  const items = await repository.findItems(itemsBy, condition, listingIds, orders.map(order => order._id), options);
  checkSize(items, options.limit);
  const requested = new Set(values);
  const byOrder = new Map(orders.map(order => [String(order._id), partial ? values : matchingValues(order, ordersBy, requested)]));
  const seen = new Set();
  const references = [];
  for (const item of items) {
    const key = String(item.orderId);
    seen.add(key);
    if (partial) {
      references.push({ orderId: item.orderId, orderItemId: item._id, value: values[0] });
      continue;
    }
    const matches = matchingValues(item, itemsBy, requested);
    for (const value of byOrder.get(key) || []) matches.add(value);
    if (item.listingId && listing) {
      const id = String(item.listingId);
      if (requested.has(id)) matches.add(id);
      if (externalIds.has(id)) matches.add(externalIds.get(id));
    }
    for (const value of matches) references.push({ orderId: item.orderId, orderItemId: item._id, value });
  }
  for (const order of orders) {
    if (seen.has(String(order._id))) continue;
    const matches = byOrder.get(String(order._id));
    for (const value of matches) references.push({ orderId: order._id, orderItemId: null, value });
  }
  return references;
}

// Internal references only. The consuming list intersects them with its own
// access and workflow filters before reporting any matched values.
async function resolveBatchSearch(batchSearch, { excludeOperational = false, shopId, shopIds, externalIdPattern } = {}) {
  const { field, values, partial } = batchSearch;
  if (shopIds && (!shopIds.length || (shopId && !shopIds.some(id => String(id) === String(shopId))))) return [];
  const scope = shopId ? { shopId } : shopIds ? { shopId: { $in: shopIds } } : {};
  const options = { scope, limit: partial ? partialLimit : 0, externalIdPattern };
  const condition = partial ? new RegExp(escapeRegex(values[0]), 'i') : { $in: values };
  const tasks = [];
  if (partial || orderFields[field] || itemFields[field]) tasks.push(findLocalReferences(batchSearch, condition, options));
  if (partial || field === 'vendor') {
    tasks.push(require('../../mapping/public').findVendorReferences(condition, options));
    if (!excludeOperational) tasks.push(require('../../vendorSubmission/public').findBatchReferences({ ...batchSearch, field: 'vendor' }, { shopId, shopIds }));
  }
  if (!excludeOperational) {
    for (const key of partial ? ['tracking', 'vendor'] : [field]) {
      if (key === 'tracking' || key === 'vendor') {
        tasks.push(require('../../shipment/public').findBatchReferences({ ...batchSearch, field: key }, { shopId, shopIds }));
      }
    }
  }
  const groups = await Promise.all(tasks);
  if (!partial && field !== 'tracking' && field !== 'vendor') return groups[0] || [];
  // One vendor order may have both a submission and a shipment. Internal
  // source record IDs must not be interpreted as order item IDs downstream.
  const unique = new Map();
  for (const references of groups) {
    checkSize(references, options.limit);
    for (const ref of references) {
      const { orderId, orderItemId = null } = ref;
      const value = partial ? values[0] : ref.value;
      unique.set(`${orderId}/${orderItemId}/${value}`, { orderId, orderItemId, value });
    }
  }
  const results = [...unique.values()];
  checkSize(results, options.limit);
  return results;
}

function resolveSearch(search, options) {
  if (isCompleteAmazonOrderId(search)) {
    return resolveBatchSearch({ field: 'orderId', values: [search] }, options);
  }
  return resolveBatchSearch({ partial: true, values: [search] }, options);
}

async function prepareOrderSearch(query, auth) {
  const { batchSearch, search, ...filters } = query;
  if (!batchSearch && !search) return query;
  const readable = getReadableShopIds(auth);
  const scope = { shopId: query.shopId, shopIds: query.shopIds || (readable?.length ? readable : undefined) };
  let references = await (batchSearch ? resolveBatchSearch(batchSearch, scope) : resolveSearch(search, scope));
  // A seller must not learn which sibling items matched on a shared order.
  const code = (await personalSellerCode(auth)) ?? query.employeeCode;
  if (code && references.length) {
    const ids = references.map(ref => ref.orderItemId).filter(Boolean);
    const allowed = new Set((await repository.sellerItems(ids, code)).map(String));
    references = references.filter(ref => !ref.orderItemId || allowed.has(String(ref.orderItemId)));
  }
  return { ...filters, searchReferences: references, ...(batchSearch ? { batchSearch } : { projectionSearch: search }) };
}

module.exports = { resolveBatchSearch, resolveSearch, prepareOrderSearch };
