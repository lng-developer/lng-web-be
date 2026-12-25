const { Types } = require('mongoose');
const readLargePage = require('../../../shared/utils/readLargePage');
const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const { buildCaseInsensitivePrefixRegex, normalizeSearchTerm } = require('../../../shared/utils/search');
const Listing = require('../models/listing.model');
const {
  listingQcStatuses,
  recordStatuses,
  salesChannelCodes,
} = require('../constants/catalog.constants');

const tableFields = 'shopId salesChannelCode marketplaceCode sku asin etsyListingId title previewImageUrl productImageUrl defaultPsdTemplateAssetId designType baseCostAmount currency status updatedAt';

function buildFilter({
  shopId,
  shopIds,
  salesChannelCode,
  marketplaceCode,
  asin,
  etsyListingId,
  search,
  sku,
  status,
  qcStatus,
  psdState,
  listingIds,
} = {}) {
  const filter = {};
  if (listingIds) {
    if (!listingIds.length) return { _id: { $in: [] } };
    filter._id = { $in: listingIds };
  }
  if (shopId) filter.shopId = shopId;
  if (shopIds && shopIds.length > 0) filter.shopId = { $in: shopIds };
  if (salesChannelCode) filter.salesChannelCode = salesChannelCode;
  if (marketplaceCode) filter.marketplaceCode = marketplaceCode;
  if (status) filter.status = status;
  if (qcStatus) filter.qcStatus = qcStatus;
  if (psdState === 'missing') filter.defaultPsdTemplateAssetId = null;
  if (psdState === 'ready') filter.defaultPsdTemplateAssetId = { $ne: null };

  const skuRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(sku));
  if (skuRegex) filter.sku = skuRegex;

  const asinRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(asin));
  if (asinRegex) filter.asin = asinRegex;

  const etsyListingIdRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(etsyListingId));
  if (etsyListingIdRegex) filter.etsyListingId = etsyListingIdRegex;

  const searchRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(search));
  if (searchRegex) {
    filter.$or = [
      { asin: searchRegex },
      { etsyListingId: searchRegex },
      { sku: searchRegex },
      { title: searchRegex },
    ];
  }

  return filter;
}

async function create(payload) {
  const listing = await Listing.create(payload);
  return Listing.findById(listing._id).lean();
}

async function findById(listingId) {
  return Listing.findById(listingId).lean();
}

async function findIdsBySellerCode(employeeCode) {
  if (!employeeCode) return [];
  const escaped = String(employeeCode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Listing.distinct('_id', { sku: { $regex: `^${escaped}-`, $options: 'i' } });
}

async function findByIds(listingIds = [], view) {
  if (!listingIds.length) return [];
  return Listing.find({ _id: { $in: listingIds } }, view === 'table' ? tableFields : undefined).lean();
}

async function findDesignTaskRefs(listingIds) {
  if (!listingIds.length) return [];
  const ids = listingIds;
  const fields = {
    sku: 1, title: 1, asin: 1, etsyListingId: 1, productImageUrl: 1, designType: 1,
    'imageSync.sourceUrl': { $cond: [
      { $eq: ['$imageSync.sourceUrl', '$productImageUrl'] }, '$$REMOVE', '$imageSync.sourceUrl',
    ] },
  };
  // Design maps these references by ID. Its fallback image only uses a distinct source URL.
  const batchSize = Math.max(16, Math.ceil(ids.length / 4));
  const reads = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    reads.push(Listing.find({ _id: { $in: ids.slice(i, i + batchSize) } }, fields).lean());
  }
  return (await Promise.all(reads)).flat();
}

async function findByAsins(asins = [], view) {
  if (!asins.length) return [];
  return Listing.find({ asin: { $in: asins } }, view === 'table' ? tableFields : undefined).lean();
}

async function findSummariesByIds(listingIds = []) {
  if (!listingIds.length) return [];
  return Listing.find({ _id: { $in: listingIds } })
    .select('sku asin etsyListingId title productImageUrl previewImageUrl defaultPsdTemplateAssetId')
    .lean();
}

async function findBySku({ shopId, salesChannelCode, marketplaceCode, sku, includeInactive = false, withoutAsin = false } = {}) {
  const filter = {
    shopId,
    salesChannelCode,
    marketplaceCode,
    sku,
  };

  if (withoutAsin) filter.asin = { $in: [null, ''] };
  if (!includeInactive) {
    filter.status = recordStatuses.ACTIVE;
    filter.qcStatus = listingQcStatuses.APPROVED;
  }

  return Listing.findOne(filter).lean();
}

function claimAsin(listingId, asin) {
  return Listing.findOneAndUpdate(
    { _id: listingId, asin: { $in: [null, ''] } },
    { $set: { asin } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function findByAsin({ salesChannelCode, marketplaceCode, asin, includeInactive = false } = {}) {
  const filter = {
    salesChannelCode,
    marketplaceCode,
    asin,
  };

  if (!includeInactive) {
    filter.status = recordStatuses.ACTIVE;
    filter.qcStatus = listingQcStatuses.APPROVED;
  }

  return Listing.findOne(filter).lean();
}

async function findByEtsyListingId({ salesChannelCode, marketplaceCode, etsyListingId } = {}) {
  return Listing.findOne({ salesChannelCode, marketplaceCode, etsyListingId }).lean();
}

async function findUniqueEtsySku({ shopId, salesChannelCode, marketplaceCode, sku, etsyListingId } = {}) {
  const candidates = await Listing.find({ shopId, salesChannelCode, marketplaceCode, sku }).limit(2).lean();
  if (candidates.length !== 1) return null;
  const listing = candidates[0];
  return !listing.etsyListingId || listing.etsyListingId === etsyListingId ? listing : null;
}

async function list({ page = 1, limit = 20, view, ...filters } = {}) {
  const filter = buildFilter(filters);
  const projection = view === 'table' ? tableFields : tableFields + ' shop seller qcStatus createdAt';
  const readPage = (fields = projection) => Listing.find(filter, fields)
    .sort({ createdAt: -1, _id: -1 }).skip(getPaginationOffset({ page, limit })).limit(limit).lean();
  const [items, total] = await Promise.all([
    readLargePage(limit, readPage, ids => Listing.find({ $and: [filter, { _id: { $in: ids } }] }, projection).lean()),
    Listing.countDocuments(filter),
  ]);

  return toPaginatedResult({ items, total, page, limit });
}

async function listAll(filters = {}) {
  return Listing.find(buildFilter(filters))
    .sort({ createdAt: -1, _id: -1 })
    .lean();
}

async function summarize(filters = {}) {
  const filter = buildFilter(filters);
  // Aggregate does not cast the string ids supplied by the scoped auth context.
  if (filter.shopId?.$in) filter.shopId.$in = filter.shopId.$in.map(id => new Types.ObjectId(id));
  else if (filter.shopId) filter.shopId = new Types.ObjectId(filter.shopId);
  if (filter._id?.$in) filter._id.$in = filter._id.$in.map(id => new Types.ObjectId(id));
  const [result = {}] = await Listing.aggregate([
    { $match: filter },
    { $facet: {
      totals: [{ $group: {
        _id: null,
        totalListingCount: { $sum: 1 },
        amazonListingCount: { $sum: { $cond: [{ $eq: ['$salesChannelCode', salesChannelCodes.AMAZON] }, 1, 0] } },
        etsyListingCount: { $sum: { $cond: [{ $eq: ['$salesChannelCode', salesChannelCodes.ETSY] }, 1, 0] } },
        draftCount: { $sum: { $cond: [{ $eq: ['$qcStatus', listingQcStatuses.DRAFT] }, 1, 0] } },
        approvedCount: { $sum: { $cond: [{ $eq: ['$qcStatus', listingQcStatuses.APPROVED] }, 1, 0] } },
        rejectedCount: { $sum: { $cond: [{ $eq: ['$qcStatus', listingQcStatuses.REJECTED] }, 1, 0] } },
        noPsdCount: {
          $sum: { $cond: [{ $eq: [{ $ifNull: ['$defaultPsdTemplateAssetId', null] }, null] }, 1, 0] },
        },
      } }],
      channelCounts: [
        { $group: { _id: '$salesChannelCode', count: { $sum: 1 } } },
        { $project: { _id: 0, code: '$_id', count: 1 } },
        { $sort: { code: 1 } },
      ],
    } },
  ]);
  const totals = result.totals?.[0] || {};

  return {
    totalListingCount: totals.totalListingCount || 0,
    amazonListingCount: totals.amazonListingCount || 0,
    etsyListingCount: totals.etsyListingCount || 0,
    draftCount: totals.draftCount || 0,
    approvedCount: totals.approvedCount || 0,
    rejectedCount: totals.rejectedCount || 0,
    noPsdCount: totals.noPsdCount || 0,
    channelCounts: result.channelCounts || [],
  };
}

async function update(listingId, patch) {
  return Listing.findByIdAndUpdate(
    listingId,
    { $set: patch },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

function findImageSyncCandidates({ shopId, now = new Date(), manual = false, asins, offset = 0 }) {
  return Listing.find({
    shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', asin: /^[A-Z0-9]{10}$/,
    ...(asins !== undefined ? { asin: { $in: asins } } : {}),
    'imageSync.source': { $ne: 'MANUAL' },
    $and: [{ $or: [
      { 'imageSync.source': { $in: ['IMPORTED', 'AMAZON_SYNC'] } },
      { productImageUrl: null }, { productImageUrl: '' },
      { productImageUrl: /^https:\/\/(m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|images\.amazon\.com)\/images\/I\// },
      { productImageUrl: /^https:\/\/m\.media-amazon\.com\/images\/S\/gestalt-seller-images-prod-us-east-1\// },
    ] }],
  }).sort({ createdAt: 1, _id: 1 }).skip(offset).limit(10001).lean();
}
function compareAndSetImage(listing, patch) {
  const update = { ...patch };
  // MongoDB cannot create dotted fields below an explicitly null parent.
  if (listing.imageSync == null) {
    const imageSync = {};
    for (const key of Object.keys(update)) {
      if (!key.startsWith('imageSync.')) continue;
      imageSync[key.slice('imageSync.'.length)] = update[key];
      delete update[key];
    }
    if (Object.keys(imageSync).length) update.imageSync = imageSync;
  }
  return Listing.findOneAndUpdate({
    _id: listing._id, shopId: listing.shopId, asin: listing.asin,
    productImageUrl: listing.productImageUrl ?? null,
    updatedAt: listing.updatedAt,
    ...(listing.imageSync == null ? { imageSync: null } : { 'imageSync.source': { $ne: 'MANUAL' } }),
  }, { $set: update }, { returnDocument: 'after', runValidators: true }).lean();
}

function findAssetReference(assetId, listingIds) {
  return Listing.findOne({ _id: { $in: listingIds }, $or: [
    { defaultPsdTemplateAssetId: assetId }, { 'imageSync.mediaAssetId': assetId },
  ] }).select('_id').lean();
}

function findExternalListingIds(condition, limit) {
  return Listing.find({ etsyListingId: condition }).select('etsyListingId').limit(limit).lean();
}

module.exports = {
  findExternalListingIds,
  claimAsin,
  findAssetReference,
  findIdsBySellerCode,
  findImageSyncCandidates,
  compareAndSetImage,
  fillEtsyListingImage,
  create,
  findById,
  findByIds,
  findDesignTaskRefs,
  findSummariesByIds,
  findByAsin,
  findByAsins,
  findBySku,
  findByEtsyListingId,
  findUniqueEtsySku,
  list,
  listAll,
  summarize,
  update,
  buildFilter,
};

async function fillEtsyListingImage({ shopId, marketplaceCode, etsyListingId, productImageUrl }) {
  return Listing.findOneAndUpdate({
    shopId, salesChannelCode: 'ETSY', marketplaceCode, etsyListingId,
    productImageUrl: { $in: [null, ''] },
  }, { $set: { productImageUrl } }, { returnDocument: 'after', runValidators: true }).lean();
}
