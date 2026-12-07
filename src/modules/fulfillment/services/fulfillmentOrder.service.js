const auth = require('../../auth/public');
const order = require('../../order/public');
const shop = require('../../shop/public');
const { fulfillmentReadSource: submissions } = require('../../vendorSubmission/public');
const { fulfillmentReadSource: shipments } = require('../../shipment/public');
const { toFulfillmentOrderDto } = require('../dtos/fulfillmentOrder.dto');
const repository = require('../repositories/fulfillmentOrder.repository');

function readScope(source, context, sellerCode) {
  const global = auth.isSuperAdmin(context) || (context.permissions || []).includes(source.permission);
  const scopes = context.scopes.filter((scope) => (scope.permissions || []).includes(source.permission));
  if (!global && !scopes.length) return null;

  const seller = sellerCode !== undefined;
  const shopIds = scopes.filter((scope) => scope.scopeType === 'shop' && scope.scopeId)
    .map((scope) => String(scope.scopeId));
  const restrictShops = !global && !(seller && scopes.some((scope) => scope.scopeType !== 'shop'));
  if (restrictShops && !shopIds.length) return null;

  return {
    shopIds: restrictShops ? [...new Set(shopIds)] : null,
    sellerFilter: sellerCode ? order.fulfillmentOrderIdentity.sellerSkuFilter(sellerCode) : null,
    empty: seller && !sellerCode,
  };
}

async function loadChildren(source, rows) {
  const bindings = new Map(rows.flatMap((row) => row.refs
    .filter((ref) => ref.kind === source.kind).map((ref) => [String(ref.id), { row, ref }])));
  if (!bindings.size) return;

  const records = await source.listByIds([...bindings.keys()]);
  for (const record of records) {
    const { row, ref } = bindings.get(String(record._id));
    if (String(row._id.shopId) !== String(record.shopId).toLowerCase()
        || String(ref.itemId) !== String(record.orderItemId ?? null)
        || String(ref.orderId) !== String(record.orderId ?? null)) continue;
    row.children[source.kind].push(source.toDto(record));
  }
}

async function markCurrentShipments(rows) {
  const visibleShipments = rows.flatMap((row) => row.children.shipments);
  const submissionIds = [...new Set(visibleShipments
    .filter((shipment) => shipment.status !== shipments.statuses.CANCELLED && shipment.vendorSubmissionId)
    .map((shipment) => shipment.vendorSubmissionId))];
  // Use only linked cancellation state, independent of permission to see submission details.
  const cancelled = await submissions.listCancelledByIds(submissionIds);
  const byId = new Map(cancelled.map((record) => [String(record._id), record]));
  for (const shipment of visibleShipments) {
    const source = byId.get(shipment.vendorSubmissionId);
    const sourceCancelled = source && String(source.shopId) === shipment.shopId
      && String(source.orderItemId) === shipment.orderItemId;
    shipment.isCurrent = shipment.status !== shipments.statuses.CANCELLED && !sourceCancelled;
  }
}

async function listOrders(query, authContext = {}) {
  const context = { ...authContext, scopes: (authContext.scopes || []).filter(auth.isScopeActive) };
  const sellerCode = await order.personalSellerCode(context);
  const submissionScope = readScope(submissions, context, sellerCode);
  const shipmentScope = readScope(shipments, context, sellerCode);
  const access = { submissions: Boolean(submissionScope), shipments: Boolean(shipmentScope) };
  const sources = [
    submissionScope && { ...submissions, kind: 'submissions', scope: submissionScope },
    shipmentScope && { ...shipments, kind: 'shipments', scope: shipmentScope },
  ].filter((source) => source && !source.scope.empty);

  const { rows, total } = await repository.list(query, sources, order.fulfillmentOrderIdentity, {
    submissions: submissions.statuses,
    shipments: shipments.statuses,
  });
  for (const row of rows) row.children = { submissions: [], shipments: [] };
  const shopIds = [...new Set(rows.map((row) => String(row._id.shopId)))];
  const [shops] = await Promise.all([
    shopIds.length ? shop.findByIds(shopIds) : [],
    ...sources.map((source) => loadChildren(source, rows)),
  ]);
  await markCurrentShipments(rows);
  const shopNames = new Map(shops.map((record) => [String(record._id), record.name]));
  return {
    items: rows.map((row) => toFulfillmentOrderDto(row, shopNames, row.children)),
    pagination: { total, page: query.page, limit: query.limit },
    access,
  };
}

module.exports = { listOrders };
