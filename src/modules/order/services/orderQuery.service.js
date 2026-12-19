const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { normalizePagination } = require('../../../shared/utils/pagination');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const { getMongoConnectionTelemetry } = require('../../../config/database');
const authPublic = require('../../auth/public');
const hrPublic = require('../../hr/public');
const orderAccess = require('./orderAccess.service');
const { prepareOrderSearch } = require('./orderSearch.service');
const { orderListTabs } = require('../constants/orderStatuses');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const orderCaseRepository = require('../repositories/orderCase.repository');
const orderTimelineService = require('./orderTimeline.service');
const orderWorkbenchProjectionRepository = require('../repositories/orderWorkbenchProjection.repository');
const { toOrderWorkbenchRow, unpackWorkbenchItem } = require('../dtos/orderWorkbenchProjection.dto');
const { toOriginalSku } = require('../dtos/orderItem.dto');
const { deriveWorkbenchDisplayStatus, isDisplayStage } = require('./orderWorkflow.service');
const { parseEmployeeCodeFromSku } = require('./orderImport.helpers');

function emptyPaginatedResult(query = {}) {
  const { page, limit } = normalizePagination(query);
  return {
    items: [],
    ...(query.batchSearch && { batchMatched: [] }),
    total: 0,
    totalItems: 0,
    page,
    limit,
    tabCounts: Object.fromEntries(Object.values(orderListTabs).map((tab) => [tab, 0])),
  };
}

function emptySummaryResult() {
  return {
    tabCounts: Object.fromEntries(Object.values(orderListTabs).map((tab) => [tab, 0])),
  };
}

function notFound(message) {
  return new AppError(message, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
}

function sellerItems(items, code) {
  return (items || []).filter(entry => parseEmployeeCodeFromSku((entry.item || entry).sku) === code);
}

function sellerPage(page, code) {
  return { ...page, items: (page.items || []).map(order => {
    if (!Array.isArray(order.items)) return order;
    const items = sellerItems(order.items, code);
    if (!order.order) return { ...order, items };
    const totalAmount = items.reduce((total, entry) => {
      const price = (entry.item || entry).price || {};
      return total + ['itemPriceAmount', 'itemTaxAmount', 'shippingPriceAmount', 'shippingTaxAmount', 'giftWrapPriceAmount', 'giftWrapTaxAmount']
        .reduce((amount, key) => amount + Number(price[key] || 0), 0)
        - Number(price.itemPromotionDiscountAmount || 0) - Number(price.shipPromotionDiscountAmount || 0);
    }, 0);
    return { ...order, items, order: { ...order.order, totalAmount, itemsCount: items.length,
      itemsSummary: (order.order.itemsSummary || []).filter(item => parseEmployeeCodeFromSku(item.sku) === code) } };
  }) };
}

async function listOrders(query = {}, authContext = {}) {
  query = await prepareOrderSearch(query, authContext);
  if (isDisplayStage(query.stage)) {
    const resolved = await resolveSourceStage({ ...query, tab: undefined }, authContext);
    query = { ...resolved, tab: query.tab };
  }
  const { shopIds: scopedShopIds, assignedStaffIds, sellerEmployeeCode } = await orderAccess.getOrderReadConstraint(authContext);
  if (sellerEmployeeCode && scopedShopIds?.length) query = { ...query, shopIds: scopedShopIds };
  if (sellerEmployeeCode) return sellerPage(await orderRepository.list({ ...query, employeeCode: sellerEmployeeCode }), sellerEmployeeCode);
  if (scopedShopIds === null) {
    return orderRepository.list(query);
  }

  if (assignedStaffIds?.length) {
    return orderRepository.list({ ...query, assignedStaffIds });
  }

  if (scopedShopIds.length === 0) {
    return emptyPaginatedResult(query);
  }

  if (query.shopId && !scopedShopIds.includes(String(query.shopId))) {
    return emptyPaginatedResult(query);
  }

  return orderRepository.list({
    ...query,
    shopIds: query.shopId ? [query.shopId] : scopedShopIds,
  });
}

async function listWorkbenchOrders(query = {}, authContext = {}) {
  const { shopIds: scopedShopIds, assignedStaffIds, sellerEmployeeCode } = await orderAccess.getOrderReadConstraint(authContext);
  if (sellerEmployeeCode && scopedShopIds?.length) query = { ...query, shopIds: scopedShopIds };
  if (sellerEmployeeCode) return sellerPage(await orderRepository.listWorkbench({ ...query, employeeCode: sellerEmployeeCode }), sellerEmployeeCode);
  if (scopedShopIds === null) {
    return orderRepository.listWorkbench(query);
  }

  if (assignedStaffIds?.length) {
    return orderRepository.listWorkbench({ ...query, assignedStaffIds });
  }

  if (scopedShopIds.length === 0) {
    return emptyPaginatedResult(query);
  }

  if (query.shopId && !scopedShopIds.includes(String(query.shopId))) {
    return emptyPaginatedResult(query);
  }

  return orderRepository.listWorkbench({
    ...query,
    shopIds: query.shopId ? [query.shopId] : scopedShopIds,
  });
}

async function listWorkbenchProjections(query = {}, authContext = {}) {
  const { shopIds: scopedShopIds, assignedStaffIds, sellerEmployeeCode } = await orderAccess.getOrderReadConstraint(authContext);
  if (sellerEmployeeCode && scopedShopIds?.length) query = { ...query, shopIds: scopedShopIds };
  if (sellerEmployeeCode) return sellerPage(await orderWorkbenchProjectionRepository.findPage({
    ...query, employeeCode: sellerEmployeeCode, sellerEmployeeCode,
  }), sellerEmployeeCode);
  if (scopedShopIds === null) return orderWorkbenchProjectionRepository.findPage(query);
  if (assignedStaffIds?.length) return orderWorkbenchProjectionRepository.findPage({ ...query, assignedStaffIds });
  if (scopedShopIds.length === 0) return emptyPaginatedResult(query);
  if (query.shopId && !scopedShopIds.includes(String(query.shopId))) return emptyPaginatedResult(query);
  return orderWorkbenchProjectionRepository.findPage({
    ...query,
    shopIds: query.shopId ? [query.shopId] : scopedShopIds,
  });
}

async function getOrderSummary(query = {}, authContext = {}) {
  const projectionRead = process.env.ORDER_WORKBENCH_PROJECTION_READ === 'true';
  const summaryRepository = projectionRead
    ? orderWorkbenchProjectionRepository
    : orderRepository;
  const readSummary = async (summaryQuery) => {
    const startedAt = Date.now();
    summaryQuery = await prepareOrderSearch(summaryQuery, authContext);
    const resolved = !projectionRead && isDisplayStage(summaryQuery.stage)
      ? await resolveSourceStage({ ...summaryQuery, tab: undefined }, authContext) : summaryQuery;
    const tabCounts = await summaryRepository.countByTabs(resolved);
    warnIfSummarySlow(startedAt, { projectionRead });
    return { tabCounts };
  };
  const { shopIds: scopedShopIds, assignedStaffIds, sellerEmployeeCode } = await orderAccess.getOrderReadConstraint(authContext);
  if (sellerEmployeeCode && scopedShopIds?.length) query = { ...query, shopIds: scopedShopIds };
  if (sellerEmployeeCode) return readSummary({
    ...query, employeeCode: sellerEmployeeCode, ...(projectionRead && query.stage ? { sellerEmployeeCode } : {}),
  });
  if (scopedShopIds === null) {
    return readSummary(query);
  }

  if (assignedStaffIds?.length) {
    return readSummary({ ...query, assignedStaffIds });
  }

  if (scopedShopIds.length === 0) {
    return emptySummaryResult();
  }

  if (query.shopId && !scopedShopIds.includes(String(query.shopId))) {
    return emptySummaryResult();
  }

  return readSummary({
    ...query,
    shopIds: query.shopId ? [query.shopId] : scopedShopIds,
  });
}

async function getOrder(orderId, authContext = {}) {
  assertValidObjectId(orderId, 'orderId');
  const order = await orderRepository.findById(orderId);

  if (!order) {
    throw notFound('Order not found');
  }

  await orderAccess.assertCanReadOrder(order, authContext);
  return order;
}

function getCustomizationPublic() {
  return require('../../customization/public');
}

function getMappingPublic() {
  return require('../../mapping/public');
}

function getProductionPublic() {
  return require('../../production/public');
}

function getCatalogPublic() {
  return require('../../catalog/public');
}

function getShopPublic() {
  return require('../../shop/public');
}

function getShipmentPublic() {
  return require('../../shipment/public');
}

function internalReadContext(authContext = {}, source = 'ORDER_READ_MODEL') {
  return {
    system: true,
    source,
    accountId: authContext.accountId,
  };
}

async function listSellerProfiles(items = []) {
  const employeeCodes = [...new Set(items
    .map((item) => parseEmployeeCodeFromSku(item.sku))
    .filter(Boolean))];

  if (employeeCodes.length === 0) return new Map();

  const profiles = await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes);
  return new Map((profiles || [])
    .filter((profile) => profile && profile.employeeCode)
    .map((profile) => [String(profile.employeeCode).toUpperCase(), profile]));
}

function getItemSeller(item = {}, sellerByEmployeeCode = new Map()) {
  const employeeCode = parseEmployeeCodeFromSku(item.sku);
  if (!employeeCode) return null;

  const profile = sellerByEmployeeCode.get(String(employeeCode).toUpperCase());
  return {
    employeeCode,
    name: profile?.fullName || null,
  };
}

function getProjectionScaleByAccountId(production = null) {
  if (!production) return null;
  const assignee = production.assignedDesigner || production.scaleBy;
  const candidates = [production.assignedDesignUserId, assignee?.id, assignee];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate !== 'object') return String(candidate);
    const id = candidate._id || candidate.id;
    if (id) return String(id);
    if (typeof candidate.toString === 'function' && candidate.toString() !== '[object Object]') {
      return String(candidate);
    }
  }
  return null;
}

function scaleWorkerAccountIds(production) {
  const checks = [
    ...(production?.scaledOutputs || []),
    ...(production?.qcPreviewFileChecks || []),
    ...(production?.fileChecks || []),
  ];
  return [...new Set(checks
    .filter((check) => check?.outputWorkerId && check.sourceType !== 'PSD_TEMPLATE'
      && (check.outputAssetId || check.outputAssetDownloadUrl))
    .map((check) => String(check.outputWorkerId)))];
}

async function loadScaleProfiles(accountIds) {
  const ids = [...new Set(accountIds.filter(Boolean))];
  const profiles = ids.length ? await hrPublic.listEmployeeProfilesByAccountIds(ids) : [];
  return new Map((profiles || [])
    .filter((profile) => profile?.accountId && (profile.employeeCode || profile.fullName))
    .map((profile) => [String(profile.accountId), {
      employeeCode: profile.employeeCode || null,
      name: profile.fullName || null,
    }]));
}

function withScaleWorkers(production, profileByAccountId) {
  const scaleWorkers = scaleWorkerAccountIds(production)
    .map((id) => profileByAccountId.get(id))
    .filter(Boolean);
  return scaleWorkers.length ? { ...production, scaleWorkers } : production;
}

async function enrichProjectionDetails(rows, stageDurations) {
  // Scale uploaders can be stored in packed file checks on older projections.
  const decodedRows = rows.map((row) => ({
    ...row,
    items: (row.items || []).map(unpackWorkbenchItem),
  }));
  const entries = decodedRows.flatMap((row) => row.items);
  const accountIds = entries.flatMap(({ production }) => [
    getProjectionScaleByAccountId(production),
    ...scaleWorkerAccountIds(production),
  ]);
  const legacyItemIds = [...new Set(entries
    .filter((entry) => entry.orderItemId && !Object.hasOwn(entry.item || {}, 'originalSku'))
    .map((entry) => String(entry.orderItemId)))];
  const [profileByAccountId, sourceItems] = await Promise.all([
    measureWorkbenchStage(stageDurations, 'scaleAssignees', () => loadScaleProfiles(accountIds)),
    legacyItemIds.length ? measureWorkbenchStage(stageDurations, 'originalSkus', () => (
      orderItemRepository.findByIds(legacyItemIds, {
        select: '_id externalData.originalSku externalData.skuNormalization.originalSku',
      })
    )) : [],
  ]);
  const originalSkuByItemId = new Map(sourceItems.map((item) => [String(item._id), toOriginalSku(item)]));
  if (!profileByAccountId.size && !originalSkuByItemId.size) return decodedRows;

  return decodedRows.map((row) => ({
    ...row,
    items: row.items.map((entry) => {
      const profile = profileByAccountId.get(getProjectionScaleByAccountId(entry.production));
      const originalSku = originalSkuByItemId.get(String(entry.orderItemId));
      const production = withScaleWorkers(entry.production, profileByAccountId);
      return {
        ...entry,
        production: profile ? { ...production, scaleBy: profile } : production,
        ...(originalSku ? { item: { ...entry.item, originalSku } } : {}),
      };
    }),
  }));
}

async function listOrderShops(orders = []) {
  const shopIds = [...new Set(orders.map((order) => order.shopId).filter(Boolean).map(String))];
  if (shopIds.length === 0) return new Map();
  const shops = await getShopPublic().findByIds(shopIds);
  return new Map(shops.map((shop) => [String(shop._id || shop.id), shop]));
}

async function getItemCustomization(orderItemId, authContext) {
  try {
    return await getCustomizationPublic().getOrderItemCustomizationView(orderItemId, internalReadContext(authContext));
  } catch (error) {
    if (error && (error.code === errorCodes.RESOURCE_NOT_FOUND || error.statusCode === httpStatus.NOT_FOUND)) {
      return null;
    }

    throw error;
  }
}

async function getItemListing(listingId) {
  if (!listingId) return null;
  try {
    return await getCatalogPublic().getListingById(listingId);
  } catch (error) {
    if (error && (error.code === errorCodes.RESOURCE_NOT_FOUND || error.statusCode === httpStatus.NOT_FOUND)) {
      return null;
    }

    throw error;
  }
}

async function getItemFulfillmentPlan(orderItemId) {
  try {
    return await getMappingPublic().getFulfillmentPlanForOrderItem(orderItemId, internalReadContext({}, 'ORDER_FULFILLMENT_PLAN_READ'));
  } catch (error) {
    if (error && (error.code === errorCodes.RESOURCE_NOT_FOUND || error.statusCode === httpStatus.NOT_FOUND)) {
      return null;
    }

    throw error;
  }
}

function toItemMap(items = []) {
  return new Map((items || [])
    .filter((item) => item && item.orderItemId)
    .map((item) => [String(item.orderItemId), item]));
}

async function listItemCustomizations(orderItemIds = [], authContext, options) {
  if (orderItemIds.length === 0) return new Map();
  const customizations = await getCustomizationPublic().listOrderItemCustomizationViews(
    orderItemIds,
    internalReadContext(authContext),
    options,
  );
  return toItemMap(customizations);
}

async function listItemFulfillmentPlans(orderItemIds = [], authContext) {
  if (orderItemIds.length === 0) return new Map();
  const plans = await getMappingPublic().listFulfillmentPlansByOrderItemIds(
    orderItemIds,
    internalReadContext(authContext, 'ORDER_FULFILLMENT_PLAN_READ'),
  );
  return toItemMap(plans);
}

async function listItemProductionSummaries(orderItemIds = [], authContext) {
  if (orderItemIds.length === 0) return new Map();
  const summaries = await getProductionPublic().listTaskSummariesByOrderItemIds(
    orderItemIds,
    internalReadContext(authContext, 'ORDER_PRODUCTION_SUMMARY_READ'),
  );
  return toItemMap(summaries);
}

async function listItemWorkbenchProductionSummaries(orderItemIds = [], authContext) {
  if (orderItemIds.length === 0) return new Map();
  const summaries = await getProductionPublic().listWorkbenchTaskSummariesByOrderItemIds(
    orderItemIds,
    internalReadContext(authContext, 'ORDER_WORKBENCH_PRODUCTION_SUMMARY_READ'),
  );
  return toItemMap(summaries);
}

async function listItemListings(items = [], plans = []) {
  const listingIds = [...new Set([
    ...items.map((item) => item.listingId),
    ...plans.map((plan) => plan?.listing?.id || plan?.listingId),
  ].filter(Boolean).map(String))];
  if (listingIds.length === 0) return new Map();
  const listings = await getCatalogPublic().getListingSummariesByIds(listingIds);
  return new Map((listings || []).map((listing) => [String(listing._id || listing.id), listing]));
}

async function mergePlanListings(listingById, plans = []) {
  const missingListingIds = [...new Set((plans || [])
    .map((plan) => plan?.listing?.id || plan?.listingId)
    .filter(Boolean)
    .map(String)
    .filter((listingId) => !listingById.has(listingId)))];
  if (missingListingIds.length === 0) return listingById;
  const listings = await getCatalogPublic().getListingSummariesByIds(missingListingIds);
  (listings || []).forEach((listing) => listingById.set(String(listing._id || listing.id), listing));
  return listingById;
}

async function listItemListingVariants(plans = []) {
  const variantIds = [...new Set(plans.map((plan) => plan?.listingVariantId).filter(Boolean).map(String))];
  if (variantIds.length === 0) return new Map();
  const variants = await getCatalogPublic().getListingVariantsByIds(variantIds);
  return new Map(variants.filter(Boolean).map((variant) => [String(variant.id || variant._id), variant]));
}

function warnIfExpandedOrderSlow(startedAt, { orderId, resultCount }) {
  const durationMs = Date.now() - startedAt;
  const thresholdMs = Number(process.env.ORDER_EXPANDED_SLOW_MS || 500);

  if (durationMs >= thresholdMs) {
    logger.warn('slow_order_expanded_request', {
      module: 'order',
      route: 'GET /api/orders/:orderId/expanded',
      durationMs,
      orderId,
      resultCount,
    });
  }
}

function warnIfSummarySlow(startedAt, { projectionRead }) {
  const durationMs = Date.now() - startedAt;
  const thresholdMs = Number(process.env.ORDER_SUMMARY_SLOW_MS || 1000);

  if (durationMs >= thresholdMs) {
    const log = (mongoConnection) => logger.warn('slow_order_summary_request', {
      module: 'order', route: 'GET /api/orders/summary', durationMs, projectionRead, mongoConnection,
    });
    getMongoConnectionTelemetry().then(log).catch(() => log({
      pingMs: null, driverRoundTripMs: null, errorCode: 'MONGO_TELEMETRY_FAILED',
    }));
  }
}

async function measureWorkbenchStage(stageDurations, stage, operation) {
  const startedAt = Date.now();
  try {
    return await operation();
  } finally {
    stageDurations[stage] = Date.now() - startedAt;
  }
}

async function runWithConcurrency(operations, concurrency) {
  const results = new Array(operations.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, operations.length) }, async () => {
    while (next < operations.length) {
      const current = next;
      next += 1;
      results[current] = await operations[current]();
    }
  }));
  return results;
}

function warnIfWorkbenchSlow(startedAt, {
  orderCount, itemCount, stageDurations, projectionRead = false, rid = null, authTimings = {},
}) {
  const durationMs = Date.now() - startedAt;
  const thresholdMs = Number(process.env.ORDER_WORKBENCH_SLOW_MS || 1000);

  if (durationMs >= thresholdMs) {
    const log = (mongoConnection) => logger.warn('slow_order_workbench_request', {
      module: 'order',
      route: 'GET /api/orders/workbench',
      durationMs,
      orderCount,
      itemCount,
      stageDurations,
      projectionRead,
      rid,
      authTimings,
      mongoConnection,
    });
    getMongoConnectionTelemetry().then(log).catch(() => log({
      pingMs: null, driverRoundTripMs: null, errorCode: 'MONGO_TELEMETRY_FAILED',
    }));
  }
}

async function listItemShipmentSummaries(orderItemIds = []) {
  if (orderItemIds.length === 0) return new Map();
  const summaries = await getShipmentPublic().listSummariesByOrderItemIds(orderItemIds);
  return new Map((summaries || []).map((summary) => [String(summary.orderItemId), summary]));
}

async function listLatestOpenCases(orderIds = []) {
  if (orderIds.length === 0) return new Map();
  const cases = await orderCaseRepository.listLatestOpenByOrderIds(orderIds);
  return new Map((cases || []).map((orderCase) => [String(orderCase.orderId), orderCase]));
}

async function enrichTimelineActors(result = {}) {
  const items = result.items || [];
  const actorIds = [...new Set(items.map((item) => item.actorId).filter(Boolean).map(String))];
  if (actorIds.length === 0) return result;

  const profiles = await hrPublic.listEmployeeProfilesByAccountIds(actorIds);
  const profileByAccountId = new Map((profiles || []).map((profile) => [String(profile.accountId), profile]));
  const missingActorIds = actorIds.filter((actorId) => !profileByAccountId.has(actorId));
  if (missingActorIds.length > 0 && typeof authPublic.getCurrentAccount === 'function') {
    const fallbackAuthModels = await Promise.all(missingActorIds.map(async (actorId) => {
      try {
        return await authPublic.getCurrentAccount(actorId);
      } catch {
        return null;
      }
    }));
    fallbackAuthModels.forEach((authModel, index) => {
      const profile = authModel?.profile;
      if (!profile) return;
      profileByAccountId.set(missingActorIds[index], {
        accountId: authModel.account?._id || profile.accountId || missingActorIds[index],
        fullName: profile.fullName || null,
        employeeCode: profile.employeeCode || null,
      });
    });
  }

  return {
    ...result,
    items: items.map((item) => {
      const profile = profileByAccountId.get(String(item.actorId));
      return {
        ...item,
        actor: profile ? {
          accountId: String(profile.accountId),
          fullName: profile.fullName || null,
          employeeCode: profile.employeeCode || null,
          displayName: profile.fullName || profile.employeeCode || null,
        } : null,
      };
    }),
  };
}

async function getExpandedOrder(orderId, authContext = {}) {
  const startedAt = Date.now();
  const order = await getOrder(orderId, authContext);
  const rawItems = await orderItemRepository.listAllByOrder(orderId);
  const sellerCode = await orderAccess.personalSellerCode(authContext);
  const orderItems = sellerCode !== undefined ? sellerItems(rawItems, sellerCode) : rawItems;
  const orderItemIds = (orderItems || []).map((item) => String(item._id || item.id));
  const [customizationByItemId, fulfillmentPlanByItemId, productionByItemId, listingById, shipmentByItemId] = await Promise.all([
    listItemCustomizations(orderItemIds, authContext),
    listItemFulfillmentPlans(orderItemIds, authContext),
    listItemProductionSummaries(orderItemIds, authContext),
    listItemListings(orderItems || []),
    listItemShipmentSummaries(orderItemIds),
  ]);
  await mergePlanListings(listingById, [...fulfillmentPlanByItemId.values()]);
  const items = (orderItems || []).map((item) => {
    const itemId = String(item._id || item.id);
    const fulfillmentPlan = fulfillmentPlanByItemId.get(itemId) || null;
    const listingId = item.listingId || fulfillmentPlan?.listing?.id || fulfillmentPlan?.listingId;
    return {
      item,
      listing: listingId ? listingById.get(String(listingId)) || null : null,
      customization: customizationByItemId.get(itemId) || null,
      fulfillmentPlan,
      production: productionByItemId.get(itemId) || null,
      tracking: shipmentByItemId.get(itemId) || null,
    };
  });

  warnIfExpandedOrderSlow(startedAt, { orderId, resultCount: items.length });
  return { order, items };
}

async function withWorkbenchActualCosts(rows, authContext) {
  const ids = rows.flatMap((row) => row.items.map(({ item }) => String(item._id || item.id)));
  if (!ids.length) return rows;
  const finance = require('../../finance/public');
  const costs = await finance.listActualFulfillmentTotals(ids, authContext);
  if (!costs.length) return rows;
  const byItemId = new Map(costs.map((cost) => [cost.orderItemId, cost]));
  return rows.map((row) => ({
    ...row,
    items: row.items.map((entry) => ({
      ...entry,
      actualFulfillmentCost: byItemId.get(String(entry.item._id || entry.item.id)),
    })),
  }));
}

async function listOrderWorkbench(query = {}, authContext = {}, { includeActualCosts = false, ...telemetry } = {}) {
  const startedAt = Date.now();
  query = await prepareOrderSearch(query, authContext);
  if (process.env.ORDER_WORKBENCH_PROJECTION_READ === 'true' && !telemetry.forceSourceRead) {
    const stageDurations = {};
    const projectionPage = await measureWorkbenchStage(stageDurations, 'projection', () => (
      listWorkbenchProjections(query, authContext)
    ));
    const projectionRows = query.view === 'table'
      ? projectionPage.items
      : await enrichProjectionDetails(projectionPage.items || [], stageDurations);
    const rows = projectionRows.map(toOrderWorkbenchRow);
    const items = includeActualCosts ? await measureWorkbenchStage(stageDurations, 'actualCosts', () => (
      withWorkbenchActualCosts(rows, authContext)
    )) : rows;
    warnIfWorkbenchSlow(startedAt, {
      orderCount: items.length,
      itemCount: items.reduce((total, row) => total + (row.items || []).length, 0),
      stageDurations,
      projectionRead: true,
      ...telemetry,
    });
    return {
      ...projectionPage,
      items,
    };
  }
  const resolved = await resolveSourceStage(query, authContext);
  return listSourceWorkbench(resolved, authContext, { includeActualCosts, ...telemetry }, startedAt);
}

// Source reads do not have a workflow projection. Enrich only scoped, active
// candidates in bounded batches, then apply the matched IDs to the real page.
async function resolveSourceStage(query, authContext) {
  if (!isDisplayStage(query.stage)) return query;
  const { stage, ...base } = query;
  const ids = [];
  const limit = 100;
  for (let page = 1; ; page += 1) {
    const candidates = await listSourceWorkbench({
      ...base, stageCandidates: true, view: 'table', sort: '-orderedAt', page, limit,
    }, authContext, { forceSourceRead: true });
    for (const { order, items } of candidates.items) {
      if (deriveWorkbenchDisplayStatus(order, items) === stage) ids.push(order._id || order.id);
    }
    if (!candidates.items.length || page * limit >= candidates.total) break;
  }
  return { ...base, stageMatch: { stage, ids } };
}

async function listSourceWorkbench(query, authContext, { includeActualCosts, ...telemetry }, startedAt = Date.now()) {
  const stageDurations = { enrichments: {}, postEnrichments: {} };
  const orderPage = await measureWorkbenchStage(stageDurations, 'orders', () => listWorkbenchOrders(query, authContext));
  const orders = orderPage.items || [];
  const allItems = orders.flatMap((order) => order.items || []);
  const itemsByOrderId = allItems.reduce((result, item) => {
    const orderId = String(item.orderId);
    if (!result.has(orderId)) result.set(orderId, []);
    result.get(orderId).push(item);
    return result;
  }, new Map());
  const orderIds = orders.map((order) => String(order._id || order.id));
  const orderItemIds = allItems.map((item) => String(item._id || item.id));
  const [
    sellerByEmployeeCode,
    productionByItemId,
    customizationByItemId,
    fulfillmentPlanByItemId,
    shipmentByItemId,
    caseByOrderId,
    shopById,
  ] = await runWithConcurrency([
    () => measureWorkbenchStage(stageDurations.enrichments, 'sellerProfiles', () => listSellerProfiles(allItems)),
    () => measureWorkbenchStage(stageDurations.enrichments, 'production', () => listItemWorkbenchProductionSummaries(orderItemIds, authContext)),
    () => measureWorkbenchStage(stageDurations.enrichments, 'customization', () => listItemCustomizations(orderItemIds, authContext, {
      includeSourceCustomizationUrl: (authContext.permissions || []).includes('ORDERS:WRITE'),
    })),
    () => measureWorkbenchStage(stageDurations.enrichments, 'fulfillmentPlans', () => listItemFulfillmentPlans(orderItemIds, authContext)),
    () => measureWorkbenchStage(stageDurations.enrichments, 'shipments', () => listItemShipmentSummaries(orderItemIds)),
    () => measureWorkbenchStage(stageDurations.enrichments, 'openCases', () => listLatestOpenCases(orderIds)),
    () => measureWorkbenchStage(stageDurations.enrichments, 'shops', () => listOrderShops(orders)),
  ], 3);
  const [listingById, listingVariantById, scaleProfiles] = await Promise.all([
    measureWorkbenchStage(stageDurations.enrichments, 'listings', () => listItemListings(allItems, [...fulfillmentPlanByItemId.values()])),
    measureWorkbenchStage(stageDurations.postEnrichments, 'listingVariants', () => listItemListingVariants([...fulfillmentPlanByItemId.values()])),
    query.view === 'table' || telemetry.forceSourceRead ? new Map() : measureWorkbenchStage(
      stageDurations.postEnrichments,
      'scaleWorkers',
      () => loadScaleProfiles([...productionByItemId.values()].flatMap(scaleWorkerAccountIds)),
    ),
  ]);
  const rows = orders.map((order) => ({
    order,
    shop: shopById.get(String(order.shopId)) || null,
    case: caseByOrderId.get(String(order._id || order.id)) || null,
    items: (itemsByOrderId.get(String(order._id || order.id)) || []).map((item) => {
      const orderItemId = item._id || item.id;
      const fulfillmentPlan = fulfillmentPlanByItemId.get(String(orderItemId)) || null;
      const listingId = item.listingId || fulfillmentPlan?.listing?.id || fulfillmentPlan?.listingId;
      return {
        item,
        seller: getItemSeller(item, sellerByEmployeeCode),
        listing: listingId ? listingById.get(String(listingId)) || null : null,
        customization: customizationByItemId.get(String(orderItemId)) || null,
        fulfillmentPlan,
        listingVariant: fulfillmentPlan?.listingVariantId
          ? listingVariantById.get(String(fulfillmentPlan.listingVariantId)) || null
          : null,
        production: withScaleWorkers(productionByItemId.get(String(orderItemId)) || null, scaleProfiles),
        tracking: shipmentByItemId.get(String(orderItemId)) || null,
      };
    }),
  }));

  const items = includeActualCosts ? await measureWorkbenchStage(stageDurations, 'actualCosts', () => (
    withWorkbenchActualCosts(rows, authContext)
  )) : rows;
  warnIfWorkbenchSlow(startedAt, {
    orderCount: orders.length,
    itemCount: allItems.length,
    stageDurations,
    ...telemetry,
  });

  return {
    items,
    ...(orderPage.batchMatched && { batchMatched: orderPage.batchMatched }),
    total: orderPage.total,
    totalItems: orderPage.totalItems ?? orderPage.total,
    page: orderPage.page,
    limit: orderPage.limit,
  };
}

async function listCustomerExceptionCandidates(query = {}, authContext = {}) {
  const orderPage = await listWorkbenchOrders(query, authContext);
  const orders = orderPage.items || [];
  const allItems = orders.flatMap((order) => order.items || []);
  const itemsByOrderId = allItems.reduce((result, item) => {
    const orderId = String(item.orderId);
    if (!result.has(orderId)) result.set(orderId, []);
    result.get(orderId).push(item);
    return result;
  }, new Map());
  const orderItemIds = allItems.map((item) => String(item._id || item.id));
  const [customizationByItemId, shipmentByItemId] = await Promise.all([
    listItemCustomizations(orderItemIds, authContext),
    listItemShipmentSummaries(orderItemIds),
  ]);

  return {
    items: orders.map((order) => ({
      order,
      items: (itemsByOrderId.get(String(order._id || order.id)) || []).map((item) => {
        const orderItemId = String(item._id || item.id);
        return {
          item,
          customization: customizationByItemId.get(orderItemId) || null,
          tracking: shipmentByItemId.get(orderItemId) || null,
        };
      }),
    })),
    total: orderPage.total,
    page: orderPage.page,
    limit: orderPage.limit,
  };
}

async function listOrderItems(orderId, query = {}, authContext = {}) {
  await getOrder(orderId, authContext);
  const sellerCode = await orderAccess.personalSellerCode(authContext);
  if (sellerCode) return orderItemRepository.listByOrder(orderId, { ...query, employeeCode: sellerCode });
  return orderItemRepository.listByOrder(orderId, query);
}

async function getOrderItem(orderItemId, authContext = {}) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderItemRepository.findById(orderItemId);

  if (!item) {
    throw notFound('Order item not found');
  }

  await getOrder(item.orderId, authContext);
  const sellerCode = await orderAccess.personalSellerCode(authContext);
  if (sellerCode !== undefined && parseEmployeeCodeFromSku(item.sku) !== sellerCode) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  return item;
}

async function listOrderTimeline(orderId, query = {}, authContext = {}) {
  await getOrder(orderId, authContext);
  return enrichTimelineActors(await orderTimelineService.listByOrder(orderId, query));
}

async function listOrderItemTimeline(orderItemId, query = {}, authContext = {}) {
  await getOrderItem(orderItemId, authContext);
  return enrichTimelineActors(await orderTimelineService.listByOrderItem(orderItemId, query));
}

module.exports = {
  listOrders,
  listCustomerExceptionCandidates,
  listOrderWorkbench,
  getOrderSummary,
  getOrder,
  getExpandedOrder,
  listOrderItems,
  getOrderItem,
  listOrderTimeline,
  listOrderItemTimeline,
};
