const { calculateSnapshotFinancials, readSnapshotFinancials, vendorCostFields } = require('./financeCalculation.service');
const AppError = require('../../../shared/errors/appError');
const mongoose = require('mongoose');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const shareInFlight = require('../../../shared/utils/shareInFlight');
const authPublic = require('../../auth/public');
const catalogPublic = require('../../catalog/public');
const hrPublic = require('../../hr/public');
const mappingPublic = require('../../mapping/public');
const orderPublic = require('../../order/public');
const organizationPublic = require('../../organization/public');
const shipmentPublic = require('../../shipment/public');
const auditPublic = require('../../audit/public');
const crypto = require('crypto');
const {
  financeCostStatuses,
  financeCostBases,
  financeFeeConfidences,
  financePermissions,
  financeProfitStatuses,
  financeSnapshotStatuses,
  marketplaceFeeSources,
  MARKETPLACE_FEE_ESTIMATE_BPS,
} = require('../constants/finance.constants');
const repository = require('../repositories/financeSnapshot.repository');
const financeImportRepository = require('../repositories/financeImport.repository');
const financeAccess = require('./financeAccess.service');
const { maskSnapshotAmounts, toFinanceSnapshotDto, toOrderFinanceSummaryDto, toPaginatedResponse, toOrderFinanceRowDto } = require('../dtos/financeSnapshot.dto');

const { isDeepStrictEqual } = require('node:util');
const { reportDateKey } = require('../../../shared/utils/reportTimeZone');
const requests = require('../repositories/financeRecalculationRequest.repository');
const pendingSnapshotPages = new Map();

async function withOrderGuard(orderId, work) {
  await requests.prepareGuard(orderId);
  return withFinanceTransaction(async (session) => {
    await requests.lockOrder(orderId, session);
    return work(session);
  });
}

const SHOP_SCOPE_TYPE = 'shop';
const RECALCULATION_AUDIT_FIELDS = [
  'currency', 'financialStatus', 'snapshotStatus', 'itemPriceAmount', 'taxAmount', 'shippingAmount',
  'giftWrapAmount', 'discountAmount', 'customerPaidAmount', 'recognizedNetRevenueAmount',
  'feeAmount', 'feeSource', 'feeConfidence', 'refundAmount',
  'baseCostAmount', 'estimatedFulfillmentCostAmount', 'estimatedCostCurrency', 'effectiveFulfillmentCostAmount',
  'costSource', 'costStatus', 'costBasis', 'missingCostReason', 'profitBeforeAdsAmount',
];

async function recordRecalculationAudit(
  { action, entityType, entityId, shopId, metadata, operationId, changes = null },
  authContext,
  httpContext,
  session,
) {
  const actorAccountId = authContext?.accountId || null;
  await auditPublic.record(
    {
      actorType: actorAccountId ? 'ACCOUNT' : 'SYSTEM',
      actorAccountId,
      actorSnapshot: {},
      action,
      entityType,
      entityId: String(entityId),
      scopeType: shopId ? 'SHOP' : null,
      scopeId: shopId ? String(shopId) : null,
      outcome: 'SUCCEEDED',
      source: httpContext ? 'HTTP' : 'SYSTEM',
      requestId: httpContext?.requestId ? String(httpContext.requestId).slice(0, 200) : null,
      ipAddress: httpContext?.ipAddress || null,
      userAgent: httpContext?.userAgent || null,
      changes,
      metadata,
      deduplicationKey: [
        'finance-recalculation',
        action.toLowerCase(),
        entityType.toLowerCase(),
        entityId,
        operationId,
      ].join(':'),
    },
    { session },
  );
}

function recalculationOperationId() {
  return crypto.randomUUID();
}

async function withFinanceTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function hasPermission(authContext = {}, permission) {
  const permissions = authContext.permissions || [];
  return (
    permissions.includes(permission) ||
    (permission === financePermissions.READ && permissions.includes(financePermissions.WRITE))
  );
}

function assertCanAccessShop(shopId, permission, authContext) {
  if (!authContext || hasPermission(authContext, permission)) return;
  const scope = { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId };
  const canAccess =
    authPublic.canAccessScope(authContext, permission, scope) ||
    (permission === financePermissions.READ && authPublic.canAccessScope(authContext, financePermissions.WRITE, scope));
  if (!canAccess) {
    throw forbidden();
  }
}

function getScopedReadableShopIds(authContext = {}) {
  return [
    ...new Set(
      (authContext.scopes || [])
        .filter(
          (scope) =>
            scope.scopeType === SHOP_SCOPE_TYPE &&
            scope.scopeId &&
            ((scope.permissions || []).includes(financePermissions.READ) ||
              (scope.permissions || []).includes(financePermissions.WRITE)),
        )
        .map((scope) => String(scope.scopeId)),
    ),
  ];
}

function scopedReadQuery(query = {}, authContext) {
  return financeAccess.scopedQuery(query, authContext, financePermissions.READ);
}

function moneyAmount(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

function nullableMoneyAmount(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

function calculateRevenue(item = {}, financeTotals = {}) {
  const price = item.price || {};
  const itemPriceAmount = moneyAmount(price.itemPriceAmount);
  const taxAmount =
    moneyAmount(price.itemTaxAmount) + moneyAmount(price.shippingTaxAmount) + moneyAmount(price.giftWrapTaxAmount);
  const shippingAmount = moneyAmount(price.shippingPriceAmount);
  const giftWrapAmount = moneyAmount(price.giftWrapPriceAmount);
  const discountAmount =
    moneyAmount(price.itemPromotionDiscountAmount) + moneyAmount(price.shipPromotionDiscountAmount);
  const customerPaidAmount = itemPriceAmount + shippingAmount;
  const importedFeeAmount = item.finance?.feeAmount ?? item.externalData?.finance?.feeAmount;
  const hasSettlementFee = financeTotals.feeAmount !== null && financeTotals.feeAmount !== undefined;
  const hasImportedFee = importedFeeAmount !== null && importedFeeAmount !== undefined;
  const feeAmount = hasSettlementFee
    ? moneyAmount(financeTotals.feeAmount)
    : hasImportedFee
      ? moneyAmount(importedFeeAmount)
      : Math.round((customerPaidAmount * MARKETPLACE_FEE_ESTIMATE_BPS) / 10000);
  const feeSource = hasSettlementFee
    ? marketplaceFeeSources.SETTLEMENT
    : hasImportedFee
      ? marketplaceFeeSources.ORDER_IMPORT
      : marketplaceFeeSources.ESTIMATED_5_PERCENT;
  const feeConfidence = financeTotals.hasAllocatedFees
    ? financeFeeConfidences.ALLOCATED
    : feeSource === marketplaceFeeSources.ESTIMATED_5_PERCENT
      ? financeFeeConfidences.ESTIMATED
      : financeFeeConfidences.ACTUAL;
  const refundAmount =
    financeTotals.refundAmount !== null && financeTotals.refundAmount !== undefined
      ? moneyAmount(financeTotals.refundAmount)
      : moneyAmount(item.finance?.refundAmount || item.externalData?.finance?.refundAmount);
  const externalStatus = String(item.externalStatus || '').toUpperCase();
  const itemStatus = String(item.status || '').toUpperCase();
  const isMarketplaceCancelled =
    ['CANCELLED', 'CANCELED'].includes(externalStatus) ||
    ['CANCELLED', 'CANCELED'].includes(itemStatus);
  const financialStatus = isMarketplaceCancelled
    ? 'CANCELLED'
    : refundAmount <= 0
      ? 'ACTIVE'
      : refundAmount >= customerPaidAmount
        ? 'REFUNDED'
        : 'PARTIALLY_REFUNDED';
  return {
    itemPriceAmount,
    taxAmount,
    shippingAmount,
    giftWrapAmount,
    discountAmount,
    feeAmount: isMarketplaceCancelled && feeSource === marketplaceFeeSources.ESTIMATED_5_PERCENT ? 0 : feeAmount,
    feeSource,
    feeConfidence,
    refundAmount,
    customerPaidAmount,
    netRevenueAmount: isMarketplaceCancelled
      ? 0
      : Math.max(customerPaidAmount - refundAmount, 0),
    orderItemStatus: item.status || null,
    financialStatus,
    currency: price.currency || 'USD',
  };
}

function getCostLineAmount(costEstimate, code) {
  const line = (costEstimate?.lines || []).find((entry) => entry.code === code);
  return line ? nullableMoneyAmount(line.amount) : null;
}

function calculateCost(fulfillmentPlan, isCancelled = false) {
  if (isCancelled) {
    return {
      baseCostAmount: 0,
      totalCostAmount: 0,
      costLines: [],
      costStatus: financeCostStatuses.PRESENT,
      costBasis: financeCostBases.RATE_CARD,
      snapshotStatus: financeSnapshotStatuses.ESTIMATED,
      missingCostReason: null,
    };
  }

  const costEstimate = fulfillmentPlan?.costEstimate || null;
  if (!costEstimate) {
    return {
      baseCostAmount: null,
      totalCostAmount: null,
      costLines: [],
      costStatus: financeCostStatuses.MISSING,
      costBasis: financeCostBases.MISSING,
      snapshotStatus: financeSnapshotStatuses.MISSING_COST,
      missingCostReason: fulfillmentPlan ? 'COST_ESTIMATE_NOT_AVAILABLE' : 'FULFILLMENT_PLAN_NOT_FOUND',
    };
  }

  const baseCostAmount = getCostLineAmount(costEstimate, 'BASE_COST');
  const totalCostAmount = nullableMoneyAmount(costEstimate.totalAmount);
  if (baseCostAmount === null || totalCostAmount === null) {
    return {
      baseCostAmount,
      totalCostAmount,
      costLines: (costEstimate.lines || []).map((line) => ({
        code: line.code,
        currency: costEstimate.currency || null,
        label: line.label || null,
        amount: moneyAmount(line.amount),
      })),
      costStatus: financeCostStatuses.MISSING,
      costBasis: financeCostBases.MISSING,
      snapshotStatus: financeSnapshotStatuses.MISSING_COST,
      missingCostReason: baseCostAmount === null ? 'BASE_COST_NOT_AVAILABLE' : 'TOTAL_COST_NOT_AVAILABLE',
    };
  }

  return {
    baseCostAmount,
    totalCostAmount,
    costLines: (costEstimate.lines || []).map((line) => ({
      code: line.code,
      currency: costEstimate.currency || null,
      label: line.label || null,
      amount: moneyAmount(line.amount),
    })),
    costStatus: financeCostStatuses.PRESENT,
    costBasis: financeCostBases.RATE_CARD,
    snapshotStatus: financeSnapshotStatuses.ESTIMATED,
    missingCostReason: null,
  };
}

function profitStatusFor({ costStatus, costBasis, feeConfidence, actualVendorTotalAmount, isCancelled = false }) {
  if (costStatus !== financeCostStatuses.PRESENT) return financeProfitStatuses.INCOMPLETE_COST;
  if (isCancelled) {
    return feeConfidence === financeFeeConfidences.ACTUAL
      ? financeProfitStatuses.ACTUAL
      : financeProfitStatuses.ESTIMATED;
  }
  if (actualVendorTotalAmount !== null && actualVendorTotalAmount !== undefined) {
    return financeProfitStatuses.ACTUAL;
  }
  if (costBasis !== financeCostBases.VENDOR_INVOICE || feeConfidence !== financeFeeConfidences.ACTUAL) {
    return financeProfitStatuses.ESTIMATED;
  }
  return financeProfitStatuses.ACTUAL;
}

function calculateMargin({ customerPaidAmount, netRevenueAmount, feeAmount, refundAmount, discountAmount }, totalCostAmount, costStatus) {
  if (totalCostAmount === null || totalCostAmount === undefined || costStatus !== financeCostStatuses.PRESENT) {
    return { grossProfitAmount: null, grossMarginBps: null };
  }
  const grossProfitAmount = (netRevenueAmount ?? customerPaidAmount) - feeAmount - totalCostAmount - discountAmount;
  return {
    grossProfitAmount,
    grossMarginBps: customerPaidAmount > 0 ? Math.round((grossProfitAmount / customerPaidAmount) * 10000) : null,
  };
}

function calculateOrderPnl(snapshot = {}) {
  const canonical = snapshot.calculationVersion === 2 || snapshot.grossProfitAmount != null
    ? readSnapshotFinancials(snapshot) : calculateSnapshotFinancials(snapshot);
  const totalCostAmount = canonical.effectiveFulfillmentCostAmount;
  const baseCostAmount = totalCostAmount === null ? null
    : snapshot.actualVendorTotalAmount != null ? (snapshot.actualVendorBaseCostAmount ?? 0) : (snapshot.baseCostAmount ?? 0);
  return {
    marketplaceFeeAmount: moneyAmount(snapshot.feeAmount),
    refundAmount: moneyAmount(snapshot.refundAmount),
    discountAmount: snapshot.financialStatus === 'CANCELLED' ? 0 : moneyAmount(snapshot.discountAmount),
    baseCostAmount,
    additionalFulfillmentCostAmount: totalCostAmount === null ? null : totalCostAmount - baseCostAmount,
    totalCostAmount,
    totalDeductionAmount: totalCostAmount === null ? null
      : moneyAmount(snapshot.customerPaidAmount) - canonical.recognizedNetRevenueAmount + moneyAmount(snapshot.feeAmount) + totalCostAmount,
    profitAmount: canonical.profitBeforeAdsAmount,
  };
}

const snapshotItemFields = 'orderId orderedAt shopId salesChannelCode marketplaceCode sku price status externalStatus finance externalData.finance';

async function loadOrderItem(orderItemId, select) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderPublic.findItemById(orderItemId, { select });
  if (!item) throw notFound('Order item not found');
  return item;
}

async function loadSnapshotItem(orderItemId) {
  const item = await loadOrderItem(orderItemId, snapshotItemFields);
  if (item.orderedAt) return item;
  const order = await orderPublic.findById(item.orderId, { select: 'orderedAt' });
  return { ...item, orderedAt: order?.orderedAt || null };
}

function resolveOrderItemImageUrl(item = {}, listing = null) {
  return listing?.productImageUrl
    || item?.listingImage?.sourceUrl
    || item?.externalData?.etsy?.listingImageUrl
    || item?.externalData?.etsy?.listingImageThumbnailUrl
    || item?.externalData?.productImageUrl
    || item?.externalData?.imageUrl
    || null;
}

function visibleSnapshot(row, auth) {
  if (!auth?.actionRbac) return row;
  const fields = financeAccess.snapshotVisibility(auth, row.children || [row]);
  const result = maskSnapshotAmounts(row, fields);
  if (!row.children) return result;
  return { ...result, children: row.children.map(child => visibleSnapshot(child, auth)) };
}

function visibleOrderSummary(result, auth) {
  if (!auth?.actionRbac) return result;
  const fields = financeAccess.snapshotVisibility(auth, result.snapshots);
  return {
    ...maskSnapshotAmounts(result, fields),
    snapshots: result.snapshots.map(snapshot => visibleSnapshot(snapshot, auth)),
    ...(result.summary && { summary: maskSnapshotAmounts(result.summary, fields) }),
    ...(result.summaryByCurrency && { summaryByCurrency: result.summaryByCurrency.map(group => visibleOrderSummary(group, auth)) }),
  };
}

function visiblePage(response, query, auth) {
  if (!auth?.actionRbac) return response;
  // Currency totals cover the full query, including rows outside this page.
  const dimensions = (query.accessOr || [{}]).map(condition => ({ ...condition, ...query }));
  const fields = financeAccess.snapshotVisibility(auth, dimensions);
  return {
    ...response,
    items: response.items.map(row => visibleSnapshot(row, auth)),
    summaryByCurrency: response.summaryByCurrency.map(group => maskSnapshotAmounts(group, fields)),
  };
}

async function listSnapshots(query = {}, authContext) {
  const { externalOrderId, batchSearch, search, ...snapshotQuery } = query;
  const references = batchSearch ? await orderPublic.resolveBatchSearch(batchSearch) : null;
  let orderItemIds = null;
  if (references) {
    orderItemIds = [...new Set(references.filter(ref => ref.orderItemId).map(ref => String(ref.orderItemId)))];
  } else if (search) {
    orderItemIds = [...new Set((await orderPublic.resolveSearch(search)).filter(ref => ref.orderItemId).map(ref => String(ref.orderItemId)))];
  } else if (externalOrderId) {
    orderItemIds = (await orderPublic.findItemIds({ externalOrderId })).map(String);
  }
  const resolvedSnapshotQuery = scopedReadQuery(
    orderItemIds === null ? snapshotQuery : { ...snapshotQuery, orderItemIds },
    authContext,
  );
  const key = mongoose.mongo.BSON.EJSON.stringify([resolvedSnapshotQuery, Boolean(authContext)]);
  const { result, response: shared } = await shareInFlight(pendingSnapshotPages, key, () =>
    readSnapshotPage(resolvedSnapshotQuery, authContext),
  );
  assertSnapshotReadAccess(result.items, authContext);
  const response = visiblePage(shared, resolvedSnapshotQuery, authContext);
  if (references) {
    const ids = await repository.listMatchingItemIds(resolvedSnapshotQuery);
    const visible = new Set(ids.map(String));
    const matches = new Set(references.filter(ref => visible.has(String(ref.orderItemId))).map(ref => ref.value));
    return { ...response, batchMatched: batchSearch.values.filter(value => matches.has(value)) };
  }
  return response;
}

function assertSnapshotReadAccess(snapshots, authContext) {
  if (authContext) {
    snapshots.forEach((snapshot) =>
      financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.READ),
    );
  }
}

async function hydrateSnapshotPage(result, authContext) {
  assertSnapshotReadAccess(result.items, authContext);
  const orderItems = await orderPublic.findItemsByIds(result.items.map((snapshot) => String(snapshot.orderItemId)), {
    select: 'externalOrderId listingId title sku listingImage.sourceUrl externalData.etsy.listingImageUrl externalData.etsy.listingImageThumbnailUrl externalData.productImageUrl externalData.imageUrl',
  });
  const listingIds = [...new Set(orderItems.map((i) => i.listingId).filter(Boolean).map(String))];
  const listings = listingIds.length ? await catalogPublic.getListingSummariesByIds(listingIds) : [];
  const listingById = new Map(listings.map((l) => [String(l._id || l.id), l]));
  const itemById = new Map(orderItems.map((item) => [String(item._id || item.id), item]));
  return { result, response: toPaginatedResponse({
    ...result,
    items: result.items.map((snapshot) => {
      const item = itemById.get(String(snapshot.orderItemId));
      const listing = item?.listingId ? listingById.get(String(item.listingId)) : null;
      return {
        ...snapshot,
        externalOrderId: item?.externalOrderId || null,
        productImageUrl: resolveOrderItemImageUrl(item, listing),
        productTitle: item?.title || listing?.title || null,
        productSku: item?.sku || listing?.sku || null,
        orderPnl: calculateOrderPnl(snapshot),
      };
    }),
  }) };
}

async function readSnapshotPage(query, authContext) {
  const [{ result, response }, summaryByCurrency, missing] = await Promise.all([
    repository.list(query).then((result) => hydrateSnapshotPage(result, authContext)),
    repository.summarizeOrderPnl(query),
    missingSnapshotItems(query),
  ]);
  response.summaryByCurrency = applyMissingCoverage(summaryByCurrency || [], missing);
  response.missingSnapshotCount = missing.length;
  if (result.groupedRows) response.items = applyMissingCoverage(result.groupedRows, missing, ['orderId', 'currency'], false).map(row => toOrderFinanceRowDto(row,
    response.items.filter(item => item.orderId === String(row.orderId) && item.revenue.currency === row.currency))).filter(Boolean);
  return { result, response };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

async function exportSnapshotsCsv(query = {}, authContext) {
  if (query.batchSearch || query.search) {
    const { batchSearch, search, ...filters } = query;
    const references = batchSearch ? await orderPublic.resolveBatchSearch(batchSearch) : await orderPublic.resolveSearch(search);
    query = { ...filters, orderItemIds: [...new Set(references.filter(ref => ref.orderItemId).map(ref => String(ref.orderItemId)))] };
  }
  const items = [];
  let page = 1;
  let total;
  do {
    const result = await listSnapshots({ ...query, groupBy: 'ITEM', page, limit: 100 }, authContext);
    items.push(...result.items);
    total = result.pagination.total;
    if (!result.items.length) break;
    page += 1;
  } while (items.length < total);
  return csvRows([
    [
      'Order ID',
      'Order item ID',
      'Channel',
      'Marketplace',
      'Seller',
      'Team',
      'Currency',
      'Customer paid (minor)',
      'Marketplace fees (minor)',
      'Refund (minor)',
      'Discount (minor)',
      'Base cost (minor)',
      'Total cost (minor)',
      'Profit (minor)',
      'Margin bps',
      'Cost status',
      'Snapshot status',
      'Missing cost reason',
      'Calculated at',
    ],
    ...items.map((snapshot) => [
      snapshot.externalOrderId || snapshot.orderId,
      snapshot.orderItemId,
      snapshot.salesChannelCode,
      snapshot.marketplaceCode,
      snapshot.seller?.employeeCode || snapshot.seller?.name,
      snapshot.team?.name || snapshot.team?.code,
      snapshot.revenue?.currency,
      snapshot.revenue?.customerPaidAmount,
      snapshot.orderPnl?.marketplaceFeeAmount ?? snapshot.revenue?.feeAmount,
      snapshot.orderPnl?.refundAmount ?? snapshot.revenue?.refundAmount,
      snapshot.orderPnl?.discountAmount ?? snapshot.revenue?.discountAmount,
      snapshot.cost?.baseCostAmount,
      snapshot.cost?.totalCostAmount,
      snapshot.orderPnl?.profitAmount ?? snapshot.margin?.grossProfitAmount,
      snapshot.margin?.grossMarginBps,
      snapshot.cost?.costStatus,
      snapshot.snapshotStatus,
      snapshot.cost?.missingCostReason,
      snapshot.calculatedAt,
    ]),
  ]);
}

async function listFilterOptions(authContext) {
  return repository.listFilterOptions(scopedReadQuery({}, authContext));
}

async function listFilterOptionsByQuery(query = {}) {
  return repository.listFilterOptions(query);
}

async function assertVendorRefundAccess(orderItemId, shopId, authContext) {
  const snapshot = await repository.findByOrderItem(orderItemId);
  if (!snapshot || String(snapshot.shopId) !== String(shopId)) throw forbidden();
  financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.WRITE);
}

async function getSnapshotByOrderItem(orderItemId, authContext) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const snapshot = await repository.findByOrderItem(orderItemId);
  if (!snapshot) return null;
  financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.READ);
  const sourceReferences = await financeImportRepository.listSourceReferencesByOrderItem(orderItemId);
  return visibleSnapshot(toFinanceSnapshotDto({ ...snapshot, sourceReferences, orderPnl: calculateOrderPnl(snapshot) }), authContext);
}

async function listSnapshotsByOrderItemIds(orderItemIds = [], authContext) {
  const uniqueIds = [...new Set(orderItemIds.map(String).filter(Boolean))];
  uniqueIds.forEach((orderItemId) => assertValidObjectId(orderItemId, 'orderItemId'));
  const snapshots = await repository.listByOrderItemIds(uniqueIds);
  if (authContext) {
    snapshots.forEach((snapshot) => financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.READ));
  }
  return snapshots.map((snapshot) => visibleSnapshot(toFinanceSnapshotDto({ ...snapshot, orderPnl: calculateOrderPnl(snapshot) }), authContext));
}

async function listActualFulfillmentTotals(orderItemIds, authContext = {}) {
  if (authContext.actionRbac) {
    if (!authPublic.canAction(authContext, 'FINANCE_SNAPSHOTS:READ_COST')) return [];
    authContext = authPublic.projectAction(authContext, 'FINANCE_SNAPSHOTS:READ_COST', [financePermissions.READ]);
  }
  const query = financeAccess.scopedQuery({ orderItemIds }, authContext);
  if (!orderItemIds.length || query.accessOr?.length === 0) return [];
  const snapshots = await repository.listFulfillmentCostFields(query);
  return snapshots.flatMap((snapshot) => {
    const { costSource, effectiveFulfillmentCostAmount } = readSnapshotFinancials(snapshot);
    if (costSource !== 'ACTUAL' || effectiveFulfillmentCostAmount == null
      || !snapshot.currency || (snapshot.actualVendorCurrency && snapshot.actualVendorCurrency !== snapshot.currency)) return [];
    return [{
      orderItemId: String(snapshot.orderItemId),
      totalAmount: effectiveFulfillmentCostAmount,
      currency: snapshot.currency,
    }];
  });
}

function parseSellerEmployeeCode(sku) {
  const [employeeCode] = String(sku || '')
    .trim()
    .split('-');
  return employeeCode ? employeeCode.toUpperCase() : null;
}

async function resolveSellerDimensions(item = {}) {
  const sellerEmployeeCode = parseSellerEmployeeCode(item.sku);
  const dimensions = {
    sellerEmployeeCode,
    sellerAccountId: null,
    sellerName: null,
    teamId: null,
    teamName: null,
    teamCode: null,
    departmentId: null,
    departmentName: null,
    departmentCode: null,
  };

  if (!sellerEmployeeCode) return dimensions;

  const profile = await hrPublic.getEmployeeProfileByEmployeeCode(sellerEmployeeCode);
  if (!profile?.accountId) return dimensions;

  const [organization] = await organizationPublic.listAccountOrganizationSummaries([String(profile.accountId)]);
  return {
    ...dimensions,
    sellerAccountId: profile.accountId,
    sellerName: profile.fullName || null,
    teamId: organization?.team?.id || null,
    teamName: organization?.team?.name || null,
    teamCode: organization?.team?.code || null,
    departmentId: organization?.department?.id || null,
    departmentName: organization?.department?.name || null,
    departmentCode: organization?.department?.code || null,
  };
}

async function missingSnapshotItems(query = {}) {
  // Items without a calculation have no CALCULATED_AT membership.
  if (query.dateBasis === 'CALCULATED_AT') return [];
  const missing = [];
  const dimensions = new Map();
  let after;
  for (;;) {
    const items = await orderPublic.pageFinanceItems(query, after, 500, { snapshotCollection: repository.snapshotCollection });
    if (!items.length) break;
    for (const item of items) {
      const code = parseSellerEmployeeCode(item.sku);
      if (!dimensions.has(code)) dimensions.set(code, await resolveSellerDimensions(item));
      const row = { ...item, ...dimensions.get(code), date: item.orderedAt ? reportDateKey(item.orderedAt, query.timeZone) : null };
      if (['sellerAccountId', 'teamId', 'departmentId'].some(key => query[key] && String(row[key]) !== String(query[key]))) continue;
      if (Array.isArray(query.accessOr) && !query.accessOr.some(condition => Object.entries(condition).every(([key, value]) => String(row[key]) === String(value)))) continue;
      missing.push(row);
    }
    if (items.length < 500) break;
    after = items.at(-1)._id;
  }
  return missing;
}

function applyMissingCoverage(rows, missing, keys = ['currency'], includeMissingGroups = true) {
  const keyOf = row => keys.map(key => String(row[key] ?? '')).join('|');
  const groups = new Map(rows.map(row => [keyOf(row), { ...row, missingSnapshotCount: 0 }]));
  for (const item of missing) {
    const key = keyOf(item);
    if (!groups.has(key) && !includeMissingGroups) continue;
    const row = groups.get(key) || { ...Object.fromEntries(keys.map(field => [field, item[field]])), itemCount: 0, missingCostCount: 0 };
    row.missingSnapshotCount = (row.missingSnapshotCount || 0) + 1;
    row.missingCostCount = (row.missingCostCount || 0) + 1;
    row.itemCount = (row.itemCount || 0) + 1;
    if (keys.includes('date')) {
      const orders = new Map((row.orderIds || []).filter(Boolean).map(id => [String(id), id]));
      if (item.orderId) orders.set(String(item.orderId), item.orderId);
      row.orderIds = [...orders.values()];
      row.orderCount = orders.size;
    }
    if (keys.includes('date') && keys.includes('sellerEmployeeCode')) {
      if (item.price) row.revenueAmount = (row.revenueAmount || 0) + moneyAmount(item.price.itemPriceAmount) + moneyAmount(item.price.shippingPriceAmount);
      row.sellerAccountId ||= item.sellerAccountId || null;
      row.sellerName ||= item.sellerName || null;
    }
    for (const field of ['totalCostAmount', 'effectiveFulfillmentCostAmount', 'profitAmount', 'grossProfitAmount', 'netProfitAmount', 'profitBeforeAdsAmount', 'profitAfterAdsAmount', 'profitAfterOperatingCostsAmount', 'marginBps', 'grossMarginBps', 'netMarginBps', 'costVarianceAmount', 'additionalFulfillmentCostAmount', 'totalDeductionAmount']) row[field] = null;
    groups.set(key, row);
  }
  return [...groups.values()];
}

async function summarizeWithCoverage(method, query, keys) {
  const [rows, missing] = await Promise.all([repository[method](query), missingSnapshotItems(query)]);
  return applyMissingCoverage(rows, missing, keys);
}

async function summarizeDaily(query = {}) {
  return summarizeWithCoverage('summarizeDaily', query, ['date', 'shopId', 'salesChannelCode', 'marketplaceCode', 'currency']);
}

async function summarizeQuality(query = {}) {
  return summarizeWithCoverage('summarizeQuality', query, ['currency']);
}

async function summarizeDailyProfit(query = {}) {
  return summarizeWithCoverage('summarizeDailyProfit', query, ['date', 'shopId', 'salesChannelCode', 'marketplaceCode', 'currency']);
}

async function listOrderProfitability(query = {}) {
  const [result, missing] = await Promise.all([repository.listOrderProfitability(query), missingSnapshotItems(query)]);
  result.items = applyMissingCoverage(result.items, missing, ['orderId', 'currency'], false);
  result.summaryByCurrency = applyMissingCoverage(result.summaryByCurrency || [], missing);
  return { ...result, items: await hydrateProfitabilityRows(result.items) };
}

async function* orderProfitabilityBatches(query = {}) {
  const batchSize = 250;
  const missing = await missingSnapshotItems(query);
  const prepare = rows => hydrateProfitabilityRows(applyMissingCoverage(rows, missing, ['orderId', 'currency'], false));
  const cursor = repository.orderProfitabilityCursor(query, batchSize);
  let rows = [];
  try {
    for await (const row of cursor) {
      rows.push(row);
      if (rows.length === batchSize) {
        yield await prepare(rows);
        rows = [];
      }
    }
    if (rows.length) yield await prepare(rows);
  } finally {
    await cursor.close();
  }
}

async function hydrateProfitabilityRows(rows) {
  const orderItemIds = rows.flatMap((row) => (row.orderItemIds || []).map(String));
  const orderItems = await orderPublic.findItemsByIds(orderItemIds);
  const listingIds = [...new Set(orderItems.map((i) => i.listingId).filter(Boolean).map(String))];
  const listings = listingIds.length ? await catalogPublic.getListingSummariesByIds(listingIds) : [];
  const listingById = new Map(listings.map((l) => [String(l._id || l.id), l]));
  const itemById = new Map(orderItems.map((item) => [String(item._id || item.id), item]));
  const externalOrderIdByItemId = new Map(
    orderItems.map((item) => [String(item._id || item.id), item.externalOrderId || null]),
  );
  return rows.map(({ orderItemIds, orderId, shopId, ...row }) => {
    const thumbnails = (orderItemIds || []).map((id) => {
      const item = itemById.get(String(id));
      if (!item) return null;
      const listing = item.listingId ? listingById.get(String(item.listingId)) : null;
      return {
        orderItemId: String(item._id || item.id),
        title: item.title || listing?.title || null,
        sku: item.sku || listing?.sku || null,
        asin: item.asin || listing?.asin || null,
        quantity: item.quantity || 1,
        imageUrl: resolveOrderItemImageUrl(item, listing),
      };
    }).filter(Boolean);

    return {
      ...row,
      orderId: String(orderId),
      shopId: String(shopId),
      externalOrderId: externalOrderIdByItemId.get(String(orderItemIds?.[0])) || null,
      productImageUrl: thumbnails[0]?.imageUrl || null,
      productTitle: thumbnails[0]?.title || null,
      productSku: thumbnails[0]?.sku || null,
      itemThumbnails: thumbnails,

    };
  });
}

async function summarizeAdsByChannel(query = {}) {
  return repository.summarizeAdsByChannel(query);
}

async function summarizeAdsDaily(query = {}) {
  return repository.summarizeAdsDaily(query);
}

async function summarizeAdsBySeller(query = {}) {
  return repository.summarizeAdsBySeller(query);
}

function toDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function countDays(dateFrom, dateTo, timeZone) {
  const start = toDate(dateFrom);
  const end = toDate(dateTo);
  if (!start || !end || end < start) return 0;
  const startUtc = new Date(reportDateKey(start, timeZone)).getTime();
  const endUtc = new Date(reportDateKey(end, timeZone)).getTime();
  return Math.floor((endUtc - startUtc) / 86400000) + 1;
}

function applyOperatingCost(row, operatingCostAmount, extra = {}) {
  const revenueAmount = moneyAmount(row.revenueAmount);
  const grossProfitAmount = nullableMoneyAmount(row.grossProfitAmount);
  const netProfitAmount = grossProfitAmount === null ? null : grossProfitAmount - operatingCostAmount;
  const partialGrossProfitAmount = nullableMoneyAmount(row.partialGrossProfitAmount);
  const partialOperatingCostAmount =
    partialGrossProfitAmount === null || revenueAmount === 0
      ? null
      : Math.round((operatingCostAmount * moneyAmount(row.partialRevenueAmount)) / revenueAmount);
  const partialNetProfitAmount =
    partialGrossProfitAmount === null ? null : partialGrossProfitAmount - (partialOperatingCostAmount || 0);
  return {
    ...row,
    ...extra,
    operatingCostAmount,
    netProfitAmount,
    netMarginBps:
      netProfitAmount !== null && revenueAmount > 0 ? Math.round((netProfitAmount / revenueAmount) * 10000) : null,
    ...(partialNetProfitAmount === null ? {} : { partialNetProfitAmount }),
  };
}

async function dashboardRevisions(query) {
  const [finance, orders] = await Promise.all([
    repository.dashboardFinanceRevisions(query), orderPublic.dashboardOrderRevisions(query),
  ]);
  return [...finance, orders];
}

async function dashboardDays(query) {
  const [daily, sellers, missing] = await Promise.all([
    repository.summarizeDailyProfit(query), repository.dashboardSellerDays(query), missingSnapshotItems(query),
  ]);
  return {
    daily: applyMissingCoverage(daily, missing, ['date', 'shopId', 'salesChannelCode', 'marketplaceCode', 'currency']),
    // A missing snapshot contributes a current item, never revenue or a prior-period sale.
    sellers: [...sellers, ...missing.map(({ date, sellerEmployeeCode, currency, salesChannelCode }) => ({
      date, sellerEmployeeCode, currency, salesChannelCode, itemCount: 1, missing: true,
    }))],
  };
}

async function summarizeSellerRanking(query) {
  // Include missing snapshots in the current item count only, as in the full seller report.
  const [rows, missing] = await Promise.all([repository.summarizeSellerRanking(query), missingSnapshotItems(query)]);
  return applyMissingCoverage(rows, missing, ['sellerEmployeeCode', 'currency'], false);
}

async function summarizeBySeller(query = {}) {
  const [rows, reportDates] = await Promise.all([summarizeWithCoverage('summarizeBySeller', query, ['sellerEmployeeCode', 'currency']), getReportDateKeys(query)]);
  const operatingCosts = await resolveOperatingCosts(
    rows.flatMap((row) => reportDates.map((date) => ({ sellerAccountId: row.sellerAccountId, date }))),
    query.timeZone,
  );
  return rows
    .map((row) =>
      applyOperatingCost(
        row,
        reportDates.reduce((total, date) => total + (operatingCosts.get(`${row.sellerAccountId}|${date}`) || 0), 0),
        {
          operatingCostDays: reportDates.filter((date) => operatingCosts.has(`${row.sellerAccountId}|${date}`)).length,
          operatingCostCoverage: reportDates.length && reportDates.every(date => operatingCosts.has(`${row.sellerAccountId}|${date}`)) ? 'RECORDED' : 'MISSING',
        },
      ),
    )
    .sort((left, right) => String(left.sellerEmployeeCode || '').localeCompare(String(right.sellerEmployeeCode || '')));
}

async function resolveOperatingCosts(rows = [], timeZone) {
  const accountIds = [
    ...new Set(
      rows
        .map((row) => row.sellerAccountId)
        .filter(Boolean)
        .map(String),
    ),
  ];
  if (!accountIds.length) return new Map();
  const accounts = await authPublic.listOperatingCostAccounts(accountIds);
  const byId = new Map(accounts.map((account) => [String(account._id), account]));
  return new Map(
    rows.flatMap((row) => {
      const account = byId.get(String(row.sellerAccountId));
      const start = account?.operatingCostStartedAt || account?.createdAt;
      const end = account?.deactivatedAt;
      if (!account || (account.createdAt && row.date < reportDateKey(account.createdAt, timeZone)) || (end && row.date > reportDateKey(end, timeZone))) return [];
      const applies =
        account &&
        Number(account.operatingCostAmount) > 0 &&
        start && row.date >= reportDateKey(start, timeZone);
      return [[`${row.sellerAccountId}|${row.date}`, applies ? Number(account.operatingCostAmount) : 0]];
    }),
  );
}

async function getReportDays(query = {}) {
  return (await getReportDateKeys(query)).length;
}

async function getReportDateKeys(query = {}) {
  const bounds = query.dateFrom && query.dateTo ? null : await repository.findDateBounds(query);
  const start = toDate(query.dateFrom || bounds?.dateFrom);
  const days = countDays(start, query.dateTo || bounds?.dateTo, query.timeZone);
  if (!start || !days) return [];
  const firstDay = new Date(reportDateKey(start, query.timeZone));
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(firstDay.getTime() + index * 86400000);
    return date.toISOString().slice(0, 10);
  });
}

async function summarizeSellerDaily(query = {}) {
  const rows = await summarizeWithCoverage('summarizeSellerDaily', query, ['date', 'sellerEmployeeCode', 'currency']);
  const operatingCosts = await resolveOperatingCosts(rows, query.timeZone);
  return rows.map((row) => {
    const operatingCostAmount = operatingCosts.get(`${row.sellerAccountId}|${row.date}`) || 0;
    return applyOperatingCost(row, operatingCostAmount, { operatingCostDays: operatingCostAmount ? 1 : 0,
      operatingCostCoverage: operatingCosts.has(`${row.sellerAccountId}|${row.date}`) ? 'RECORDED' : 'MISSING' });
  });
}

async function summarizeAdsSellerDaily(query = {}) {
  return repository.summarizeAdsSellerDaily(query);
}

async function summarizeByTeam(query = {}) {
  const rows = await summarizeWithCoverage('summarizeByTeam', query, ['teamId', 'currency']);
  return rows
    .map((row) => applyOperatingCost(row, 0, { activeSellerCount: row.activeSellerCount, operatingCostDays: 0, operatingCostCoverage: 'MISSING' }))
    .sort((left, right) => String(left.teamCode || '').localeCompare(String(right.teamCode || '')));
}

function assertRecalculationAccess(current, target, auth) {
  if (current) financeAccess.assertSnapshotAccess(current, auth, financePermissions.WRITE);
  if (!current || auth?.actionRbac) financeAccess.assertSnapshotAccess(target, auth, financePermissions.WRITE);
}

// Validate all existing and prospective owners before creating the first order guard.
// buildSnapshotPayload repeats these checks using the current state under the lock.
async function preflightOrder(orderId, auth, sellers = new Map()) {
  assertValidObjectId(orderId, 'orderId');
  const items = await orderPublic.listItemsByOrder(orderId, { select: 'shopId sku' });
  if (!items?.length) throw notFound('Order items not found');
  const snapshots = await repository.listByOrderItemIds(items.map(item => String(item._id || item.id)));
  const current = new Map(snapshots.map(snapshot => [String(snapshot.orderItemId), snapshot]));
  for (const item of items) {
    const code = parseSellerEmployeeCode(item.sku);
    if (!sellers.has(code)) sellers.set(code, await resolveSellerDimensions(item));
    const target = { shopId: item.shopId, ...sellers.get(code) };
    assertRecalculationAccess(current.get(String(item._id || item.id)), target, auth);
  }
}

async function buildSnapshotPayload(orderItemId, authContext, session) {
  const item = await loadSnapshotItem(orderItemId);
  const loadFinancialInputs = () => Promise.all([
    mappingPublic.getFulfillmentPlanForOrderItem(orderItemId),
    shipmentPublic.getShipmentByOrderItem(orderItemId),
    financeImportRepository.sumFeesByOrderItem(orderItemId),
    financeImportRepository.sumRefundsByOrderItem(orderItemId),
    financeImportRepository.hasAllocatedFeesByOrderItem(orderItemId),
  ]);
  const [existingSnapshot, sellerDimensions, financialInputs] = await Promise.all([
    session ? repository.findByOrderItem(orderItemId, { session }) : repository.findByOrderItem(orderItemId),
    resolveSellerDimensions(item),
    authContext?.system === true ? loadFinancialInputs() : null,
  ]);
  assertRecalculationAccess(existingSnapshot, { shopId: item.shopId, ...sellerDimensions }, authContext);

  const [fulfillmentPlan, shipment, feeAmount, refundAmount, hasAllocatedFees] =
    financialInputs || await loadFinancialInputs();
  const revenue = calculateRevenue(item, { feeAmount, refundAmount, hasAllocatedFees });
  const isCancelled = revenue.financialStatus === 'CANCELLED' || String(item.status || '').toUpperCase() === 'CANCELLED';
  const isZeroCost = isCancelled && existingSnapshot?.actualVendorTotalAmount == null
    && !String(shipment?.trackingNumber || '').trim()
    && !await shipmentPublic.hasTrackingHistoryForOrderItem(orderItemId);
  const cost = {
    ...calculateCost(fulfillmentPlan, isZeroCost),
    estimatedCostCurrency: isZeroCost ? null : fulfillmentPlan?.costEstimate?.currency || null,
  };
  if (!fulfillmentPlan && existingSnapshot?.actualVendorTotalAmount != null) {
    cost.costLines = (existingSnapshot.costLines || []).filter(line => line.code === 'LNG_FULFILLMENT_FEE');
  }
  const canonical = calculateSnapshotFinancials({ ...existingSnapshot, ...revenue, ...cost });
  const margin = { grossProfitAmount: canonical.profitBeforeAdsAmount, grossMarginBps: canonical.profitBeforeAdsAmount !== null && revenue.customerPaidAmount > 0 ? Math.round(canonical.profitBeforeAdsAmount / revenue.customerPaidAmount * 10000) : null };
  const payload = {
    orderId: item.orderId,
    orderItemId,
    orderedAt: item.orderedAt || null,
    shopId: item.shopId,
    salesChannelCode: item.salesChannelCode,
    marketplaceCode: item.marketplaceCode,
    fulfillmentPlanId: fulfillmentPlan?.id || null,
    vendorProductId: fulfillmentPlan?.vendorProduct?.id || null,
    vendorCostCenterId: fulfillmentPlan?.vendorCostCenter?.id || null,
    costRateVersion: fulfillmentPlan?.costEstimate?.costRateVersion ?? null,
    costRateEffectiveFrom: fulfillmentPlan?.costEstimate?.costRateEffectiveFrom || null,
    shipmentId: shipment?.id || shipment?.shipmentId || null,
    ...sellerDimensions,
    ...revenue,
    ...cost,
    ...margin,
    ...canonical,
    calculatedAt: new Date(),
  };
  payload.calculationHistory = [
    {
      calculationVersion: payload.calculationVersion,
      calculatedAt: payload.calculatedAt,
      snapshotStatus: payload.snapshotStatus,
      costStatus: payload.costStatus,
      missingCostReason: payload.missingCostReason,
    },
    ...(existingSnapshot?.calculationHistory || []),
  ].slice(0, 20);
  return { item, payload, existingSnapshot };
}

function recalculationAuditChanges(previous, snapshot) {
  const changes = {};
  for (const field of RECALCULATION_AUDIT_FIELDS) {
    const before = previous?.[field] ?? null;
    const after = snapshot[field] ?? null;
    if (before !== after) changes[field] = { before, after };
  }
  return changes;
}

async function calculateAndUpsertOrderItem(orderItemId, authContext, session, automatic = false) {
  const { item, payload, existingSnapshot } = await buildSnapshotPayload(orderItemId, authContext, session);
  const unchanged = automatic && repository.matchesCalculatedValues(existingSnapshot, payload);
  const snapshot = unchanged ? existingSnapshot : await repository.upsertByOrderItem(orderItemId, payload, { session });
  const result = toFinanceSnapshotDto({ ...snapshot, orderPnl: calculateOrderPnl(snapshot) });
  const changes = automatic && !unchanged ? recalculationAuditChanges(existingSnapshot, snapshot) : {};
  return { item, result, changes };
}

function recalculateOrderItem(orderItemId, authContext, httpContext) {
  return recalculateItem(orderItemId, authContext, httpContext, false);
}

function processRecalculationRequest(orderItemId) {
  return recalculateItem(orderItemId, { system: true, worker: true }, null, true);
}

function processLegacyRecalculationJob(orderItemId, importBatchId) {
  return recalculateItem(orderItemId, { system: true, worker: true }, null, false, importBatchId);
}

async function recalculateItem(orderItemId, authContext, httpContext, durableJob, importBatchId) {
  const operationId = recalculationOperationId();
  const work = async (session) => {
    const claim = durableJob && await requests.findPending(orderItemId, session);
    if (durableJob && !claim) return null;
    const automatic = authContext?.system === true && !authContext.accountId && !httpContext
      && (authContext.worker === true || authContext.source === 'MAPPING');
    const checkedAt = new Date();
    const { item, result, changes } = await calculateAndUpsertOrderItem(orderItemId, authContext, session, automatic);
    const batchIds = claim?.batchIds || [];
    let verifiedBatches = 0;
    if (!claim || await requests.complete(claim, checkedAt, session)) {
      for (const batchId of batchIds) {
        const batch = await financeImportRepository.markImportBatchRecalculationCompleted(batchId, orderItemId, { session });
        if (batch) verifiedBatches += 1;
      }
    }
    if (verifiedBatches !== batchIds.length) {
      changes.batchProgress = { expected: batchIds.length, verified: verifiedBatches };
    }
    if (!automatic || Object.keys(changes).length) {
      await recordRecalculationAudit(
        {
          action: 'FINANCE_ORDER_ITEM_RECALCULATED',
          entityType: 'ORDER_ITEM',
          entityId: orderItemId,
          shopId: item.shopId,
          metadata: { snapshotStatus: result.snapshotStatus, costStatus: result.cost?.costStatus },
          changes: automatic ? changes : null,
          operationId,
        },
        authContext,
        httpContext,
        session,
      );
    }
    return visibleSnapshot(result, authContext);
  };
  const item = await loadOrderItem(orderItemId, authContext?.actionRbac ? 'orderId shopId sku' : 'orderId');
  if (authContext?.actionRbac) {
    const current = await repository.findByOrderItem(orderItemId);
    assertRecalculationAccess(current, { shopId: item.shopId, ...await resolveSellerDimensions(item) }, authContext);
  }
  const result = await withOrderGuard(item.orderId, work);
  if (!durableJob && importBatchId) {
    await financeImportRepository.markImportBatchRecalculationCompleted(importBatchId, orderItemId);
  }
  return result;
}

async function recordFailedRequest(orderItemId, version, error) {
  return withFinanceTransaction(async (session) => {
    const claim = await requests.findPending(orderItemId, session);
    if (!claim || claim.requestedVersion !== version) return;
    for (const batchId of claim.batchIds) {
      await financeImportRepository.markImportBatchRecalculationFailed(batchId, orderItemId, error, { session });
    }
    await requests.blockFailedVersion(claim, error, session);
  });
}

async function releaseVendorCostForRematch(orderItemId, submission, shipped, authContext, session) {
  const snapshot = await repository.findByOrderItem(orderItemId, { session });
  if (!snapshot || !session) throw conflictForRematch();
  financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.WRITE);
  const { expectedAmount, currency, refundAmount, shipmentId } = shipped;
  const charge = submission.vendorCost;
  const review = snapshot.actualVendorAllocation?.cancellationRefundHistory?.at(-1);
  const submittedReview = charge?.allocation?.cancellationRefundHistory?.at(-1);
  // A reviewed charge is already net. Never apply a second refund during rematch.
  if (review || submittedReview || snapshot.actualVendorSource === 'MANUAL_VENDOR_REFUND'
    || charge?.source === 'MANUAL_VENDOR_REFUND' || shipped.refundRevision) {
    if (review?.confirmed !== true || submittedReview?.confirmed !== true || refundAmount !== 0
      || review.originalAmount !== submittedReview.originalAmount || review.refundAmount !== submittedReview.refundAmount
      || review.originalAmount - review.refundAmount !== expectedAmount
      || !shipped.refundRevision || snapshot.actualVendorCapturedAt?.toISOString() !== shipped.refundRevision
      || charge.capturedAt?.toISOString() !== shipped.refundRevision) throw conflictForRematch();
  }
  if (!Number.isSafeInteger(expectedAmount) || !Number.isSafeInteger(refundAmount)
    || refundAmount < 0 || refundAmount > expectedAmount
    || snapshot.actualVendorTotalAmount !== expectedAmount || charge?.totalAmount !== expectedAmount
    || charge.currency !== currency || snapshot.actualVendorCurrency !== currency || snapshot.currency !== currency
    || (snapshot.shipmentId && String(snapshot.shipmentId) !== shipmentId)
    || snapshot.actualVendorAllocation?.vendorOrderId !== charge.allocation?.vendorOrderId
    || snapshot.actualVendorAllocation?.orderItemIds?.length > 1 || charge.allocation?.orderItemIds?.length > 1
    || ['CANCELLED', 'REFUNDED'].includes(snapshot.financialStatus)) {
    throw conflictForRematch();
  }

  const retainedVendorCostAmount = (snapshot.retainedVendorCostAmount || 0) + (expectedAmount - refundAmount);
  if (!Number.isSafeInteger(retainedVendorCostAmount)) throw conflictForRematch();
  const reset = {
    ...vendorCostFields({}), ...calculateCost(null), retainedVendorCostAmount,
    estimatedCostCurrency: null, costRateVersion: null, costRateEffectiveFrom: null,
    vendorProductId: null, vendorCostCenterId: null, shipmentId: null, orderItemStatus: 'MAPPING_PENDING',
  };
  const canonical = calculateSnapshotFinancials({ ...snapshot, ...reset });
  const updated = await repository.updateActualVendorCost(orderItemId, {
    ...reset, ...canonical, grossProfitAmount: canonical.profitBeforeAdsAmount,
    grossMarginBps: null, calculatedAt: new Date(),
  }, { session });
  if (!updated) throw conflictForRematch();
  return retainedVendorCostAmount;
}

function conflictForRematch() {
  return appError('Verify the current single-item vendor charge and refund before rematching', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
}

async function updateActualVendorCost(orderItemId, vendorCost = {}, { persistSource, replacesVendorOrderId, previousCost, authContext } = {}) {
  if ((replacesVendorOrderId || previousCost) && typeof persistSource !== 'function') {
    throw appError('Cost reconciliation requires a guarded submission write', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
  }
  const item = await orderPublic.findItemById(orderItemId);
  if (!item) return null;
  return withOrderGuard(item.orderId, async (session) => {
    if (persistSource && !await persistSource(session)) return null;
    return applyActualVendorCost(orderItemId, vendorCost, { session }, { replacesVendorOrderId, previousCost, authContext });
  });
}

async function applyActualVendorCost(orderItemId, vendorCost, options, { replacesVendorOrderId, previousCost, authContext }) {
  let existingSnapshot = await repository.findByOrderItem(orderItemId, options);
  if (authContext) {
    if (!existingSnapshot) throw appError('Finance snapshot is unavailable', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
    financeAccess.assertSnapshotAccess(existingSnapshot, authContext, financePermissions.WRITE);
  }
  if (!existingSnapshot) {
    const { payload } = await buildSnapshotPayload(orderItemId, { system: true });
    existingSnapshot = await repository.upsertByOrderItem(orderItemId, payload, options);
  }
  if (previousCost && (existingSnapshot.actualVendorTotalAmount !== previousCost.totalAmount
    || existingSnapshot.actualVendorCurrency !== previousCost.currency
    || existingSnapshot.actualVendorSource !== previousCost.source)) {
    throw appError('Previous finance charge changed during reconciliation', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
  }
  if (vendorCost.capturedAt && existingSnapshot.actualVendorCapturedAt
    && new Date(vendorCost.capturedAt) < new Date(existingSnapshot.actualVendorCapturedAt)) {
    if (replacesVendorOrderId || previousCost) throw appError('Newer finance charge exists', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
    return toFinanceSnapshotDto(existingSnapshot);
  }
  if (existingSnapshot.actualVendorAllocation?.vendorOrderId && vendorCost.allocation?.vendorOrderId
    && existingSnapshot.actualVendorAllocation.vendorOrderId !== vendorCost.allocation.vendorOrderId
    && existingSnapshot.actualVendorAllocation.vendorOrderId !== replacesVendorOrderId) {
    throw appError('Replacement vendor charge needs reconciliation', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR);
  }
  const actualCost = vendorCostFields(vendorCost);
  if (existingSnapshot.calculationVersion === 2 && Object.entries(actualCost).every(([key, value]) =>
    key === 'actualVendorCapturedAt'
      ? new Date(value || 0).getTime() === new Date(existingSnapshot[key] || 0).getTime()
      : isDeepStrictEqual(value, existingSnapshot[key] ?? null))) return toFinanceSnapshotDto(existingSnapshot);
  const canonical = calculateSnapshotFinancials({ ...existingSnapshot, ...actualCost });
  const orderPnl = calculateOrderPnl({ ...existingSnapshot, ...actualCost, ...canonical });
  const calculatedAt = new Date();
  const updated = await repository.updateActualVendorCost(orderItemId, {
    ...actualCost,
    grossProfitAmount: orderPnl.profitAmount,
    grossMarginBps: orderPnl.totalCostAmount !== null && existingSnapshot.customerPaidAmount > 0
      ? Math.round((orderPnl.profitAmount / existingSnapshot.customerPaidAmount) * 10000)
      : null,
    ...canonical,
    calculatedAt,
    calculationHistory: [{ calculatedAt, calculationVersion: 2, snapshotStatus: existingSnapshot.snapshotStatus,
      costStatus: canonical.costStatus, missingCostReason: canonical.missingCostReason }, ...(existingSnapshot.calculationHistory || [])].slice(0, 20),
  }, options);
  return toFinanceSnapshotDto({ ...(updated || existingSnapshot), orderPnl });
}

function orderRecalculateSummary(orderId, snapshots = []) {
  const summary = snapshots.reduce(
    (acc, snapshot) => {
      acc.revenueAmount += snapshot.revenue?.customerPaidAmount || 0;
      if (snapshot.cost?.baseCostAmount !== null && snapshot.cost?.baseCostAmount !== undefined) {
        acc.baseCostAmount += snapshot.cost.baseCostAmount;
      }
      if (snapshot.margin?.grossProfitAmount !== null && snapshot.margin?.grossProfitAmount !== undefined) {
        acc.grossProfitAmount += snapshot.margin.grossProfitAmount;
      }
      if (snapshot.snapshotStatus === financeSnapshotStatuses.MISSING_COST) acc.missingCostCount += 1;
      return acc;
    },
    { revenueAmount: 0, baseCostAmount: 0, grossProfitAmount: 0, missingCostCount: 0 },
  );

  return {
    orderId: String(orderId),
    itemCount: snapshots.length,
    recalculatedCount: snapshots.length,
    missingCostCount: summary.missingCostCount,
    summary: {
      revenueAmount: summary.revenueAmount,
      baseCostAmount: summary.baseCostAmount,
      grossProfitAmount: summary.grossProfitAmount,
    },
    snapshots,
  };
}

async function recalculateOrder(orderId, authContext, httpContext) {
  if (authContext?.actionRbac) await preflightOrder(orderId, authContext);
  return recalculateCheckedOrder(orderId, authContext, httpContext);
}

async function recalculateCheckedOrder(orderId, authContext, httpContext) {
  assertValidObjectId(orderId, 'orderId');
  const operationId = recalculationOperationId();
  return withOrderGuard(orderId, async (session) => {
    const items = await orderPublic.listItemsByOrder(orderId);
    const snapshots = [];
    for (const item of items || []) {
      const calculated = await calculateAndUpsertOrderItem(String(item._id || item.id), authContext, session);
      snapshots.push(calculated.result);
    }
    const result = orderRecalculateSummary(orderId, snapshots);
    await recordRecalculationAudit(
      {
        action: 'FINANCE_ORDER_RECALCULATED',
        entityType: 'ORDER',
        entityId: orderId,
        shopId: items?.[0]?.shopId,
        metadata: {
          itemCount: result.itemCount,
          recalculatedCount: result.recalculatedCount,
          missingCostCount: result.missingCostCount,
        },
        operationId,
      },
      authContext,
      httpContext,
      session,
    );
    return visibleOrderSummary(result, authContext);
  });
}

async function recalculateOrders(orderIds = [], authContext, httpContext) {
  const uniqueOrderIds = [...new Set((orderIds || []).map(String).filter(Boolean))];
  const succeeded = [];
  const failed = [];
  let recalculatedItemCount = 0;

  if (authContext?.actionRbac) {
    const sellers = new Map();
    for (const orderId of uniqueOrderIds) await preflightOrder(orderId, authContext, sellers);
  }
  for (const orderId of uniqueOrderIds) {
    try {
      const result = await recalculateCheckedOrder(orderId, authContext, httpContext);
      recalculatedItemCount += result.recalculatedCount || 0;
      succeeded.push({
        orderId,
        itemCount: result.itemCount,
        recalculatedCount: result.recalculatedCount,
        missingCostCount: result.missingCostCount,
        summary: result.summary,
      });
    } catch (error) {
      failed.push({
        orderId,
        message: error.message,
        code: error.code || 'RECALCULATE_FAILED',
      });
    }
  }

  return {
    totalRequested: uniqueOrderIds.length,
    successCount: succeeded.length,
    failureCount: failed.length,
    recalculatedItemCount,
    succeeded,
    failed,
  };
}

async function getOrderSummary(orderId, authContext, query = {}) {
  assertValidObjectId(orderId, 'orderId');
  const scoped = scopedReadQuery({ ...query, orderId }, authContext);
  const [snapshots, missing] = await Promise.all([repository.listByOrder(orderId, scoped), missingSnapshotItems(scoped)]);
  snapshots.push(...missing.map(item => ({ ...item, orderItemId: item._id, _id: null, calculationVersion: 2,
    costStatus: 'MISSING', profitStatus: 'INCOMPLETE_COST', missingSnapshot: true, missingCostReason: 'SNAPSHOT_NOT_CALCULATED',
    effectiveFulfillmentCostAmount: null, profitBeforeAdsAmount: null })));
  if (authContext) {
    snapshots.forEach((snapshot) => financeAccess.assertSnapshotAccess(snapshot, authContext, financePermissions.READ));
  }
  const orderItems = await orderPublic.findItemsByIds(snapshots.map((s) => String(s.orderItemId)));
  const listingIds = [...new Set(orderItems.map((i) => i.listingId).filter(Boolean).map(String))];
  const listings = listingIds.length ? await catalogPublic.getListingSummariesByIds(listingIds) : [];
  const listingById = new Map(listings.map((l) => [String(l._id || l.id), l]));
  const itemById = new Map(orderItems.map((item) => [String(item._id || item.id), item]));
  const result = toOrderFinanceSummaryDto(
    orderId,
    snapshots.map((snapshot) => {
      const item = itemById.get(String(snapshot.orderItemId));
      const listing = item?.listingId ? listingById.get(String(item.listingId)) : null;
      return {
        ...snapshot,
        productImageUrl: resolveOrderItemImageUrl(item, listing),
        productTitle: item?.title || listing?.title || null,
        productSku: item?.sku || listing?.sku || null,
        orderPnl: calculateOrderPnl(snapshot),
      };
    }),
  );
  return visibleOrderSummary(result, authContext);
}

module.exports = {
  buildSnapshotPayload,
  withOrderGuard,
  recordFailedRequest,
  processRecalculationRequest,
  processLegacyRecalculationJob,
  calculateCost,
  calculateMargin,
  calculateOrderPnl,
  calculateRevenue,
  getOrderSummary,
  assertVendorRefundAccess,
  getSnapshotByOrderItem,
  exportSnapshotsCsv,
  listSnapshots,
  listFilterOptions,
  listFilterOptionsByQuery,
  listSnapshotsByOrderItemIds,
  listActualFulfillmentTotals,
  recalculateOrder,
  recalculateOrders,
  recalculateOrderItem,
  releaseVendorCostForRematch,
  updateActualVendorCost,
  summarizeBySeller,
  dashboardRevisions,
  dashboardDays,
  summarizeSellerRanking,
  summarizeSellerDaily,
  summarizeByTeam,
  summarizeAdsByChannel,
  summarizeAdsDaily,
  summarizeAdsBySeller,
  summarizeAdsSellerDaily,
  listConfirmedZeroAdsDays: repository.listConfirmedZeroAdsDays,
  resolveOperatingCosts,
  summarizeDaily,
  summarizeQuality,
  summarizeDailyProfit,
  orderProfitabilityBatches,
  listOrderProfitability,
};
