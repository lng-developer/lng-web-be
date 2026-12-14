const {
  toCompactShop,
  toId,
} = require('./dto.helpers');

function toListingDto(listing, {
  asinSalesStats = null,
  detail = false,
  view,
  psdRequested = null,
  psdReadyCount = 0,
  psdVariantCount = 0,
  salesStats = null,
  variantCount = 0,
} = {}) {
  if (!listing) return null;

  const dto = {
    id: toId(listing._id || listing.id),
    shopId: toId(listing.shopId),
    shop: toCompactShop(listing.shop),
    salesChannelCode: listing.salesChannelCode,
    marketplaceCode: listing.marketplaceCode,
    sku: listing.sku,
    asin: listing.asin || null,
    etsyListingId: listing.etsyListingId || null,
    title: listing.title,
    productImageUrl: listing.previewImageUrl || listing.productImageUrl || null,
    previewImageUrl: listing.previewImageUrl || null,
    designType: listing.designType || null,
    baseCostAmount: listing.baseCostAmount,
    currency: listing.currency,
    defaultPsdTemplateAssetId: toId(listing.defaultPsdTemplateAssetId),
    variantCount,
    psdReadyCount,
    psdVariantCount,
    ...(typeof psdRequested === 'boolean' ? { psdRequested } : {}),
    status: listing.status,
    updatedAt: listing.updatedAt,
    salesStats: salesStats || {
      orderCount: 0,
      orderItemCount: 0,
      quantitySold: 0,
      lastSoldAt: null,
    },
  };

  if (view === 'table') {
    // A preview is also the display image; send the shared URL only once.
    if (dto.previewImageUrl) dto.productImageUrl = null;
    dto.salesStats = { quantitySold: dto.salesStats.quantitySold, orderCount: dto.salesStats.orderCount };
    return dto;
  }

  Object.assign(dto, {
    seller: listing.seller ? {
      employeeCode: listing.seller.employeeCode || null,
      name: listing.seller.name || null,
    } : null,
    qcStatus: listing.qcStatus,
    createdAt: listing.createdAt,
  });

  if (asinSalesStats) {
    dto.asinSalesStats = asinSalesStats;
  }

  if (detail) {
    dto.approvedBy = toId(listing.approvedBy);
    dto.approvedAt = listing.approvedAt || null;
    dto.rejectedBy = toId(listing.rejectedBy);
    dto.rejectedAt = listing.rejectedAt || null;
    dto.rejectionReason = listing.rejectionReason || null;
  }

  return dto;
}

module.exports = {
  toListingDto,
};
