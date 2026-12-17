const mongoose = require('mongoose');
const config = require('../../../config');
const { withOrderOperation } = require('./orderOperationAudit.service');
const { isDuplicateKeyError } = require('../../../shared/utils/mongo');
const shopPublic = require('../../shop/public');
const hrPublic = require('../../hr/public');
const catalogPublic = require('../../catalog/public');
const logger = require('../../../shared/utils/logger');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const { externalOrderSources } = require('../constants/externalOrderSources');
const { orderStatuses } = require('../constants/orderStatuses');
const orderRepository = require('../repositories/order.repository');
const orderItemRepository = require('../repositories/orderItem.repository');
const { toOriginalSku } = require('../dtos/orderItem.dto');
const orderReadinessService = require('./orderCostCenterStatus.service');
const orderTimelineService = require('./orderTimeline.service');
const orderWorkbenchProjectionService = require('./orderWorkbenchProjection.service');
const orderItemStatusTransitionService = require('./orderItemStatusTransition.service');
const {
  buildExternalIdentity,
  compactObject,
  conflictError,
  getCustomizationResult,
  getEntityId,
  getImportSources,
  hasCustomization,
  normalizeAmazonAsin,
  normalizeTrimmed,
  listEmployeeCodesFromItems,
  parseEmployeeCodeFromSku,
  validateDto,
} = require('./orderImport.helpers');

async function resolveSkuAssignments(items) {
  const employeeCodes = listEmployeeCodesFromItems(items);
  const profiles = employeeCodes.length
    ? await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes)
    : [];
  const assignedStaffIds = [...new Set((profiles || []).map((profile) => profile.accountId).filter(Boolean).map(String))];
  return { profiles: profiles || [], assignedStaffIds };
}

async function syncWorkbenchSellers(orderId, items, profiles = [], patch = {}, options = { source: 'ORDER_IMPORT' }) {
  const profilesByCode = new Map((profiles || [])
    .filter((profile) => profile?.employeeCode)
    .map((profile) => [String(profile.employeeCode).toUpperCase(), profile]));

  await Promise.all((items || []).map((item) => {
    const employeeCode = parseEmployeeCodeFromSku(item.sku);
    if (!employeeCode) return null;
    const profile = profilesByCode.get(employeeCode);
    return orderWorkbenchProjectionService.updateOrderWorkbenchItem(
      orderId,
      getEntityId(item),
      { ...patch, seller: { employeeCode, name: profile?.fullName || null } },
      options,
    );
  }).filter(Boolean));
}
const {
  buildItemCreatePayload,
  buildItemUpdatePayload,
  buildOrderCreatePayload,
  buildOrderUpdatePayload,
  shippingAddressChanged,
} = require('./orderImport.payloads');

function getCustomerPublic() {
  return require('../../customer/public');
}

function buildCustomerSnapshot(dto, identity, order, itemResults) {
  return {
    orderId: getEntityId(order),
    externalOrderId: identity.externalOrderId,
    orderedAt: dto.orderedAt,
    salesChannelCode: identity.salesChannelCode,
    marketplaceCode: identity.marketplaceCode,
    shop: { id: dto.shopId, name: null },
    buyer: dto.buyer || {},
    shippingAddress: order.addressValidationStatus === 'OVERRIDDEN' ? order.shippingAddress : dto.shippingAddress || {},
    pricing: {
      customerPaidAmount: (dto.items || []).reduce((sum, item) => sum + Number(item.price?.amount || item.price || 0), 0),
      totalCostAmount: 0,
      currency: dto.currency || dto.items?.find((item) => item.price?.currency)?.price?.currency || 'USD',
    },
    itemCount: itemResults.length,
    quantity: (dto.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    caseStatus: order.caseStatus,
  };
}

async function projectCustomerSnapshot(dto, identity, order, itemResults) {
  if (mongoose.connection.readyState !== 1) return;
  try {
    await getCustomerPublic().upsertFromOrderSnapshot(buildCustomerSnapshot(dto, identity, order, itemResults));
  } catch (error) {
    logger.warn('customer projection failed after order import', {
      error,
      orderId: getEntityId(order),
      externalOrderId: identity.externalOrderId,
    });
  }
}

async function appendImportTimeline({ order, orderItem, shopId, identity, created, externalItemId, rawRecordId, message }) {
  const eventType = orderItem
    ? (created
      ? orderTimelineEventTypes.ORDER_ITEM_IMPORTED
      : orderTimelineEventTypes.ORDER_ITEM_REIMPORTED)
    : (created
      ? orderTimelineEventTypes.ORDER_IMPORTED
      : orderTimelineEventTypes.ORDER_REIMPORTED);

  await orderTimelineService.appendTimeline(compactObject({
    orderId: getEntityId(order),
    orderItemId: orderItem ? getEntityId(orderItem) : undefined,
    shopId,
    salesChannelCode: identity.salesChannelCode,
    marketplaceCode: identity.marketplaceCode,
    eventType,
    message,
    source: orderTimelineSources.IMPORT,
    metadata: orderItem
      ? { externalItemId, rawRecordId }
      : { externalOrderId: identity.externalOrderId },
  }));
}

function assertOrderOwnedByShop(order, requestedShopId, identity) {
  if (String(order.shopId) === String(requestedShopId)) return;

  throw conflictError('External order is already assigned to another shop', {
    requestedShopId: String(requestedShopId),
    identity,
  });
}

async function filterSkippableAmazonImports(candidates) {
  const skippable = candidates.filter(({ dto, order }) => {
    // A new line ID in a later report must not restart a locally cancelled order.
    if (order.status === orderStatuses.CANCELLED) {
      return (normalizeTrimmed(dto.source) || getImportSources(dto)[0]) === externalOrderSources.AMAZON_EXTENSION_REPORT;
    }
    return dto.source === externalOrderSources.AMAZON_EXTENSION_REPORT && !shippingAddressChanged(dto, order)
      && (!dto.externalStatus || order.externalStatus === dto.externalStatus);
  });
  const orderIdsWithAsins = skippable
    .filter(({ dto, order }) => order.status !== orderStatuses.CANCELLED
      && dto.items.some((item) => normalizeAmazonAsin(item.asin)))
    .map(({ order }) => getEntityId(order));
  if (!orderIdsWithAsins.length) return skippable;

  const items = await orderItemRepository.listImportAsinsByOrderIds([...new Set(orderIdsWithAsins)]);
  const savedItems = new Map(items.map((item) => [`${item.orderId}:${item.externalItemId}`, item]));
  const listingIds = [...new Set(items.filter((item) => item.listingId).map((item) => String(item.listingId)))];
  const listings = listingIds.length ? await catalogPublic.getListingSummariesByIds(listingIds) : [];
  const listingAsins = new Map(listings.map((listing) => [String(getEntityId(listing)), normalizeAmazonAsin(listing.asin)]));
  return skippable.filter(({ dto, order }) => order.status === orderStatuses.CANCELLED || dto.items.every((item) => {
    const asin = normalizeAmazonAsin(item.asin);
    if (!asin) return true;
    const saved = savedItems.get(`${getEntityId(order)}:${normalizeTrimmed(item.externalItemId)}`);
    if (normalizeAmazonAsin(saved?.asin) !== asin) return false;
    // Listing creation can fail after the item ASIN has been saved.
    const hasListingIdentity = normalizeTrimmed(item.title) && normalizeTrimmed(item.sku);
    return !hasListingIdentity || listingAsins.get(String(saved.listingId)) === asin;
  }));
}

async function listUnchangedAmazonImportOrders(dtos) {
  const [first] = dtos;
  if (!first || first.source !== externalOrderSources.AMAZON_EXTENSION_REPORT) return [];
  const { salesChannelCode, marketplaceCode } = buildExternalIdentity(first);
  const eligible = dtos.filter((dto) => {
    const identity = buildExternalIdentity(dto);
    if (dto.shopId !== first.shopId || identity.salesChannelCode !== salesChannelCode
      || identity.marketplaceCode !== marketplaceCode || dto.source !== first.source) return false;
    try {
      validateDto(dto);
      return true;
    } catch {
      return false;
    }
  });
  if (!eligible.length) return [];
  await shopPublic.assertShopIsActive(first.shopId);
  const existing = await orderRepository.listImportIdentities({
    salesChannelCode,
    marketplaceCode,
    externalOrderIds: eligible.map((dto) => buildExternalIdentity(dto).externalOrderId),
  });
  const byExternalId = new Map(existing.map((order) => [order.externalOrderId, order]));
  const candidates = eligible.flatMap((dto) => {
    const order = byExternalId.get(buildExternalIdentity(dto).externalOrderId);
    return order && String(order.shopId) === String(dto.shopId) ? [{ dto, order }] : [];
  });
  const skipped = await filterSkippableAmazonImports(candidates);
  return skipped.map(({ dto, order }) => ({ externalOrderId: dto.externalOrderId, orderId: getEntityId(order) }));
}

async function relinkImportedOrderFinance(orderId) {
  const order = await orderRepository.findById(orderId, { select: 'shopId salesChannelCode marketplaceCode externalOrderId' });
  if (!order) return;
  await relinkExistingOrderFinance({ orderId, dto: order, identity: order, requireSnapshotRequest: true });
}

async function relinkExistingOrderFinance({ orderId, dto, identity, requireSnapshotRequest = false }) {
  const items = await orderItemRepository.listAllByOrder(orderId, { select: 'externalItemId sku' });
  if (!items.length) return;

  const financePublic = require('../../finance/public');
  await Promise.all(items.map((item) => financePublic.reconcileSkippedOrderItemFinance({
    shopId: dto.shopId,
    salesChannelCode: identity.salesChannelCode,
    marketplaceCode: identity.marketplaceCode,
    externalOrderId: identity.externalOrderId,
    externalItemId: item.externalItemId,
    sku: item.sku,
    orderId,
    orderItemId: getEntityId(item),
  }, { requireSnapshotRequest })));
}

async function upsertOrder(dto, identity, now) {
  let existingOrder = await orderRepository.findByExternalIdentity(identity);

  if (!existingOrder) {
    try {
      const order = await orderRepository.create(buildOrderCreatePayload(dto, identity, now));
      return { order, created: true, updated: false };
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }

      existingOrder = await orderRepository.findByExternalIdentity(identity);

      if (!existingOrder) {
        throw conflictError('Duplicate order detected but existing order could not be loaded', {
          identity,
        });
      }
    }
  }

  // An operator may edit or override the address between the import read and write.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt) existingOrder = await orderRepository.findByExternalIdentity(identity);
    if (!existingOrder) break;
    assertOrderOwnedByShop(existingOrder, dto.shopId, identity);
    const skipped = await filterSkippableAmazonImports([{ dto, order: existingOrder }]);
    if (skipped.length) {
      return { order: existingOrder, created: false, updated: false, skipped: true };
    }
    const order = await orderRepository.updateFromExternalImport(
      getEntityId(existingOrder),
      buildOrderUpdatePayload(dto, now, existingOrder),
    );
    if (!order) continue;
    const addressWarning = existingOrder.addressValidationStatus === 'OVERRIDDEN' && shippingAddressChanged(dto, existingOrder)
      ? 'Please review the incoming shipping address. The manual override remains in effect.'
      : undefined;
    return { order, created: false, updated: true, addressWarning };
  }
  throw conflictError('Order changed during import. Retry the import.', { identity });
}

async function normalizeAsinSeller(item, order, asin) {
  if (item.salesChannelCode !== 'AMAZON' || !item.sku || !asin) return null;
  return require('../../mapping/public').normalizeSkuForContext(toOriginalSku(item) || item.sku, {
    shopId: item.shopId, salesChannelCode: item.salesChannelCode, marketplaceCode: item.marketplaceCode,
    orderedAt: order.orderedAt, asin, requireAsinSellerRule: true,
  });
}

async function applyAsinSeller(item, asin, normalization) {
  const finance = require('../../finance/public');
  const orderItemId = String(getEntityId(item));
  const durable = config.finance?.durableRecalculationEnabled && config.redis.enabled;
  const auth = { system: true, source: 'MAPPING' };
  if (item.asin === asin && item.sku === normalization.canonicalSku) {
    // A synchronous Finance write can fail after the order transaction commits.
    if (!durable) {
      const [snapshot] = await finance.listSnapshotsByOrderItemIds([orderItemId]);
      if (snapshot?.seller?.employeeCode !== parseEmployeeCodeFromSku(item.sku)) {
        await finance.recalculateOrderItem(orderItemId, auth);
      }
    }
    return item;
  }
  const updated = await withOrderOperation(async (session) => {
    const saved = await orderItemRepository.updateAsin(orderItemId, asin, {
      expectedSku: item.sku, expectedAsin: item.asin, normalization, session,
    });
    if (!saved) throw conflictError('Order item changed during ASIN mapping', { orderItemId });
    const items = await orderItemRepository.listAllByOrder(item.orderId, { select: 'sku', session });
    const { profiles, assignedStaffIds } = await resolveSkuAssignments(items);
    await orderRepository.updateAssignedStaffIds(item.orderId, assignedStaffIds, { session });
    const options = { source: 'ORDER_ITEM_ASIN', session };
    await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(
      item.orderId, { assignedStaffIds, 'order.assignedStaffIds': assignedStaffIds }, options,
    );
    await syncWorkbenchSellers(item.orderId, [saved], profiles, {
      'item.asin': asin, 'item.sku': saved.sku, 'item.originalSku': normalization.originalSku,
    }, options);
    if (durable) {
      await finance.requestSnapshotRecalculation({ orderItemId, reason: 'ASIN_SELLER_UPDATED' }, { session });
    }
    return saved;
  });
  if (!durable) await finance.recalculateOrderItem(orderItemId, auth);
  return updated;
}

async function updateItemAsin(orderItemId, asin) {
  const row = await orderItemRepository.findByIdWithOrder(orderItemId);
  if (!row) return null;
  const { item, order } = row;
  const normalizedAsin = normalizeAmazonAsin(asin);
  const normalization = await normalizeAsinSeller(item, order, normalizedAsin);
  if (normalization) return applyAsinSeller(item, normalizedAsin, normalization);
  const updated = await orderItemRepository.updateAsin(orderItemId, normalizedAsin || asin);
  if (updated) {
    await orderWorkbenchProjectionService.updateOrderWorkbenchItem(
      updated.orderId, orderItemId, { 'item.asin': updated.asin }, { source: 'ORDER_ITEM_ASIN' },
    );
  }
  return updated;
}

async function upsertItem({ item, dto, identity, order, orderId, importSources, now }) {
  const externalItemId = normalizeTrimmed(item.externalItemId);
  let existingItem = await orderItemRepository.findByExternalIdentity({ orderId, externalItemId });

  if (!existingItem) {
    try {
      const orderItem = await orderItemRepository.create(
        buildItemCreatePayload(item, dto, identity, orderId, importSources, now),
      );

      return { orderItem, created: true, updated: false };
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }

      existingItem = await orderItemRepository.findByExternalIdentity({ orderId, externalItemId });

      if (!existingItem) {
        throw conflictError('Duplicate order item detected but existing item could not be loaded', {
          orderId,
          externalItemId,
        });
      }
    }
  }

  const payload = buildItemUpdatePayload(item, dto, now, importSources);
  if (identity.salesChannelCode === 'AMAZON' && !normalizeAmazonAsin(item.asin) && existingItem.asin) {
    const normalization = await normalizeAsinSeller({ ...item, ...identity, shopId: dto.shopId }, order, existingItem.asin);
    if (normalization) {
      payload.set.sku = normalization.canonicalSku;
      payload.set.externalData = {
        ...item.externalData, originalSku: normalization.originalSku, skuNormalization: normalization,
      };
      delete payload.set.asin;
    }
  }
  const orderItem = await orderItemRepository.updateFromExternalImport(
    getEntityId(existingItem),
    payload,
  );

  return { orderItem, created: false, updated: true };
}

const CANCELLED_IMPORT_EXTERNAL_STATUSES = new Set(['CANCELLED', 'CANCELED', 'REFUNDED']);

function isCancelledImportStatus(dto, item, orderItem) {
  const itemStatus = String(orderItem?.status || item?.status || '').trim().toUpperCase();
  if (itemStatus === 'CANCELLED' || itemStatus === 'REFUNDED') return true;
  const orderExt = String(dto?.externalStatus || '').trim().toUpperCase();
  const itemExt = String(item?.externalStatus || '').trim().toUpperCase();
  return CANCELLED_IMPORT_EXTERNAL_STATUSES.has(orderExt)
    || CANCELLED_IMPORT_EXTERNAL_STATUSES.has(itemExt);
}

async function autoRequestPsdForImportedListing({ listing, orderId, orderItemId, salesChannelCode, listingReference }) {
  const listingId = getEntityId(listing);
  if (!listingId || listing?.defaultPsdTemplateAssetId) return;

  try {
    const designPublic = require('../../design/public');
    if (typeof designPublic.createPsdTemplateTask === 'function') {
      await designPublic.createPsdTemplateTask({
        listingId,
        orderId: orderId ? String(orderId) : null,
        orderItemId: orderItemId ? String(orderItemId) : null,
        note: `Auto-requested from ${salesChannelCode === 'AMAZON' ? 'Amazon' : 'Etsy'} order import (${listingReference})`,
        priority: 'NORMAL',
      }, { system: true, source: `${salesChannelCode}_ORDER_IMPORT` });
    }
  } catch (error) {
    logger.info('Auto PSD request skipped or already exists for imported listing', {
      salesChannelCode,
      listingId,
      orderItemId,
      error: error.message,
    });
  }
}

async function ensureImportedListing({ item, orderItem, dto, identity, orderId }) {
  const { salesChannelCode } = identity;
  if (!['AMAZON', 'ETSY'].includes(salesChannelCode)) return orderItem;
  const etsyListingId = salesChannelCode === 'ETSY'
    ? normalizeTrimmed(item.externalListingId || orderItem.externalListingId) : null;
  const asin = salesChannelCode === 'AMAZON'
    ? normalizeAmazonAsin(item.asin)
    : (normalizeTrimmed(item.asin) || '').toUpperCase();
  const sku = (normalizeTrimmed(item.externalData?.originalSku || item.externalData?.skuNormalization?.originalSku
    || orderItem.externalData?.originalSku || item.sku || orderItem.sku) || '').toUpperCase();
  const title = normalizeTrimmed(item.title || orderItem.title) || '';
  if (!title) return orderItem;
  if (salesChannelCode === 'AMAZON' && (!asin || !sku)) return orderItem;
  if (salesChannelCode === 'ETSY' && !etsyListingId && !sku) return orderItem;

  const listing = await catalogPublic.findOrCreateDraftListingForOrderItem({
    shopId: dto.shopId,
    salesChannelCode: identity.salesChannelCode,
    marketplaceCode: identity.marketplaceCode,
    asin,
    sku,
    ...(salesChannelCode === 'ETSY' ? { etsyListingId } : {}),
    title,
    currency: item.price?.currency || dto.currency || null,
  }, { system: true, source: 'ORDER_IMPORT' });
  const listingId = getEntityId(listing);

  if (listingId && !listing?.defaultPsdTemplateAssetId && !isCancelledImportStatus(dto, item, orderItem)) {
    await autoRequestPsdForImportedListing({
      listing,
      orderId,
      orderItemId: getEntityId(orderItem),
      salesChannelCode,
      listingReference: etsyListingId || asin || sku,
    });
  }

  if (!listingId || String(orderItem.listingId || '') === String(listingId)) return orderItem;
  return orderItemRepository.updateListingId(getEntityId(orderItem), listingId);
}

async function importExternalOrder(externalOrderDto = {}) {
  validateDto(externalOrderDto);
  const importSources = getImportSources(externalOrderDto);
  await shopPublic.assertShopIsActive(externalOrderDto.shopId);

  const now = new Date();
  const identity = buildExternalIdentity(externalOrderDto);
  const { order, created, updated, skipped, addressWarning } = await upsertOrder(externalOrderDto, identity, now);
  const orderId = getEntityId(order);

  if (skipped) {
    await relinkExistingOrderFinance({ orderId, dto: externalOrderDto, identity });
    return {
      orderId,
      externalOrderId: identity.externalOrderId,
      created: false,
      updated: false,
      skipped: true,
      itemResults: [],
      warnings: [],
    };
  }

  await appendImportTimeline({
    order,
    shopId: externalOrderDto.shopId,
    identity,
    created,
    message: addressWarning,
  });

  const itemResults = [];
  const persistedItems = [];

  for (const item of externalOrderDto.items) {
    const result = await upsertItem({
      item,
      dto: externalOrderDto,
      identity,
      order,
      orderId,
      importSources,
      now,
    });
    result.orderItem = await ensureImportedListing({
      item,
      orderItem: result.orderItem,
      dto: externalOrderDto,
      identity,
      orderId,
    });

    await appendImportTimeline({
      order,
      orderItem: result.orderItem,
      shopId: externalOrderDto.shopId,
      identity,
      created: result.created,
      externalItemId: normalizeTrimmed(item.externalItemId),
      rawRecordId: item.rawRecordId,
    });

    itemResults.push({
      orderItemId: getEntityId(result.orderItem),
      externalItemId: normalizeTrimmed(item.externalItemId),
      sku: normalizeTrimmed(result.orderItem.sku || item.sku),
      rawRecordId: item.rawRecordId,
      created: result.created,
      updated: result.updated,
      hasCustomization: hasCustomization(item),
      customization: getCustomizationResult(item),
    });
    persistedItems.push(result.orderItem);
  }

  const { profiles: sellerProfiles, assignedStaffIds } = await resolveSkuAssignments(itemResults);
  await orderRepository.updateAssignedStaffIds(orderId, assignedStaffIds);

  await orderReadinessService.updateCostCenterStatusForOrder(orderId);
  await orderReadinessService.updatePsdStatusForOrder(orderId);
  await orderItemStatusTransitionService.syncParentOrderStatus(orderId, { source: orderTimelineSources.IMPORT });
  await orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection(orderId, {
    system: true,
    permissions: ['ORDERS:READ'],
  }, { source: 'ORDER_IMPORT' });
  await syncWorkbenchSellers(orderId, persistedItems, sellerProfiles);
  await projectCustomerSnapshot(externalOrderDto, identity, order, itemResults);
  let terminal = false;
  if (order.salesChannelCode === 'ETSY') {
    terminal = await require('./etsyOrderStatus.service').reconcile(order);
  } else if (order.salesChannelCode === 'AMAZON') {
    terminal = await require('./amazonOrderStatus.service').reconcile(order);
  }
  const financePublic = require('../../finance/public');
  await Promise.all(itemResults.map((itemResult) => financePublic.relinkFinanceRowsForOrderItem({
    shopId: externalOrderDto.shopId,
    salesChannelCode: identity.salesChannelCode,
    marketplaceCode: identity.marketplaceCode,
    externalOrderId: identity.externalOrderId,
    externalItemId: itemResult.externalItemId,
    sku: itemResult.sku,
    orderId,
    orderItemId: itemResult.orderItemId,
  })));
  await Promise.all(itemResults.map(({ orderItemId }) => financePublic.requestSnapshotRecalculation({
    orderItemId,
    reason: 'ORDER_IMPORTED',
  })));

  return {
    orderId,
    externalOrderId: identity.externalOrderId,
    created,
    updated,
    itemResults,
    terminal,
    warnings: addressWarning ? [addressWarning] : [],
  };
}

module.exports = {
  importExternalOrder,
  updateItemAsin,
  listUnchangedAmazonImportOrders,
  relinkImportedOrderFinance,
};
