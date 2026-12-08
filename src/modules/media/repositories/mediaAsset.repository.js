const MediaAsset = require('../models/mediaAsset.model');
const {
  buildCaseInsensitivePrefixRegex,
  normalizeSearchTerm,
} = require('../../../shared/utils/search');
const { normalizePagination, getPaginationOffset } = require('../../../shared/utils/pagination');

async function create(payload) {
  const document = await MediaAsset.create(payload);
  return document.toObject();
}

async function findById(assetId) {
  return MediaAsset.findById(assetId).lean();
}

async function findImportAsset({ shopId, jobId, sha256 }) {
  return MediaAsset.findOne({ shopId, ownerType: 'ETSY_IMPORT', ownerId: jobId, sha256, uploadStatus: 'READY', discardedAt: null }).lean();
}

async function findListingImage({ shopId, sourceUrlHash }) {
  return MediaAsset.findOne({ shopId, sourceUrlHash, ownerType: 'ETSY_LISTING_IMAGE', uploadStatus: 'READY', discardedAt: null }).lean();
}

async function attachToChat(assetId, ownerId) {
  return MediaAsset.findOneAndUpdate({ _id: assetId, ownerType: { $ne: 'EXTERNAL_ORDER_IMPORT' } }, { $set: { ownerType: 'CHAT', ownerId } }, {
    returnDocument: 'after', runValidators: true,
  }).lean();
}

async function transitionUploadStatus(assetId, expectedStatus, nextStatus, patch = {}) {
  return MediaAsset.findOneAndUpdate(
    { _id: assetId, uploadStatus: expectedStatus },
    { $set: { ...patch, uploadStatus: nextStatus } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function findExpiredUploads(now, limit) {
  return MediaAsset.find({
    provider: 'wasabi',
    uploadStatus: 'UPLOADING',
    'metadata.expiresAt': { $lte: now },
  }).sort({ 'metadata.expiresAt': 1, _id: 1 }).limit(limit).lean();
}

async function findByIds(assetIds = []) {
  if (!assetIds.length) return [];
  return MediaAsset.find({ _id: { $in: assetIds } }).lean();
}

async function findByProviderAssetIds(provider, providerAssetIds = []) {
  if (!providerAssetIds.length) return [];
  return MediaAsset.find({ provider, providerAssetId: { $in: providerAssetIds } }).lean();
}

async function findIdsByOriginalFilename(search, limit = 5000) {
  const regex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(search));
  if (!regex) return [];
  const rows = await MediaAsset.find({ originalFilename: regex, ownerType: { $ne: 'EXTERNAL_ORDER_IMPORT' } }).select('_id').limit(limit).lean();
  return rows.map((row) => String(row._id));
}

async function list(input = {}) {
  const { page, limit } = normalizePagination(input);
  const query = { $and: [{ ownerType: { $ne: 'EXTERNAL_ORDER_IMPORT' } }] };
  const filename = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(input.q));
  if (filename) query.originalFilename = filename;

  const mimeGroups = {
    IMAGE: /^image\//,
    DOCUMENT: /^(application\/(pdf|msword|vnd\.|rtf)|text\/)/,
    ARCHIVE: /^(application\/(zip|x-7z-compressed|x-rar-compressed|gzip))$/,
  };
  if (input.mimeGroup === 'OTHER') {
    query.mimeType = { $not: /^(image\/|text\/|application\/(pdf|msword|vnd\.|rtf|zip|x-7z-compressed|x-rar-compressed|gzip))/ };
  } else if (mimeGroups[input.mimeGroup]) {
    query.mimeType = mimeGroups[input.mimeGroup];
  }
  if (input.provider) query.provider = input.provider;
  if (input.resourceType) query.resourceType = input.resourceType;
  if (input.ownerType) query.ownerType = input.ownerType;
  query.discardedAt = input.status === 'DISCARDED' ? { $ne: null } : null;
  if (input.dateFrom || input.dateTo) {
    query.createdAt = {};
    if (input.dateFrom) query.createdAt.$gte = new Date(input.dateFrom);
    if (input.dateTo) query.createdAt.$lte = new Date(input.dateTo);
  }

  const [items, total] = await Promise.all([
    MediaAsset.find(query).sort({ createdAt: -1 }).skip(getPaginationOffset({ page, limit })).limit(limit).lean(),
    MediaAsset.countDocuments(query),
  ]);
  return { items, pagination: { total, page, limit } };
}

async function markDiscardedIfMetadataMatches(assetId, expectedMetadata, reason) {
  const metadataMatch = Object.fromEntries(
    Object.entries(expectedMetadata || {})
      .filter(([key, value]) => /^[A-Za-z][A-Za-z0-9_]*$/.test(key) && value !== undefined)
      .map(([key, value]) => [`metadata.${key}`, value]),
  );
  if (!Object.keys(metadataMatch).length) return null;

  return MediaAsset.findOneAndUpdate(
    {
      _id: assetId,
      discardedAt: null,
      ...metadataMatch,
    },
    { $set: { discardedAt: new Date(), discardReason: reason } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

module.exports = {
  bindProductionOutput(assetId, { accountId, taskId, shopId }, session) {
    return MediaAsset.findOneAndUpdate({
      _id: assetId, provider: 'wasabi', assetPurpose: 'PRINT_READY',
      uploadStatus: 'READY', discardedAt: null,
      'metadata.uploadedBy': String(accountId),
      'metadata.verifiedAt': { $ne: null },
      $or: [{ ownerType: null, ownerId: null }, { ownerType: 'PRODUCTION_TASK', ownerId: taskId }],
    }, { $set: { ownerType: 'PRODUCTION_TASK', ownerId: taskId, shopId } },
    { session, returnDocument: 'after', runValidators: true }).lean();
  },
  findListingImage: (identity) => MediaAsset.findOne(identity).lean(),
  upsertListingImage: (identity, payload) => MediaAsset.findOneAndUpdate(identity, { $setOnInsert: payload }, { upsert: true, returnDocument: 'after', runValidators: true }).lean(),
  findEtsyListingImage: findListingImage,
  create,
  findById,
  findImportAsset,
  findExpiredUploads,
  attachToChat,
  transitionUploadStatus,
  findByIds,
  findByProviderAssetIds,
  findIdsByOriginalFilename,
  list,
  markDiscardedIfMetadataMatches,
};
