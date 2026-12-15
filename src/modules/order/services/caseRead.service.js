const orders = require('../repositories/order.repository');
const items = require('../repositories/orderItem.repository');
const projections = require('../repositories/orderWorkbenchProjection.repository');
const cases = require('../repositories/orderCase.repository');
const { unpackWorkbenchItem } = require('../utils/workbenchItemStorage');

const matches = (left, right) => left != null && right != null && String(left) === String(right);
function allowedActions(row, order, auth, submissionStatus) {
  const can = (permission) =>
    auth.permissions?.includes(permission) ||
    auth.scopes?.some(
      (scope) =>
        scope.scopeType === 'shop' &&
        matches(scope.scopeId, row.shopId) &&
        scope.permissions?.includes(permission),
    );
  const actions = [];
  const open = row.status === 'OPEN';
  const write = can('ORDERS:WRITE');
  if (write) actions.push('COMMENT');
  if (can('ORDERS:CASE_MANAGE') && write) {
    if (open) {
      actions.push('CANCEL');
      if (row.caseType !== 'ADDRESS' || ['VALID', 'OVERRIDDEN'].includes(order.addressValidationStatus))
        actions.push('RESOLVE');
      if (row.source !== 'SYSTEM') actions.push('EDIT');
    }
  }
  if (!open || ['CANCELLED', 'REFUNDED'].includes(order.status)) return actions;
  if (row.caseType === 'ADDRESS' && write) actions.push('VALIDATE_ADDRESS');
  if (
    row.orderItemId &&
    ['VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED'].includes(row.reasonCode) &&
    can('MAPPING:WRITE')
  )
    actions.push('REMAP');
  if (row.vendorSubmissionId && row.reasonCode === 'VENDOR_NEEDS_REVIEW' && can('VENDOR_SUBMISSIONS:READ'))
    actions.push('REVIEW_VENDOR');
  if (
    row.orderItemId &&
    row.vendorSubmissionId &&
    submissionStatus === 'FAILED' &&
    ['VENDOR_SUBMIT_FAILED', 'VENDOR_OUT_OF_STOCK'].includes(row.reasonCode) &&
    can('VENDOR_SUBMISSIONS:WRITE')
  )
    actions.push('RETRY_VENDOR');
  if (
    row.orderItemId &&
    (row.shipmentId || row.vendorSubmissionId) &&
    can('SHIPMENTS:WRITE') &&
    [
      'VENDOR_ON_HOLD',
      'VENDOR_PRODUCTION_FAILED',
      'SHIP_BY_OVERDUE',
      'TRACKING_DELAYED',
      'TRACKING_INCOMPLETE',
      'SHIPMENT_EXCEPTION',
    ].includes(row.reasonCode)
  )
    actions.push('RECHECK_TRACKING');
  if (row.reasonCode === 'AMAZON_UPLOAD_FAILED' && row.shipmentId && (write || can('ORDERS:READ')))
    actions.push('REVIEW_AMAZON');
  return actions;
}

function overdue(order, lines, shipments, validTrackingNumber) {
  if (
    !order.shipByDate ||
    !(new Date(order.shipByDate) <= new Date()) ||
    order.deliveredAt ||
    ['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(order.status)
  )
    return false;
  return lines.some((item) => {
    if (['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(item.status)) return false;
    const linked = shipments.filter((row) => matches(row.orderItemId, item._id));
    if (!linked.length) return item.status !== 'SHIPPED';
    return linked.some(
      (row) =>
        !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(row.status) &&
        !validTrackingNumber(row.trackingNumber),
    );
  });
}

async function withDeadlineFilter(filters) {
  if (filters.shipByOverdue == null) return filters;
  const shipment = require('../../shipment/public');
  const ids = await cases.candidateOrders(filters);
  const overdueIds = [];
  for (let i = 0; i < ids.length; i += 250) {
    const slice = ids.slice(i, i + 250);
    const batch = await orders.findByIds(slice, { select: 'status shipByDate deliveredAt' });
    const due = batch
      .filter((row) => row.shipByDate && new Date(row.shipByDate) <= new Date())
      .map((row) => row._id);
    if (!due.length) continue;
    const [lines, shipments] = await Promise.all([
      items.caseItems(due),
      shipment.listTrackingForCaseOrders(due),
    ]);
    for (const order of batch) {
      if (
        overdue(
          order,
          lines.filter((row) => matches(row.orderId, order._id)),
          shipments.filter((row) => matches(row.orderId, order._id)),
          shipment.validTrackingNumber,
        )
      )
        overdueIds.push(order._id);
    }
  }
  return { ...filters, overdueIds };
}

async function decorate(rows, auth) {
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((row) => String(row.orderId)))];
  const submissionIds = rows.map((row) => row.vendorSubmissionId).filter(Boolean);
  const [documents, views, lines, submissions] = await Promise.all([
    orders.findByIds(ids, { select: 'externalOrderId shopId status shipByDate addressValidationStatus' }),
    projections.caseDetails(ids),
    items.caseItems(ids),
    submissionIds.length ? require('../../vendorSubmission/public').listCaseDetails(submissionIds) : [],
  ]);
  return rows.map((row) => {
    const related = (value) =>
      matches(value.orderId, row.orderId) && (!value.shopId || matches(value.shopId, row.shopId));
    const order = documents.find((doc) => matches(doc._id, row.orderId) && matches(doc.shopId, row.shopId));
    if (!order) return { ...row, allowedActions: [] };
    const candidates = lines.filter(related);
    const item = row.orderItemId
      ? candidates.find((line) => matches(line._id, row.orderItemId))
      : candidates.length === 1
        ? candidates[0]
        : null;
    const view = views.find(related);
    const entry = item && view?.items?.find((i) => matches(i.orderItemId, item._id));
    const plan = entry && unpackWorkbenchItem(entry).fulfillmentPlan;
    const submission =
      item &&
      submissions.find(
        (sub) =>
          related(sub) && matches(sub._id, row.vendorSubmissionId) && matches(sub.orderItemId, item._id),
      );
    const vendor = plan?.vendor || plan?.vendorProduct?.vendor;
    const current = !row.vendorId || matches(vendor?.id || vendor?._id, row.vendorId);
    return {
      ...row,
      orderExternalId: order.externalOrderId,
      shipByDate: order.shipByDate,
      sku: item?.sku,
      vendorId: row.vendorId || submission?.vendorId || vendor?.id,
      vendorName: submission?.vendorName || (current ? vendor?.name : null),
      productCode: submission?.productCode || (current ? plan?.vendorProduct?.code : null),
      allowedActions: row.orderItemId && !item ? [] : allowedActions(row, order, auth, submission?.status),
    };
  });
}
module.exports = { allowedActions, overdue, withDeadlineFilter, decorate };
