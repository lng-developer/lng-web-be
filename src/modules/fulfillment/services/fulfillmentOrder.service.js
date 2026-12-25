const auth = require('../../auth/public');
const mongoose = require('mongoose');
const order = require('../../order/public');
const shop = require('../../shop/public');
const vendor = require('../../vendor/public');
const logger = require('../../../shared/utils/logger');
const { fulfillmentReadSource: submissions } = require('../../vendorSubmission/public');
const { fulfillmentReadSource: shipments, trackingSyncPermission } = require('../../shipment/public');
const { toFulfillmentOrderDto } = require('../dtos/fulfillmentOrder.dto');
const repository = require('../repositories/fulfillmentOrder.repository');
const snapshot = require('../repositories/fulfillmentOrderSnapshot.repository');

function readScope(source, context, sellerCode) {
  const global = auth.isSuperAdmin(context) || (context.permissions || []).includes(source.permission);
  const scopes = context.scopes.filter((scope) => (scope.permissions || []).includes(source.permission));
  if (!global && !scopes.length) return null;

  const seller = sellerCode !== undefined;
  const shopIds = scopes.filter((scope) => scope.scopeType === 'shop' && scope.scopeId)
    .map((scope) => String(scope.scopeId));
  const hasOrgScope = Boolean(context.actionRbac)
    && scopes.some((scope) => ['own', 'team', 'department'].includes(scope.scopeType));
  const restrictShops = !global && !hasOrgScope && !(seller && scopes.some((scope) => scope.scopeType !== 'shop'));
  if (restrictShops && !shopIds.length) return null;

  return {
    shopIds: restrictShops ? [...new Set(shopIds)] : null,
    sellerFilter: sellerCode ? order.fulfillmentOrderIdentity.sellerSkuFilter(sellerCode) : null,
    empty: seller && !sellerCode,
  };
}

async function loadChildren(source, rows, { view, manualVendorIds }) {
  const table = view === 'table';
  const bindings = new Map(rows.flatMap((row) => row.refs
    .filter((ref) => ref.kind === source.kind).map((ref) => [String(ref.id), { row, ref }])));
  if (!bindings.size) return;

  const ids = [...bindings.keys()];
  const preferredBatchSize = table ? (ids.length > 50 ? 25 : 50) : 8;
  const batchSize = Math.max(preferredBatchSize, Math.ceil(ids.length / 6));
  const batches = [];
  for (let index = 0; index < ids.length; index += batchSize) {
    batches.push(source.listByIds(ids.slice(index, index + batchSize), { table }));
  }
  const records = (await Promise.all(batches)).flat();
  const manualIds = table && source.kind === 'submissions'
    && (manualVendorIds ? new Set(manualVendorIds) : await source.manualVendorIdsForTable(records));
  records.sort(compareRecords);
  for (const record of records) {
    const { row, ref } = bindings.get(String(record._id));
    if (String(row._id.shopId) !== String(record.shopId).toLowerCase()
        || String(ref.itemId) !== String(record.orderItemId ?? null)
        || String(ref.orderId) !== String(record.orderId ?? null)) continue;
    row.children[source.kind].push(table ? source.toTableDto(record, manualIds) : source.toDto(record));
  }
}

function compareRecords(left, right) {
  return (new Date(right.updatedAt || 0) - new Date(left.updatedAt || 0))
    || String(right._id).localeCompare(String(left._id));
}

async function markCurrentShipments(rows) {
  const visibleShipments = rows.flatMap((row) => row.children.shipments);
  const submissionIds = [...new Set(visibleShipments
    .filter((shipment) => shipment.status !== shipments.statuses.CANCELLED && shipment.vendorSubmissionId)
    .map((shipment) => shipment.vendorSubmissionId))];
  // Use only linked cancellation state, independent of permission to see submission details.
  const cancelled = await submissions.listCancelledByIds(submissionIds);
  applyCurrentShipments(visibleShipments, cancelled);
}

function applyCurrentShipments(visibleShipments, cancelled) {
  const byId = new Map(cancelled.map((record) => [String(record._id), record]));
  for (const shipment of visibleShipments) {
    const source = byId.get(shipment.vendorSubmissionId);
    const sourceCancelled = source && String(source.shopId) === shipment.shopId
      && String(source.orderItemId) === shipment.orderItemId;
    shipment.isCurrent = shipment.status !== shipments.statuses.CANCELLED && !sourceCancelled;
  }
}

async function loadOrderIdentity(rows) {
  const ids = [...new Set(rows.map((row) => String(row._id.orderId)))];
  if (!ids.length) return;
  const orders = await order.findOrdersByIds(ids, { select: 'shopId externalOrderId' });
  const references = new Map(orders
    .filter(({ shopId, externalOrderId }) => shopId && externalOrderId !== '' && externalOrderId != null
      && ['string', 'number', 'boolean'].includes(typeof externalOrderId))
    .map((record) => [`${String(record.shopId).toLowerCase()}/${record._id}`, String(record.externalOrderId)]));
  for (const row of rows) {
    row.externalOrderId = references.get(`${row._id.shopId}/${row._id.orderId}`) || row.externalOrderId;
  }
}

const statuses = { submissions: submissions.statuses, shipments: shipments.statuses };
const sourceDefinitions = [{ ...submissions, kind: 'submissions' }, { ...shipments, kind: 'shipments' }];

function snapshotEnabled() {
  return process.env.FULFILLMENT_ORDER_SNAPSHOT_ENABLED === 'true';
}

function rebuildSnapshot() {
  return snapshot.rebuild(
    sourceDefinitions.map((source) => ({ ...source, scope: {} })),
    order.fulfillmentOrderIdentity,
    shop.fulfillmentShopCollection,
    statuses,
  );
}

function snapshotScopes(sources) {
  const scopes = { submissions: [], shipments: [] };
  for (const { kind, scope: { shopIds } } of sources) {
    scopes[kind] = shopIds?.filter((id) => mongoose.isObjectIdOrHexString(id))
      .map((id) => new mongoose.Types.ObjectId(id)) ?? null;
  }
  return scopes;
}

async function readSnapshot(query, sources) {
  if (!snapshotEnabled() || query.view !== 'table' || query.fresh || !sources.length
      || sources.some(({ scope }) => scope.sellerFilter)) return null;
  let page;
  try {
    page = await snapshot.list(query, snapshotScopes(sources), statuses);
  } catch (error) {
    logger.warn('fulfillment_order_snapshot_read_failed', { code: error.code || error.name });
    return null;
  }
  if (!page) return null;
  const manualVendorIds = await submissions.manualVendorIdsForTable(page.rows.flatMap(row => row.submissionRecords));
  return {
    items: page.rows.map((row) => {
      const children = {
        submissions: row.submissionRecords.sort(compareRecords).map(record => submissions.toTableDto(record, manualVendorIds)),
        shipments: row.shipmentRecords.sort(compareRecords).map(shipments.toTableDto),
      };
      applyCurrentShipments(children.shipments, row.cancelled);
      return toFulfillmentOrderDto(row, row.shopName, children);
    }),
    total: page.total,
  };
}

async function resolveSources(authContext) {
  const context = { ...authContext, scopes: (authContext.scopes || []).filter(auth.isScopeActive) };
  const sellerCode = await order.personalSellerCode(context);
  const submissionScope = readScope(submissions, context, sellerCode);
  const shipmentScope = readScope(shipments, context, sellerCode);
  const access = { submissions: Boolean(submissionScope), shipments: Boolean(shipmentScope) };
  const sources = [
    submissionScope && { ...submissions, kind: 'submissions', scope: submissionScope },
    shipmentScope && { ...shipments, kind: 'shipments', scope: shipmentScope },
  ].filter((source) => source && !source.scope.empty);

  return { context, sources, access };
}

async function withSearch(query, sources) {
  if (!sources.length || (!query.batchSearch && !query.search)) return query;
  const search = query.batchSearch || { partial: true, values: [query.search] };
  // Match operational IDs on visible sources only, never on a hidden sibling sharing an item.
  const [searchReferences, ...matches] = await Promise.all([
    order.resolveBatchSearch(search, {
      excludeOperational: true,
      shopId: query.shopId,
      externalIdPattern: search.partial ? repository.searchRegex(query.search) : undefined,
    }),
    ...sources.map(source => source.findBatchReferences(search, { shopId: query.shopId, shopIds: source.scope.shopIds })),
  ]);
  return { ...query, searchReferences, sourceReferences: matches.flat() };
}

async function listOrders(query, authContext = {}, timing = {}) {
  const { sources, access } = await resolveSources(authContext);
  const filterManualReady = query.provider === 'MANUAL' && access.submissions && (!query.progress || query.progress === 'READY');
  query = await withSearch(query, sources);
  const projected = !query.searchReferences && !filterManualReady && await readSnapshot(query, sources);
  if (projected) {
    timing.path = 'snapshot';
    return { items: projected.items, pagination: { total: projected.total, page: query.page, limit: query.limit }, access };
  }
  timing.path = 'source';
  if (filterManualReady) query = { ...query, manualVendorIds: await vendor.listManualVendorIds() };
  const { rows, total, batchMatched = [] } = await repository.list(query, sources, order.fulfillmentOrderIdentity, statuses, submissions.collection);
  for (const row of rows) row.children = { submissions: [], shipments: [] };
  const shopIds = [...new Set(rows.map((row) => String(row._id.shopId)))];
  const [shops] = await Promise.all([
    shopIds.length ? shop.findByIds(shopIds) : [],
    !query.externalOrderId && !query.externalOrderIds && loadOrderIdentity(rows),
    ...sources.map(async (source) => {
      await loadChildren(source, rows, query);
      if (source.kind === 'shipments') await markCurrentShipments(rows);
    }),
  ]);
  const shopNames = new Map(shops.map((record) => [String(record._id), record.name]));
  return {
    ...(query.batchSearch && { batchMatched }),
    items: rows.map((row) => toFulfillmentOrderDto(row, shopNames.get(String(row._id.shopId)), row.children)),
    pagination: { total, page: query.page, limit: query.limit },
    access,
  };
}

async function selectPendingShipments(query, authContext, paginated) {
  const { context, sources } = await resolveSources(authContext);
  const hasOrgWrite = Boolean(context.actionRbac) && context.scopes.some(
    (scope) => ['own', 'team', 'department'].includes(scope.scopeType)
      && (scope.permissions || []).includes(trackingSyncPermission),
  );
  const writeShops = (auth.isSuperAdmin(context) || context.permissions?.includes(trackingSyncPermission) || hasOrgWrite)
    ? null
    : [...new Set(context.scopes
      .filter((scope) => scope.scopeType === 'shop' && (scope.permissions || []).includes(trackingSyncPermission))
      .map((scope) => String(scope.scopeId).toLowerCase())
      .filter((id) => /^[a-f0-9]{24}$/.test(id)))];
  query = await withSearch(query, sources);
  return repository.listPendingShipmentIds(
    { ...query, progress: 'TRACKING_PENDING' }, sources, order.fulfillmentOrderIdentity,
    statuses, submissions.collection, writeShops, paginated,
  );
}

async function listPendingShipmentIds(query, authContext) {
  const { rows, total } = await selectPendingShipments(query, authContext, true);
  return {
    shipmentIds: rows.map((row) => String(row.shipmentId)),
    pagination: { total, page: query.page, limit: query.limit },
  };
}

module.exports = { listOrders, listPendingShipmentIds, selectPendingShipments, rebuildSnapshot, snapshotEnabled };
