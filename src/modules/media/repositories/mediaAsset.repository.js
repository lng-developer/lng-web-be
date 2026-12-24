const MediaAsset = require('../models/mediaAsset.model');
const {
  buildCaseInsensitivePrefixRegex,
  normalizeSearchTerm,
} = require('../../../shared/utils/search');
const { normalizePagination, getPaginationOffset } = require('../../../shared/utils/pagination');
const { rewriteStoredFields } = require('../../../shared/utils/rewriteStoredFields');
const { compactStoragePath, restoreStoragePath } = require('../utils/storagePath');
const privateAssetOwnerTypes = require('../constants/privateAssetOwnerTypes');

function writeAssetPath(asset) {
  return process.env.MEDIA_ASSET_DERIVED_PATH_WRITE === 'true' ? compactStoragePath(asset) : asset;
}

function rewriteAssetPathStorage({ mode, ...options }) {
  const pack = mode === 'pack';
  return rewriteStoredFields(MediaAsset.collection, {
    ...options,
    mode,
    filter: pack ? {
      provider: { $in: ['cloudinary', 'wasabi'] },
      storagePathDerived: { $ne: true },
      relativeStoragePath: { $exists: true },
    } : { storagePathDerived: true },
    fields: ['provider', 'relativeStoragePath', 'providerAssetId', 'secureUrl', 'storagePathDerived'],
    transform: pack ? compactStoragePath : restoreStoragePath,
  });
}

async function create(payload) {
  const document = await MediaAsset.create(writeAssetPath(payload));
  return restoreStoragePath(document.toObject());
}

async function findById(assetId) {
  return restoreStoragePath(await MediaAsset.findById(assetId).lean());
}

async function findImportAsset({ shopId, jobId, sha256 }) {
  return restoreStoragePath(await MediaAsset.findOne({
    shopId, ownerType: 'ETSY_IMPORT', ownerId: jobId, sha256, uploadStatus: 'READY', discardedAt: null,
  }).lean());
}

async function findListingImage({ shopId, sourceUrlHash }) {
  return restoreStoragePath(await MediaAsset.findOne({
    shopId, sourceUrlHash, ownerType: 'ETSY_LISTING_IMAGE', uploadStatus: 'READY', discardedAt: null,
  }).lean());
}

async function attachToChat(assetId, ownerId) {
  return restoreStoragePath(await MediaAsset.findOneAndUpdate({ _id: assetId, ownerType: { $nin: privateAssetOwnerTypes } }, { $set: { ownerType: 'CHAT', ownerId } }, {
    returnDocument: 'after', runValidators: true,
  }).lean());
}

async function transitionUploadStatus(assetId, expectedStatus, nextStatus, patch = {}) {
  return restoreStoragePath(await MediaAsset.findOneAndUpdate(
    { _id: assetId, uploadStatus: expectedStatus },
    { $set: { ...patch, uploadStatus: nextStatus } },
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

async function findExpiredUploads(now, limit) {
  const rows = await MediaAsset.find({
    provider: 'wasabi',
    uploadStatus: 'UPLOADING',
    'metadata.expiresAt': { $lte: now },
  }).sort({ 'metadata.expiresAt': 1, _id: 1 }).limit(limit).lean();
  return rows.map(restoreStoragePath);
}

async function findByIds(assetIds = []) {
  if (!assetIds.length) return [];
  const rows = await MediaAsset.find({ _id: { $in: assetIds } }).lean();
  return rows.map(restoreStoragePath);
}

async function findSummariesByIds(ids) {
  return MediaAsset.find({ _id: { $in: ids }, ownerType: { $nin: privateAssetOwnerTypes } })
    .select('originalFilename mimeType size createdAt').lean();
}

async function findByProviderAssetIds(provider, providerAssetIds = []) {
  if (!providerAssetIds.length) return [];
  const rows = await MediaAsset.find({ provider, providerAssetId: { $in: providerAssetIds } }).lean();
  return rows.map(restoreStoragePath);
}

async function findIdsByOriginalFilename(search, limit = 5000) {
  const regex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(search));
  if (!regex) return [];
  const rows = await MediaAsset.find({
    originalFilename: regex, ownerType: { $nin: privateAssetOwnerTypes },
    assetPurpose: { $nin: ['IDEA_REFERENCE', 'IDEA_OUTPUT'] },
  }).select('_id').limit(limit).lean();
  return rows.map((row) => String(row._id));
}

async function list(input = {}) {
  const { page, limit } = normalizePagination(input);
  const query = {
    $and: [{ ownerType: { $nin: privateAssetOwnerTypes } }],
    assetPurpose: { $nin: ['IDEA_REFERENCE', 'IDEA_OUTPUT'] },
  };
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
  return { items: items.map(restoreStoragePath), pagination: { total, page, limit } };
}

async function markDiscardedIfMetadataMatches(assetId, expectedMetadata, reason) {
  const metadataMatch = Object.fromEntries(
    Object.entries(expectedMetadata || {})
      .filter(([key, value]) => /^[A-Za-z][A-Za-z0-9_]*$/.test(key) && value !== undefined)
      .map(([key, value]) => [`metadata.${key}`, value]),
  );
  if (!Object.keys(metadataMatch).length) return null;

  return restoreStoragePath(await MediaAsset.findOneAndUpdate(
    {
      _id: assetId,
      discardedAt: null,
      ...metadataMatch,
    },
    { $set: { discardedAt: new Date(), discardReason: reason } },
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

module.exports = {
  rewriteAssetPathStorage,
  async bindProductionOutput(assetId, { accountId, taskId, shopId }, session) {
    return restoreStoragePath(await MediaAsset.findOneAndUpdate({
      _id: assetId, provider: 'wasabi', assetPurpose: 'PRINT_READY',
      uploadStatus: 'READY', discardedAt: null,
      'metadata.uploadedBy': String(accountId),
      'metadata.verifiedAt': { $ne: null },
      $or: [{ ownerType: null, ownerId: null }, { ownerType: 'PRODUCTION_TASK', ownerId: taskId }],
    }, { $set: { ownerType: 'PRODUCTION_TASK', ownerId: taskId, shopId } },
    { session, returnDocument: 'after', runValidators: true }).lean());
  },
  async findListingImage(identity) {
    return restoreStoragePath(await MediaAsset.findOne(identity).lean());
  },
  async upsertListingImage(identity, payload) {
    return restoreStoragePath(await MediaAsset.findOneAndUpdate(identity,
      { $setOnInsert: writeAssetPath(payload) }, { upsert: true, returnDocument: 'after', runValidators: true }).lean());
  },
  findEtsyListingImage: findListingImage,
  create,
  findById,
  findImportAsset,
  findExpiredUploads,
  attachToChat,
  transitionUploadStatus,
  findByIds,
  findSummariesByIds,
  findByProviderAssetIds,
  findIdsByOriginalFilename,
  list,
  markDiscardedIfMetadataMatches,
};
