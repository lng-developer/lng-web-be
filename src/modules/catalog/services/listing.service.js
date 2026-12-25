const path = require('path');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const mediaPublic = require('../../media/public');
const shopPublic = require('../../shop/public');
const hrPublic = require('../../hr/public');
const authPublic = require('../../auth/public');
const listingRepository = require('../repositories/listing.repository');
const listingVariantRepository = require('../repositories/listingVariant.repository');
const productTypeGroupRepository = require('../repositories/productTypeGroup.repository');
const internalTemplateRepository = require('../repositories/internalTemplate.repository');
const { catalog } = require('./catalogCache');
const {
  listingQcStatuses,
  psdTemplateUpload,
  recordStatuses,
  salesChannelCodes,
  setupStatuses,
} = require('../constants/catalog.constants');
const {
  toInternalTemplateDto,
  toInternalTemplateOptionDto,
  toListingDto,
  toPaginatedResponse,
  toProductTypeGroupDto,
} = require('../dtos/catalog.dto');
const {
  CATALOG_READ,
  CATALOG_WRITE,
  assertCanAccessShop,
  emptyPaginatedResult,
  getScopedShopIds,
  hasGlobalPermission,
} = require('./catalogAccess.helpers');
const {
  toPlainId,
} = require('./internalTemplate.service');
const {
  conflict,
  forbidden,
  mapDuplicate,
  notFound,
  validationError,
} = require('./catalogError.helpers');

function getOrderPublic() {
  return require('../../order/public');
}

function getDesignPublic() {
  return require('../../design/public');
}

function emptySalesStats() {
  return {
    orderCount: 0,
    orderItemCount: 0,
    quantitySold: 0,
    lastSoldAt: null,
  };
}

async function salesStatsByListingId(listings = []) {
  const ids = [...new Set((listings || [])
    .map((listing) => toPlainId(listing && (listing._id || listing.id)))
    .filter(Boolean))];
  if (!ids.length || typeof getOrderPublic().summarizeSalesByListingIds !== 'function') return new Map();

  let rows = [];
  try {
    rows = await getOrderPublic().summarizeSalesByListingIds(ids);
  } catch (error) {
    logger.warn('Listing sales stats aggregation skipped', { error });
    return new Map();
  }
  return new Map((rows || []).map((row) => [toPlainId(row.listingId), {
    orderCount: row.orderCount || 0,
    orderItemCount: row.orderItemCount || 0,
    quantitySold: row.quantitySold || 0,
    lastSoldAt: row.lastSoldAt || null,
  }]));
}

async function salesStatsByAsin(listings = []) {
  const asins = [...new Set((listings || [])
    .map((listing) => listing && listing.asin)
    .filter(Boolean))];
  if (!asins.length || typeof getOrderPublic().summarizeSalesByAsins !== 'function') return new Map();

  let rows = [];
  try {
    rows = await getOrderPublic().summarizeSalesByAsins(asins);
  } catch (error) {
    logger.warn('Listing ASIN sales stats aggregation skipped', { error });
    return new Map();
  }
  return new Map((rows || []).map((row) => [String(row.asin || '').toUpperCase(), {
    orderCount: row.orderCount || 0,
    orderItemCount: row.orderItemCount || 0,
    quantitySold: row.quantitySold || 0,
    lastSoldAt: row.lastSoldAt || null,
  }]));
}

async function activePsdListingIds(listings = []) {
  const ids = [...new Set((listings || [])
    .map((listing) => toPlainId(listing && (listing._id || listing.id)))
    .filter(Boolean))];
  if (!ids.length) return new Set();
  return new Set(await getDesignPublic().findActivePsdListingIds(ids));
}

function measureTiming(timing, name, operation) {
  if (!timing) return operation();

  const startedAt = performance.now();
  return Promise.resolve(operation()).finally(() => {
    timing[name] = Math.round((performance.now() - startedAt) * 10) / 10;
  });
}

function salesStatsByAsinFromListingStats(listings = [], statsById = new Map()) {
  return (listings || []).reduce((statsByAsin, listing) => {
    const asin = String(listing?.asin || '').trim().toUpperCase();
    if (!asin) return statsByAsin;

    const listingStats = statsById.get(toPlainId(listing._id || listing.id)) || emptySalesStats();
    const current = statsByAsin.get(asin) || emptySalesStats();
    const lastSoldAt = !current.lastSoldAt
      || (listingStats.lastSoldAt && new Date(listingStats.lastSoldAt) > new Date(current.lastSoldAt))
      ? listingStats.lastSoldAt || current.lastSoldAt
      : current.lastSoldAt;
    statsByAsin.set(asin, {
      orderCount: current.orderCount + listingStats.orderCount,
      orderItemCount: current.orderItemCount + listingStats.orderItemCount,
      quantitySold: current.quantitySold + listingStats.quantitySold,
      lastSoldAt,
    });
    return statsByAsin;
  }, new Map());
}

function activeTemplatePsdAssetId(template = {}) {
  const asset = (template.designAssets || []).find((item) => (
    item
    && item.type === 'PSD_TEMPLATE'
    && item.status !== recordStatuses.INACTIVE
    && item.mediaAssetId
  ));
  return toPlainId(asset?.mediaAssetId);
}

function resolvePsdReadiness(owner = {}, template = null, directSource = 'LISTING_VARIANT', fallbackOwner = null) {
  const activeTemplate = template?.status === recordStatuses.ACTIVE ? template : null;
  const required = activeTemplate?.requiresPsd !== false;
  if (!required) {
    return {
      required: false,
      status: 'NOT_REQUIRED',
      effectivePsdAssetId: null,
      source: null,
    };
  }

  const directAssetId = toPlainId(owner.psdTemplateAssetId);
  if (directAssetId) {
    return {
      required: true,
      status: setupStatuses.PRESENT,
      effectivePsdAssetId: directAssetId,
      source: directSource,
    };
  }

  const fallbackAssetId = toPlainId(fallbackOwner?.defaultPsdTemplateAssetId);
  if (fallbackAssetId) {
    return {
      required: true,
      status: setupStatuses.PRESENT,
      effectivePsdAssetId: fallbackAssetId,
      source: 'LISTING_DEFAULT',
    };
  }

  const templateAssetId = activeTemplatePsdAssetId(activeTemplate || {});
  if (templateAssetId) {
    return {
      required: true,
      status: setupStatuses.PRESENT,
      effectivePsdAssetId: templateAssetId,
      source: 'TEMPLATE',
    };
  }

  return {
    required: true,
    status: setupStatuses.MISSING,
    effectivePsdAssetId: null,
    source: null,
  };
}

async function attachShopRefs(listings = []) {
  const shopIds = [...new Set((listings || []).map((listing) => toPlainId(listing?.shopId)).filter(Boolean))];
  if (!shopIds.length || typeof shopPublic.findByIds !== 'function') return listings;

  let shops = [];
  try {
    shops = await shopPublic.findByIds(shopIds);
  } catch (error) {
    logger.warn('Listing shop enrichment skipped', { error });
  }
  const shopById = new Map(shops.filter(Boolean).map((shop) => [toPlainId(shop._id || shop.id), shop]));

  return listings.map((listing) => ({
    ...listing,
    shop: shopById.get(toPlainId(listing.shopId)) || null,
  }));
}

function parseEmployeeCodeFromSku(sku) {
  const match = String(sku || '').trim().match(/^(J\d{3,})(?:-|$)/i);
  return match ? match[1].toUpperCase() : null;
}

async function attachSellerRefs(listings = []) {
  const employeeCodes = [...new Set((listings || [])
    .map((listing) => parseEmployeeCodeFromSku(listing?.sku))
    .filter(Boolean)
    .map((employeeCode) => String(employeeCode).toUpperCase()))];

  if (!employeeCodes.length) {
    return listings;
  }

  const profiles = await hrPublic.listEmployeeProfilesByEmployeeCodes(employeeCodes);
  const profileByEmployeeCode = new Map((profiles || [])
    .filter((profile) => profile?.employeeCode)
    .map((profile) => [String(profile.employeeCode).toUpperCase(), profile]));

  return listings.map((listing) => {
    const employeeCode = parseEmployeeCodeFromSku(listing?.sku);
    if (!employeeCode) return listing;

    const profile = profileByEmployeeCode.get(String(employeeCode).toUpperCase());
    return {
      ...listing,
      seller: {
        employeeCode,
        name: profile?.fullName || null,
      },
    };
  });
}

async function listingResponse(result, timing, view) {
  const listings = result.items || [];
  const listingIds = listings.map((item) => item._id || item.id).filter(Boolean);
  const [items, statsById, variantStatsById, psdRequestedListingIds] = await Promise.all([
    measureTiming(timing, 'shops', () => attachShopRefs(listings)),
    measureTiming(timing, 'sales', () => salesStatsByListingId(listings)),
    measureTiming(timing, 'variants', () => listingVariantRepository.summarizeByListings(listingIds)),
    measureTiming(timing, 'psdRequests', () => activePsdListingIds(listings)),
  ]);
  return toPaginatedResponse({ ...result, items }, (item) => toListingDto(item, {
    view,
    psdReadyCount: variantStatsById.get(toPlainId(item._id || item.id))?.ready || 0,
    psdRequested: psdRequestedListingIds.has(toPlainId(item._id || item.id)),
    psdVariantCount: variantStatsById.get(toPlainId(item._id || item.id))?.count || 0,
    salesStats: statsById.get(toPlainId(item._id || item.id)) || emptySalesStats(),
    variantCount: variantStatsById.get(toPlainId(item._id || item.id))?.count || 0,
  }));
}

async function listingDetailResponse(listing) {
  const [enriched] = await attachSellerRefs(await attachShopRefs([listing]));
  const listingId = enriched._id || enriched.id;
  const [statsById, statsByAsin, variantStatsById] = await Promise.all([
    salesStatsByListingId([enriched]),
    salesStatsByAsin([enriched]),
    listingVariantRepository.summarizeByListings([listingId].filter(Boolean)),
  ]);
  return toListingDto(enriched, {
    asinSalesStats: statsByAsin.get(String(enriched.asin || '').toUpperCase()) || emptySalesStats(),
    detail: true,
    psdReadyCount: variantStatsById.get(toPlainId(enriched._id || enriched.id))?.ready || 0,
    psdVariantCount: variantStatsById.get(toPlainId(enriched._id || enriched.id))?.count || 0,
    salesStats: statsById.get(toPlainId(enriched._id || enriched.id)) || emptySalesStats(),
    variantCount: variantStatsById.get(toPlainId(enriched._id || enriched.id))?.count || 0,
  });
}

async function listingDetailResponseWithoutSales(listing) {
  return toListingDto(listing, { detail: true });
}

function sortListingsBySales(items = [], statsById = new Map(), sort = '') {
  const fieldBySort = {
    orderCountDesc: 'orderCount',
    quantitySoldDesc: 'quantitySold',
    lastSoldAtDesc: 'lastSoldAt',
  };
  const field = fieldBySort[sort];
  if (!field) return items;

  return [...items].sort((left, right) => {
    const leftStats = statsById.get(toPlainId(left._id || left.id)) || emptySalesStats();
    const rightStats = statsById.get(toPlainId(right._id || right.id)) || emptySalesStats();
    const leftValue = field === 'lastSoldAt' ? new Date(leftStats[field] || 0).getTime() : Number(leftStats[field]) || 0;
    const rightValue = field === 'lastSoldAt' ? new Date(rightStats[field] || 0).getTime() : Number(rightStats[field]) || 0;
    return rightValue - leftValue;
  });
}

async function listingSalesSortedResponse({ view, ...query } = {}) {
  const orderPublic = getOrderPublic();
  const salesResult = await orderPublic.listTopSalesByListing(query);
  const rows = Array.isArray(salesResult) ? salesResult : salesResult.items || [];
  const selectedIds = rows.map((row) => toPlainId(row.listingId)).filter(Boolean);
  const asins = rows.map((row) => row.asin).filter(Boolean);
  const [byIdListings, byAsinListings] = await Promise.all([
    selectedIds.length ? listingRepository.findByIds(selectedIds, view) : [],
    asins.length ? listingRepository.findByAsins(asins, view) : [],
  ]);
  const allListings = [...byIdListings, ...byAsinListings];
  const listingById = new Map(allListings.map((item) => [toPlainId(item._id || item.id), item]));
  const listingByAsin = new Map(allListings.map((item) => [String(item.asin || '').toUpperCase(), item]));

  const statsById = new Map();
  rows.forEach((row) => {
    const stats = {
      orderCount: row.orderCount || 0,
      orderItemCount: row.orderItemCount || 0,
      quantitySold: row.quantitySold || 0,
      lastSoldAt: row.lastSoldAt || null,
    };
    if (row.listingId) statsById.set(toPlainId(row.listingId), stats);
    if (row.asin) statsById.set(String(row.asin).toUpperCase(), stats);
  });

  const selectedItems = rows.map((row) => {
    const item = (row.listingId && listingById.get(toPlainId(row.listingId))) || (row.asin && listingByAsin.get(String(row.asin).toUpperCase()));
    if (!item) return null;
    return {
      ...item,
      title: item.title === 'Design' && row.title ? row.title : item.title,
    };
  }).filter(Boolean);

  const orderedItems = sortListingsBySales(selectedItems, statsById, query.sort);
  const [itemsWithShops, itemsWithSellers] = await Promise.all([
    attachShopRefs(orderedItems),
    view === 'table' ? [] : attachSellerRefs(orderedItems),
  ]);
  const sellerByListingId = new Map(itemsWithSellers.map((item) => [toPlainId(item._id || item.id), item.seller]));
  const items = itemsWithShops.map((item) => ({
    ...item,
    seller: sellerByListingId.get(toPlainId(item._id || item.id)) || null,
  }));
  const statsByAsin = view === 'table' ? null : salesStatsByAsinFromListingStats(items, statsById);
  const listingIds = items.map((item) => item._id || item.id).filter(Boolean);
  const [variantStatsById, psdRequestedListingIds] = await Promise.all([
    listingVariantRepository.summarizeByListings(listingIds),
    activePsdListingIds(items),
  ]);

  return toPaginatedResponse({
    total: Array.isArray(salesResult) ? items.length : salesResult.total,
    page: Array.isArray(salesResult) ? 1 : salesResult.page,
    limit: Array.isArray(salesResult) ? rows.length : salesResult.limit,
    items,
  }, (item) => toListingDto(item, {
    view,
    asinSalesStats: statsByAsin?.get(String(item.asin || '').toUpperCase()) || emptySalesStats(),
    psdReadyCount: variantStatsById.get(toPlainId(item._id || item.id))?.ready || 0,
    psdRequested: psdRequestedListingIds.has(toPlainId(item._id || item.id)),
    psdVariantCount: variantStatsById.get(toPlainId(item._id || item.id))?.count || 0,
    salesStats: statsById.get(toPlainId(item._id || item.id)) || statsById.get(String(item.asin || '').toUpperCase()) || emptySalesStats(),
    variantCount: variantStatsById.get(toPlainId(item._id || item.id))?.count || 0,
  }));
}

function mutableListingPatch(patch = {}) {
  const allowedFields = [
    'title',
    'asin',
    'etsyListingId',
    'productImageUrl',
    'previewImageUrl',
    'defaultPsdTemplateAssetId',
    'designType',
    'baseCostAmount',
    'currency',
    'status',
  ];

  return allowedFields.reduce((result, field) => {
    if (Object.prototype.hasOwnProperty.call(patch, field)) {
      result[field] = patch[field];
    }
    return result;
  }, {});
}

function normalizeUpper(value) {
  const text = String(value || '').trim().toUpperCase();
  return text || null;
}

function normalizeText(value) {
  const text = String(value || '').trim();
  return text || null;
}

function normalizeUrl(value) {
  const text = normalizeText(value);
  if (!text) return null;
  try {
    const url = new URL(text);
    return ['http:', 'https:'].includes(url.protocol) ? text : null;
  } catch (error) {
    return null;
  }
}

async function enrichExistingListing(existing, { asin, sku, productImageUrl }) {
  const patch = {
    ...(asin && !existing.asin ? { asin } : {}),
    ...(asin && sku && existing.asin === asin && existing.sku === asin && sku !== asin ? { sku } : {}),
  };
  let listing = existing;
  if (Object.keys(patch).length) {
    try {
      listing = await listingRepository.update(existing._id || existing.id, patch);
    } catch (error) {
      await mapDuplicate(error, 'Listing ASIN already exists for this marketplace');
    }
  }
  if (!listing || !productImageUrl || listing.previewImageUrl || listing.productImageUrl || listing.imageSync?.source === 'MANUAL') return listing;
  try {
    const updated = await listingRepository.compareAndSetImage(listing, { productImageUrl, 'imageSync.source': 'IMPORTED' });
    // A manual upload may have won the race. Project its current image.
    return updated || await listingRepository.findById(listing._id || listing.id);
  } catch (error) {
    logger.warn('Listing import image update failed', { listingId: listing._id || listing.id, code: error.code });
    return listing;
  }
}

function isActiveApprovedListing(listing) {
  return listing
    && listing.status === recordStatuses.ACTIVE
    && listing.qcStatus === listingQcStatuses.APPROVED;
}

async function getListingOptions(authContext = {}) {
  const shopIds = canReadCatalogOverview(authContext)
    ? undefined
    : getScopedShopIds(authContext, CATALOG_READ);
  const [shops, options] = await Promise.all([
    shopPublic.listActiveShopOptions({ shopIds }),
    catalog.read('options', async () => {
      const [groups, templates] = await Promise.all([
        productTypeGroupRepository.listActiveForOptions(),
        internalTemplateRepository.listActiveForOptions(),
      ]);
      return {
        productTypeGroups: groups.map(toProductTypeGroupDto),
        internalTemplates: templates.map(toInternalTemplateOptionDto),
      };
    }),
  ]);

  return {
    salesChannels: Object.values(salesChannelCodes).map((code) => ({ code, name: code })),
    shops: shops.map((shop) => ({
      id: toPlainId(shop._id || shop.id),
      name: shop.name,
      currency: shop.currency,
      status: shop.status,
    })),
    ...options,
  };
}

async function listListings(query = {}, authContext = {}, timing = null) {
  const useSalesSort = ['orderCountDesc', 'quantitySoldDesc', 'lastSoldAtDesc'].includes(query.sort);

  if (canReadCatalogOverview(authContext)) {
    if (useSalesSort) return listingSalesSortedResponse(query);
    const result = await measureTiming(timing, 'listing', () => listingRepository.list(query));
    return listingResponse(result, timing, query.view);
  }

  const scopedShopIds = getScopedShopIds(authContext, CATALOG_READ);
  if (scopedShopIds.length === 0) {
    const listingIds = await getAssignedListingIds(authContext);
    if (!listingIds.length) return emptyPaginatedResult(query);
    const result = await measureTiming(timing, 'listing', () => listingRepository.list({ ...query, listingIds }));
    return listingResponse(result, timing, query.view);
  }
  if (query.shopId && !scopedShopIds.includes(String(query.shopId))) return emptyPaginatedResult(query);

  const scopedQuery = {
    ...query,
    shopIds: query.shopId ? [query.shopId] : scopedShopIds,
  };
  if (useSalesSort) return listingSalesSortedResponse(scopedQuery);

  const result = await measureTiming(timing, 'listing', () => listingRepository.list(scopedQuery));
  return listingResponse(result, timing, query.view);
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(headers = [], rows = []) {
  return [
    headers.map(csvCell).join(','),
    ...rows.map((row) => row.map(csvCell).join(',')),
  ].join('\r\n').concat('\r\n');
}

async function exportListingsCsv(query = {}, authContext = {}) {
  const result = await listListings({ ...query, page: 1, limit: query.limit || 5000 }, authContext);
  const headers = [
    'Listing ID',
    'Shop',
    'Channel',
    'Marketplace',
    'ASIN / Listing ID',
    'SKU',
    'Title',
    'Status',
    'QC Status',
    'PSD Source',
    'PSD Ready',
    'PSD Variants',
    'Variants',
    'Orders',
    'Qty sold',
    'Last sold at',
    'Created at',
    'Updated at',
  ];
  const rows = (result.items || []).map((listing) => [
    listing.id,
    listing.shop?.name,
    listing.salesChannelCode,
    listing.marketplaceCode,
    listing.asin || listing.etsyListingId,
    listing.sku,
    listing.title,
    listing.status,
    listing.qcStatus,
    listing.defaultPsdTemplateAssetId ? 'LISTING_DEFAULT' : '',
    listing.psdReadyCount,
    listing.psdVariantCount,
    listing.variantCount,
    listing.salesStats?.orderCount,
    listing.salesStats?.quantitySold,
    listing.salesStats?.lastSoldAt,
    listing.createdAt,
    listing.updatedAt,
  ]);

  return {
    filename: `catalog-listings-${new Date().toISOString().slice(0, 10)}.csv`,
    contentType: 'text/csv; charset=utf-8',
    content: csvRows(headers, rows),
  };
}

function canReadCatalogOverview(authContext = {}) {
  if (authPublic.personalSellerAccountId?.(authContext)) return false;
  return authContext.system === true || hasGlobalPermission(authContext, CATALOG_READ);
}

async function getAssignedListingIds(authContext = {}) {
  if (authContext.actionRbac && !authContext.scopes?.some(scope =>
    ['own', 'team', 'department'].includes(scope.scopeType) && scope.permissions?.some(code => [CATALOG_READ, CATALOG_WRITE].includes(code)))) return [];
  const sellerAccountId = authPublic.personalSellerAccountId?.(authContext);
  if (sellerAccountId) {
    const profile = await hrPublic.getEmployeeProfileByAccountId(sellerAccountId);
    return listingRepository.findIdsBySellerCode(String(profile?.employeeCode || '').trim().toUpperCase());
  }
  const accountIds = await getCatalogReadAccountIds(authContext);
  if (!accountIds.length) return [];
  const orderPublic = getOrderPublic();
  const orderIds = await orderPublic.findAssignedOrderIds(accountIds) || [];
  return orderIds.length ? orderPublic.findListingIdsByOrderIds(orderIds) : [];
}

function getOrganizationPublic() {
  return require('../../organization/public');
}

function scopedTeamIds(authContext = {}, predicate) {
  return [...new Set((authContext.scopes || [])
    .filter((scope) => scope.scopeType === 'team' && scope.scopeId && predicate(scope))
    .map((scope) => String(scope.scopeId)))];
}

async function getCatalogReadAccountIds(authContext = {}) {
  if (!authContext.accountId) return [];
  const catalogTeams = scopedTeamIds(authContext, (scope) => (scope.permissions || []).includes(CATALOG_READ)
    || (authContext.actionRbac && scope.permissions?.includes(CATALOG_WRITE)));
  const leaderTeams = scopedTeamIds(authContext, (scope) => (scope.roles || []).includes('TEAM_LEADER'));
  const leaderCatalogTeams = authContext.actionRbac ? catalogTeams : catalogTeams.filter((teamId) => leaderTeams.includes(teamId));
  if (!leaderCatalogTeams.length) return [authContext.accountId];

  const organizationPublic = getOrganizationPublic();
  const memberships = await Promise.all(leaderCatalogTeams.map((teamId) => organizationPublic.listTeamMembers(teamId)));
  return [...new Set([
    ...(!authContext.actionRbac || authContext.scopes?.some(scope => scope.scopeType === 'own') ? [authContext.accountId] : []),
    ...memberships.flatMap(({ leaders = [], members = [] }) => (
      [...leaders, ...members].map((member) => String(member.accountId)).filter(Boolean)
    )),
  ])];
}

function emptyListingSummary() {
  return {
    totalListingCount: 0,
    amazonListingCount: 0,
    etsyListingCount: 0,
    draftCount: 0,
    approvedCount: 0,
    rejectedCount: 0,
    noPsdCount: 0,
    channelCounts: [],
  };
}

async function getListingSummary(query = {}, authContext = {}) {
  let scopedQuery = query;
  if (!canReadCatalogOverview(authContext)) {
    const scopedShopIds = getScopedShopIds(authContext, CATALOG_READ);
    if (scopedShopIds.length === 0) {
      const listingIds = await getAssignedListingIds(authContext);
      return listingIds.length
        ? listingRepository.summarize({ ...query, listingIds })
        : emptyListingSummary();
    }
    if (query.shopId && !scopedShopIds.includes(String(query.shopId))) return emptyListingSummary();
    scopedQuery = {
      ...query,
      shopIds: query.shopId ? [query.shopId] : scopedShopIds,
    };
  }

  return listingRepository.summarize(scopedQuery);
}

async function getListing(listingId, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  const listing = await listingRepository.findById(listingId);
  if (!listing) throw notFound('Listing not found');
  if (!await canReadListing(listing, authContext)) throw forbidden();
  return listingDetailResponse(listing);
}

async function requestListingPsd(listingId, payload = {}, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  const listing = await listingRepository.findById(listingId);
  if (!listing) throw notFound('Listing not found');
  assertCanAccessShop(listing.shopId, CATALOG_WRITE, authContext);
  if (listing.defaultPsdTemplateAssetId) throw conflict('Listing PSD is not missing');

  const designPublic = require('../../design/public');
  return designPublic.createPsdTemplateTask(
    {
      listingId,
      note: 'Requested from Catalog listing',
      priority: payload.priority,
      requestedByAccountId: authContext.accountId,
    },
    { ...(authContext || {}), source: 'HTTP' },
  );
}

async function canReadListing(listing, authContext = {}) {
  if (authPublic.personalSellerAccountId?.(authContext)) return canReadAssignedListing(listing, authContext);
  try {
    assertCanAccessShop(listing.shopId, CATALOG_READ, authContext);
    return true;
  } catch (error) {
    if (error?.code !== 'AUTHORIZATION_ERROR') throw error;
  }
  return (await getAssignedListingIds(authContext)).some((id) => String(id) === String(listing._id || listing.id));
}

async function canReadAssignedListing(listing, authContext = {}) {
  return (await getAssignedListingIds(authContext)).some((id) => String(id) === String(listing._id || listing.id));
}

async function getListingById(listingId) {
  assertValidObjectId(listingId, 'listingId');
  return listingRepository.findById(listingId);
}

async function getListingsByIds(listingIds = [], { designSummary = false } = {}) {
  const uniqueIds = [...new Set((listingIds || []).filter(Boolean).map(String))];
  uniqueIds.forEach((listingId) => assertValidObjectId(listingId, 'listingId'));
  return designSummary ? listingRepository.findDesignTaskRefs(uniqueIds) : listingRepository.findByIds(uniqueIds);
}

async function getListingSummariesByIds(listingIds = []) {
  const uniqueIds = [...new Set((listingIds || []).filter(Boolean).map(String))];
  uniqueIds.forEach((listingId) => assertValidObjectId(listingId, 'listingId'));
  return listingRepository.findSummariesByIds(uniqueIds);
}

async function createListing(payload, authContext = {}) {
  assertCanAccessShop(payload.shopId, CATALOG_WRITE, authContext);
  await shopPublic.assertShopIsActive(payload.shopId);
  await assertReadyPsdAsset(payload.defaultPsdTemplateAssetId);

  try {
    return listingDetailResponseWithoutSales(await listingRepository.create({ ...payload, ...(payload.productImageUrl ? { imageSync: { source: 'MANUAL' } } : {}) }));
  } catch (error) {
    await mapDuplicate(error, 'Listing SKU already exists for this shop, channel, and marketplace');
  }
}

async function updateListing(listingId, patch, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  const updatePatch = mutableListingPatch(patch);
  if (Object.prototype.hasOwnProperty.call(updatePatch, 'productImageUrl')) updatePatch.imageSync = { source: 'MANUAL' };
  const existing = await listingRepository.findById(listingId);
  if (!existing) throw notFound('Listing not found');

  assertCanAccessShop(existing.shopId, CATALOG_WRITE, authContext);
  await assertReadyPsdAsset(updatePatch.defaultPsdTemplateAssetId);
  let updated;
  try {
    updated = await listingRepository.update(listingId, updatePatch);
    if (['previewImageUrl', 'productImageUrl'].some((field) => Object.prototype.hasOwnProperty.call(updatePatch, field))) {
      await require('./listingImage.service').syncListingDisplayImage(updated);
    }
  } catch (error) {
    await mapDuplicate(error, 'Listing SKU already exists for this shop, channel, and marketplace');
  }

  const nextAsin = String(updated?.asin || '').trim().toUpperCase();
  const hadValidAsin = /^[A-Z0-9]{10}$/i.test(String(existing.asin || '').trim());
  if (
    updated
    && (updated.salesChannelCode || existing.salesChannelCode) === salesChannelCodes.AMAZON
    && (updated.status || existing.status) !== recordStatuses.INACTIVE
    && !hadValidAsin
    && /^[A-Z0-9]{10}$/.test(nextAsin)
    && !updated.defaultPsdTemplateAssetId
    && (!authContext.actionRbac || authPublic.canAction(authContext, 'LISTINGS:REQUEST_PSD', { scopeType: 'shop', scopeId: String(existing.shopId) }))
  ) {
    try {
      const orderPublic = getOrderPublic();
      const hasActiveOrderItems = typeof orderPublic?.hasActiveItemsByListingId === 'function'
        ? await orderPublic.hasActiveItemsByListingId(listingId)
        : false;
      if (hasActiveOrderItems) {
        const designPublic = getDesignPublic();
        if (typeof designPublic?.createPsdTemplateTask === 'function') {
          await designPublic.createPsdTemplateTask({
            listingId: String(listingId),
            note: 'Auto-requested after Amazon ASIN updated',
            priority: 'NORMAL',
          }, { system: true, source: 'CATALOG_ASIN_BACKFILL' });
        }
      }
    } catch (error) {
      logger.info('Auto PSD request skipped after Amazon ASIN update', {
        listingId: String(listingId),
        error: error?.message,
      });
    }
  }

  if (Object.hasOwn(updatePatch, 'defaultPsdTemplateAssetId')
    && toPlainId(existing.defaultPsdTemplateAssetId) !== toPlainId(updated.defaultPsdTemplateAssetId)) {
    await require('../../audit/public').record({
      actorType: authContext.accountId ? 'ACCOUNT' : 'SYSTEM',
      actorAccountId: authContext.accountId || null,
      action: 'CATALOG_LISTING_PSD_UPDATED',
      entityType: 'LISTING',
      entityId: String(listingId),
      scopeType: 'SHOP',
      scopeId: String(existing.shopId),
      outcome: 'SUCCEEDED',
      source: authContext.system ? 'SYSTEM' : 'HTTP',
      changes: { defaultPsdTemplateAssetId: {
        from: toPlainId(existing.defaultPsdTemplateAssetId),
        to: toPlainId(updated.defaultPsdTemplateAssetId),
      } },
    }).catch((error) => {
      logger.warn('Catalog PSD audit failed after update', { listingId, error });
    });
    await recheckAfterListingPsdUpdate(listingId, updated.defaultPsdTemplateAssetId, authContext);
  }
  return listingDetailResponseWithoutSales(updated);
}

async function recheckAfterListingPsdUpdate(listingId, defaultPsdTemplateAssetId, authContext = {}) {
  const orderPublic = require('../../order/public');
  const productionPublic = require('../../production/public');
  await Promise.all([
    typeof orderPublic.updatePsdStatusesForListing === 'function'
      ? orderPublic.updatePsdStatusesForListing(listingId)
      : Promise.resolve(),
    typeof orderPublic.syncOrderWorkbenchListingPsd === 'function'
      ? orderPublic.syncOrderWorkbenchListingPsd(listingId, defaultPsdTemplateAssetId)
      : Promise.resolve(),
    typeof productionPublic.recheckPsdBlockedTasksByListing === 'function'
      ? productionPublic.recheckPsdBlockedTasksByListing(listingId, {
        ...(authContext || {}),
        system: true,
        source: 'CATALOG_LISTING_PSD',
      })
      : Promise.resolve(),
  ]);
}

async function setListingPsdTemplateAsset(listingId, mediaAssetId, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  assertValidObjectId(mediaAssetId, 'mediaAssetId');
  const existing = await listingRepository.findById(listingId);
  if (!existing) throw notFound('Listing not found');
  await assertReadyPsdAsset(mediaAssetId);
  const updated = await listingRepository.update(listingId, { defaultPsdTemplateAssetId: mediaAssetId });
  await recheckAfterListingPsdUpdate(listingId, updated.defaultPsdTemplateAssetId, authContext);
  return listingDetailResponseWithoutSales(updated);
}

function assertDraftListing(listing) {
  if (listing.qcStatus !== listingQcStatuses.DRAFT) {
    throw conflict('Only draft listings can be approved or rejected');
  }
}

async function approveListing(listingId, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  const existing = await listingRepository.findById(listingId);
  if (!existing) throw notFound('Listing not found');
  assertCanAccessShop(existing.shopId, CATALOG_WRITE, authContext);
  assertDraftListing(existing);

  return toListingDto(await listingRepository.update(listingId, {
    qcStatus: listingQcStatuses.APPROVED,
    approvedBy: authContext.accountId || null,
    approvedAt: new Date(),
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  }), { detail: true });
}

async function rejectListing(listingId, rejectionReason, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  const existing = await listingRepository.findById(listingId);
  if (!existing) throw notFound('Listing not found');
  assertCanAccessShop(existing.shopId, CATALOG_WRITE, authContext);
  assertDraftListing(existing);

  return toListingDto(await listingRepository.update(listingId, {
    qcStatus: listingQcStatuses.REJECTED,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: authContext.accountId || null,
    rejectedAt: new Date(),
    rejectionReason,
  }), { detail: true });
}

function assertPsdAssetShape(asset = {}) {
  const extension = path.extname(asset.originalFilename || '').toLowerCase();
  if (!psdTemplateUpload.allowedExtensions.includes(extension)) {
    throw validationError('PSD template asset must use a PSD-compatible filename');
  }
  if (asset.mimeType && !psdTemplateUpload.allowedMimeTypes.includes(asset.mimeType)) {
    throw validationError('PSD template asset must use a PSD-compatible MIME type');
  }
  if (asset.size > psdTemplateUpload.maxBytes) {
    throw validationError('PSD template asset exceeds max size');
  }
}

async function assertReadyPsdAsset(mediaAssetId) {
  if (!mediaAssetId) return;
  await mediaPublic.assertMediaAssetReady(mediaAssetId);
  assertPsdAssetShape(await mediaPublic.getAsset(mediaAssetId) || {});
}

async function findListingBySku(params = {}) {
  const listing = await listingRepository.findBySku({
    shopId: params.shopId,
    salesChannelCode: params.salesChannelCode && String(params.salesChannelCode).trim().toUpperCase(),
    marketplaceCode: params.marketplaceCode && String(params.marketplaceCode).trim().toUpperCase(),
    sku: params.sku && String(params.sku).trim().toUpperCase(),
    includeInactive: false,
  });
  return listing
    && listing.status === recordStatuses.ACTIVE
    && listing.qcStatus === listingQcStatuses.APPROVED
    ? listing
    : null;
}

async function findListingForOrderItem(params = {}) {
  if (normalizeUpper(params.salesChannelCode) === 'ETSY') {
    const listing = await findEtsyListingIdentity(params);
    return isActiveApprovedListing(listing) ? listing : null;
  }
  const base = {
    shopId: params.shopId,
    salesChannelCode: normalizeUpper(params.salesChannelCode),
    marketplaceCode: normalizeUpper(params.marketplaceCode),
  };
  const marketplaceIdentity = {
    salesChannelCode: base.salesChannelCode,
    marketplaceCode: base.marketplaceCode,
  };
  const asin = normalizeUpper(params.asin);
  const sku = normalizeUpper(params.sku);
  const fallbackSku = normalizeUpper(params.fallbackSku);

  if (asin) {
    const listing = await listingRepository.findByAsin({
      ...marketplaceIdentity,
      asin,
      includeInactive: false,
    });
    if (isActiveApprovedListing(listing)) return listing;
  }

  for (const candidateSku of [...new Set([sku, fallbackSku].filter(Boolean))]) {
    const listing = await listingRepository.findBySku({
      ...base,
      sku: candidateSku,
      includeInactive: false,
    });
    if (isActiveApprovedListing(listing)) return listing;
  }

  return null;
}

async function findEtsyListingIdentity(params = {}) {
  const base = { shopId: params.shopId, salesChannelCode: 'ETSY', marketplaceCode: normalizeUpper(params.marketplaceCode) };
  const etsyListingId = normalizeText(params.etsyListingId || params.externalListingId);
  if (etsyListingId) {
    const exact = await listingRepository.findByEtsyListingId({ ...base, etsyListingId });
    if (exact) {
      if (String(exact.shopId) !== String(base.shopId)) throw validationError('Etsy listing belongs to another shop');
      return exact;
    }
    return null;
  }
  for (const sku of [...new Set([params.sku, params.fallbackSku].map(normalizeUpper).filter(Boolean))]) {
    const listing = await listingRepository.findUniqueEtsySku({ ...base, sku, etsyListingId });
    if (listing) return listing;
  }
  return null;
}

async function findOrCreateListingForOrderItem(payload = {}, authContext = {}) {
  if (normalizeUpper(payload.salesChannelCode) === 'ETSY') return findOrCreateDraftListingForOrderItem(payload, authContext);
  const asin = normalizeUpper(payload.asin);
  const productImageUrl = normalizeUrl(payload.productImageUrl);
  const existing = await findListingForOrderItem(payload);
  if (existing) {
    return enrichExistingListing(existing, { asin, sku: normalizeUpper(payload.sku), productImageUrl });
  }

  const shopId = payload.shopId;
  const salesChannelCode = normalizeUpper(payload.salesChannelCode);
  const marketplaceCode = normalizeUpper(payload.marketplaceCode);
  const marketplaceIdentity = { salesChannelCode, marketplaceCode };
  const sku = normalizeUpper(payload.sku) || asin;
  const title = normalizeText(payload.title);

  if (!shopId || !salesChannelCode || !marketplaceCode || !sku || !title) {
    throw validationError('Missing required listing data for order item');
  }

  assertCanAccessShop(shopId, CATALOG_WRITE, authContext);
  await shopPublic.assertShopIsActive(shopId);

  const createPayload = {
    shopId,
    salesChannelCode,
    marketplaceCode,
    sku,
    asin,
    etsyListingId: normalizeText(payload.etsyListingId),
    title,
    productImageUrl,
    imageSync: { source: 'IMPORTED' },
    baseCostAmount: 0,
    currency: normalizeUpper(payload.currency) || 'USD',
    status: recordStatuses.ACTIVE,
    qcStatus: listingQcStatuses.APPROVED,
    approvedBy: null,
    approvedAt: new Date(),
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  };

  try {
    return await listingRepository.create(createPayload);
  } catch (error) {
    if (error && error.code === 11000) {
      const base = { shopId, salesChannelCode, marketplaceCode };
      const raced = (asin && await listingRepository.findByAsin({ ...marketplaceIdentity, asin, includeInactive: true }))
        || await listingRepository.findBySku({ ...base, sku, includeInactive: true });
      if (raced) {
        return enrichExistingListing(raced, { asin, sku: normalizeUpper(payload.sku), productImageUrl });
      }
    }
    throw error;
  }
}

async function findOrCreateDraftListingForOrderItem(payload = {}, authContext = {}) {
  const shopId = payload.shopId;
  const salesChannelCode = normalizeUpper(payload.salesChannelCode);
  const marketplaceCode = normalizeUpper(payload.marketplaceCode);
  const marketplaceIdentity = { salesChannelCode, marketplaceCode };
  const asin = normalizeUpper(payload.asin);
  const exactAmazonIdentity = salesChannelCode === salesChannelCodes.AMAZON && /^[A-Z0-9]{10}$/.test(asin);
  const sku = normalizeUpper(payload.sku) || asin || (salesChannelCode === 'ETSY' ? normalizeText(payload.etsyListingId || payload.externalListingId) : null);
  const title = normalizeText(payload.title);
  const productImageUrl = normalizeUrl(payload.productImageUrl);

  if (!shopId || !salesChannelCode || !marketplaceCode || !sku || !title) {
    throw validationError('Missing required draft listing identity for order item');
  }

  assertCanAccessShop(shopId, CATALOG_WRITE, authContext);
  await shopPublic.assertShopIsActive(shopId);

  const base = { shopId, salesChannelCode, marketplaceCode };
  const findByAsin = () => listingRepository.findByAsin({ ...marketplaceIdentity, asin, includeInactive: true });
  const findExisting = async () => salesChannelCode === 'ETSY'
    ? findEtsyListingIdentity(payload)
    : (asin && await findByAsin()) || await listingRepository.findBySku({
      ...base, sku, includeInactive: true, withoutAsin: exactAmazonIdentity,
    });
  const enrich = async (existing) => {
    if (salesChannelCode === 'ETSY') {
      if (productImageUrl && !existing.productImageUrl) return await fillEtsyListingImage({ ...base, etsyListingId: existing.etsyListingId, productImageUrl }) || existing;
      return existing;
    }
    return enrichExistingListing(existing, { asin, sku: normalizeUpper(payload.sku), productImageUrl });
  };

  const createPayload = {
    shopId,
    salesChannelCode,
    marketplaceCode,
    sku,
    asin,
    etsyListingId: normalizeText(payload.etsyListingId || payload.externalListingId),
    title,
    productImageUrl,
    imageSync: { source: 'IMPORTED' },
    baseCostAmount: 0,
    currency: normalizeUpper(payload.currency) || 'USD',
    status: recordStatuses.ACTIVE,
    // Order evidence approves the listing, not its production configuration.
    qcStatus: listingQcStatuses.APPROVED,
    approvedBy: null,
    approvedAt: new Date(),
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  };

  try {
    const existing = await findExisting();
    if (existing) {
      const listing = exactAmazonIdentity && !existing.asin
        ? await listingRepository.claimAsin(existing._id || existing.id, asin)
        : existing;
      if (listing) return enrich(listing);
    }
    return await listingRepository.create(createPayload);
  } catch (error) {
    if (error && error.code === 11000) {
      const raced = exactAmazonIdentity ? await findByAsin() : await findExisting();
      if (raced) return enrich(raced);
    }
    throw error;
  }
}

async function canReadSellerAsset(assetId, authContext) {
  const accountId = authPublic.personalSellerAccountId?.(authContext);
  if (!accountId) return false;
  const permissions = [...(authContext.permissions || []), ...(authContext.scopes || []).flatMap(scope => scope.permissions || [])];
  if (!permissions.includes(CATALOG_READ) && !permissions.includes('DESIGN:PSD_REQUEST')) return false;
  const profile = await hrPublic.getEmployeeProfileByAccountId(accountId);
  const code = String(profile?.employeeCode || '').trim().toUpperCase();
  if (!code) return false;
  const ids = await listingRepository.findIdsBySellerCode(code);
  if (!ids.length) return false;
  return Boolean(await listingRepository.findAssetReference(assetId, ids)
    || await listingVariantRepository.findAssetReference(assetId, ids));
}

module.exports = {
  canReadSellerAsset,
  fillEtsyListingImage,
  assertPsdAssetShape,
  getListingOptions,
  listListings,
  exportListingsCsv,
  getListingSummary,
  getListing,
  requestListingPsd,
  setListingPsdTemplateAsset,
  canReadAssignedListing,
  canReadListing,
  getListingById,
  getListingsByIds,
  getListingSummariesByIds,
  createListing,
  updateListing,
  approveListing,
  rejectListing,
  findListingForOrderItem,
  findListingBySku,
  findOrCreateListingForOrderItem,
  findOrCreateDraftListingForOrderItem,
  resolvePsdReadiness,
};

async function fillEtsyListingImage({ shopId, marketplaceCode, etsyListingId, productImageUrl } = {}) {
  if (!shopId || !marketplaceCode || !/^\d+$/.test(String(etsyListingId || ''))) return null;
  let url;
  try { url = new URL(productImageUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'i.etsystatic.com' || url.port || url.username || url.password) return null;
  return listingRepository.fillEtsyListingImage({ shopId, marketplaceCode: normalizeUpper(marketplaceCode), etsyListingId: String(etsyListingId), productImageUrl: url.href });
}
