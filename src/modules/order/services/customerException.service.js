const { orderItemStatuses, addressValidationStatuses, orderCaseTypes } = require('../constants/orderStatuses');
const orderQueryService = require('./orderQuery.service');
const { prepareOrderSearch } = require('./orderSearch.service');

const terminalStatuses = new Set([
  orderItemStatuses.SHIPPED,
  orderItemStatuses.CANCELLED,
  orderItemStatuses.REFUNDED,
  orderItemStatuses.FAILED,
]);

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function buildException({ row, itemRow, reason, caseType, status, message }) {
  const order = row.order || {};
  const item = itemRow?.item || null;
  return {
    orderId: toId(order._id || order.id),
    orderItemId: item ? toId(item._id || item.id) : null,
    shopId: toId(order.shopId),
    externalOrderId: order.externalOrderId || null,
    sku: item?.sku || null,
    title: item?.title || null,
    caseType,
    reason,
    status,
    message,
    createdAt: item?.createdAt || order.createdAt || null,
  };
}

function collectRowExceptions(row = {}) {
  const exceptions = [];
  const order = row.order || {};

  if (order.addressValidationStatus === addressValidationStatuses.INVALID) {
    exceptions.push(buildException({
      row,
      reason: 'ADDRESS_INVALID',
      caseType: orderCaseTypes.ADDRESS,
      status: order.addressValidationStatus,
      message: 'Order shipping address is invalid',
    }));
  }

  if (order.caseStatus === 'OPEN') {
    exceptions.push(buildException({
      row,
      reason: 'OPEN_CASE',
      caseType: orderCaseTypes.OTHER,
      status: order.caseStatus,
      message: 'Order has an open CS case',
    }));
  }

  (row.items || []).forEach((itemRow) => {
    const item = itemRow.item || {};
    const customization = itemRow.customization || null;
    const hasCustomization = Boolean(item.customizationRawSummary?.hasCustomization);

    if (hasCustomization && (!customization || customization.status !== 'PARSED')) {
      exceptions.push(buildException({
        row,
        itemRow,
        reason: 'CUSTOMIZATION_NOT_READY',
        caseType: orderCaseTypes.CUSTOMIZATION,
        status: customization?.status || 'MISSING',
        message: 'Customization is not ready',
      }));
    }

    if (itemRow.tracking?.status === 'EXCEPTION') {
      exceptions.push(buildException({
        row,
        itemRow,
        reason: 'SHIPMENT_EXCEPTION',
        caseType: orderCaseTypes.SHIPMENT,
        status: itemRow.tracking.status,
        message: 'Shipment is in exception state',
      }));
    }

    if (itemRow.tracking?.status === 'RETURNED') {
      exceptions.push(buildException({
        row,
        itemRow,
        reason: 'SHIPMENT_RETURNED',
        caseType: orderCaseTypes.SHIPMENT,
        status: itemRow.tracking.status,
        message: 'Shipment was returned',
      }));
    }

    if ((item.replacementOfOrderItemId || item.replacementOfOrderId || order.replacementOfOrderId)
      && !terminalStatuses.has(item.status)) {
      exceptions.push(buildException({
        row,
        itemRow,
        reason: 'REPLACEMENT_PENDING',
        caseType: orderCaseTypes.REPLACEMENT,
        status: item.status || null,
        message: 'Replacement order item is still pending',
      }));
    }

    if ([orderItemStatuses.CANCELLED, orderItemStatuses.REFUNDED].includes(item.status)) {
      exceptions.push(buildException({
        row,
        itemRow,
        reason: item.status === orderItemStatuses.REFUNDED ? 'REFUND_RELATED' : 'CANCELLED_ITEM',
        caseType: item.status === orderItemStatuses.REFUNDED ? orderCaseTypes.REFUND : orderCaseTypes.OTHER,
        status: item.status,
        message: item.status === orderItemStatuses.REFUNDED ? 'Order item is refunded' : 'Order item is cancelled',
      }));
    }
  });

  return exceptions;
}

function matchesQuery(exception, query = {}) {
  if (query.reason && exception.reason !== query.reason) return false;
  if (query.status && exception.status !== query.status) return false;
  if (query.caseType && exception.caseType !== query.caseType) return false;
  return true;
}

async function listCustomerExceptions(query = {}, authContext = {}) {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  if (query.batchSearch || query.search) {
    const { batchSearch, status, ...prepared } = await prepareOrderSearch(query, authContext);
    const refs = new Map();
    for (const ref of prepared.searchReferences) {
      const key = String(ref.orderId);
      if (!refs.has(key)) refs.set(key, []);
      refs.get(key).push(ref);
    }
    const matched = new Set();
    const items = [];
    let total = 0;
    // Exception reasons depend on shipment/customization reads. Filter before
    // paging by order, without pulling all candidate details into memory.
    for (let cursor = 1; ; cursor += 1) {
      const rows = await orderQueryService.listCustomerExceptionCandidates({
        ...prepared, page: cursor, limit: 100,
      }, authContext);
      for (const row of rows.items) {
        const exceptions = collectRowExceptions(row).filter(exception => {
          if (!matchesQuery(exception, query)) return false;
          const matches = (refs.get(exception.orderId) || []).filter(ref =>
            !ref.orderItemId || !exception.orderItemId || String(ref.orderItemId) === exception.orderItemId);
          for (const ref of matches) matched.add(ref.value);
          return matches.length;
        });
        if (!exceptions.length) continue;
        if (Math.floor(total / limit) === page - 1) items.push(...exceptions);
        total += 1;
      }
      if (!rows.items.length || cursor * 100 >= rows.total) break;
    }
    return {
      items, paginationUnit: 'ORDERS', orderPagination: { total, page, limit },
      ...(batchSearch && { batchMatched: batchSearch.values.filter(value => matched.has(value)) }),
    };
  }
  const workbench = await orderQueryService.listCustomerExceptionCandidates({
    ...query,
    page,
    limit,
  }, authContext);
  const items = (workbench.items || [])
    .flatMap(collectRowExceptions)
    .filter((exception) => matchesQuery(exception, query));

  return {
    items,
    paginationUnit: 'ORDERS',
    orderPagination: {
      total: workbench.total || 0,
      page: workbench.page || page,
      limit: workbench.limit || limit,
    },
  };
}

module.exports = {
  listCustomerExceptions,
};
