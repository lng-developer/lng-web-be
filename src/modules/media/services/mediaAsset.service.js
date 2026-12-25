const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const cloudinary = require('cloudinary').v2;
const config = require('../../../config');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { normalizeSearchTerm } = require('../../../shared/utils/search');
const authPublic = require('../../auth/public');
const privateAssetOwnerTypes = require('../constants/privateAssetOwnerTypes');
const repository = require('../repositories/mediaAsset.repository');
const wasabi = require('./wasabiStorage.service');

const { hasValidSignature } = require('./multipartUpload.service');
const { getUploadPolicy } = require('./uploadPolicy');

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

function serviceError(message, code) {
  return Object.assign(new Error(message), { code });
}

const ownerReadPermissions = {
  ETSY_LISTING_IMAGE: ['ORDERS:READ'],
  ETSY_IMPORT: ['ORDERS:READ', 'ORDERS:WRITE'],
  CATALOG: ['CATALOG:READ'],
  CATALOG_LISTING: ['CATALOG:READ'],
  CATALOG_LISTING_VARIANT: ['CATALOG:READ'],
  CUSTOMIZATION: ['ORDERS:READ'],
  CUSTOMIZATION_PAYLOAD: ['ORDERS:READ'],
  DESIGN: ['DESIGN:READ', 'DESIGN:WORK', 'DESIGN:REVIEW'],
  DESIGN_TASK: ['DESIGN:READ', 'DESIGN:WORK', 'DESIGN:REVIEW'],
  ORDER: ['ORDERS:READ'],
  ORDER_ITEM: ['ORDERS:READ'],
  PRODUCTION: ['PRODUCTION:READ', 'PRODUCTION:WRITE', 'PRODUCTION:REVIEW'],
  PRODUCTION_TASK: ['PRODUCTION:READ', 'PRODUCTION:WRITE', 'PRODUCTION:REVIEW'],
  WORK_SCORE: ['WORK_SCORES:READ', 'WORK_SCORES:ADJUST'],
};

function getStorageRoot() {
  return path.resolve(process.env.MEDIA_STORAGE_ROOT || path.resolve(process.cwd(), 'storage', 'media'));
}

function getStorageProvider() {
  return String(process.env.MEDIA_STORAGE_PROVIDER || 'local').trim().toLowerCase();
}

function ensureInsideRoot(root, target) {
  const relative = path.relative(root, target);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw serviceError('Storage path escapes MEDIA_STORAGE_ROOT', 'MEDIA_STORAGE_PATH_INVALID');
  }
}

function sanitizeFilename(filename) {
  const basename = path.basename(String(filename || 'asset.bin')).trim();
  const sanitized = basename
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 180);

  return sanitized || 'asset.bin';
}

function getSafeExtension(filename) {
  const extension = path.extname(filename).toLowerCase();

  if (!extension || extension.length > 16 || !/^\.[a-z0-9]+$/.test(extension)) {
    return '.bin';
  }

  return extension;
}

function createHashAndLimitTransform(maxBytes = DEFAULT_MAX_BYTES) {
  const hash = crypto.createHash('sha256');
  let size = 0;

  const transform = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;

      if (size > maxBytes) {
        callback(serviceError('Media asset exceeded maxBytes', 'MEDIA_ASSET_TOO_LARGE'));
        return;
      }

      hash.update(chunk);
      callback(null, chunk);
    },
  });

  transform.getResult = () => ({
    size,
    sha256: hash.digest('hex'),
  });

  return transform;
}

function cloudinaryResourceType(mimeType) {
  if (String(mimeType || '').startsWith('image/')) return 'image';
  if (String(mimeType || '').startsWith('video/')) return 'video';
  return 'raw';
}

function assertCloudinaryConfig() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw serviceError('Cloudinary configuration is incomplete', 'MEDIA_CLOUDINARY_CONFIG_MISSING');
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });
}

function uploadToCloudinary({ stream, originalFilename, mimeType, maxBytes }) {
  assertCloudinaryConfig();
  const hashAndLimit = createHashAndLimitTransform(maxBytes);
  const extension = getSafeExtension(originalFilename);
  const publicId = `${path.basename(originalFilename, extension)}-${crypto.randomUUID()}`;
  const resourceType = cloudinaryResourceType(mimeType);

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream({
      resource_type: resourceType,
      folder: process.env.CLOUDINARY_FOLDER || 'lng-system/media',
      public_id: publicId,
      use_filename: false,
      unique_filename: false,
    }, (error, result) => {
      if (error) {
        reject(error);
        return;
      }

      const { size, sha256 } = hashAndLimit.getResult();
      resolve({
        uploadResult: result,
        resourceType,
        size,
        sha256,
      });
    });

    pipeline(stream, hashAndLimit, uploadStream).catch(reject);
  });
}

async function uploadToWasabi({ stream, originalFilename, mimeType, maxBytes, ownerType = null }) {
  const hashAndLimit = createHashAndLimitTransform(maxBytes);
  const extension = getSafeExtension(originalFilename);
  const folder = ownerType === 'PRODUCTION_TASK'
    ? 'scaled-outputs'
    : (ownerType === 'CUSTOMIZATION_PAYLOAD' ? 'customization-assets' : 'media-assets');
  const key = `${folder}/${crypto.randomUUID()}${extension}`;

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'media-wasabi-'));
  const tempPath = path.join(tempDir, 'upload');
  try {
    await pipeline(stream, hashAndLimit, fs.createWriteStream(tempPath, { flags: 'wx' }));
    const { size, sha256 } = hashAndLimit.getResult();
    await wasabi.putObject({
      key,
      body: fs.createReadStream(tempPath),
      contentType: mimeType || 'application/octet-stream',
      contentLength: size,
    });
    return { providerAssetId: key, size, sha256 };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

function downloadHttpsToFile(url, filePath, maxBytes = DEFAULT_MAX_BYTES, signal) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);

    if (parsed.protocol !== 'https:') {
      reject(serviceError('Cloudinary asset URL must be https', 'MEDIA_CLOUDINARY_URL_INVALID'));
      return;
    }

    let streaming = false;
    const onResponse = (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        reject(serviceError(`Cloudinary asset download failed with HTTP ${response.statusCode}`, 'MEDIA_CLOUDINARY_DOWNLOAD_FAILED'));
        response.resume();
        return;
      }

      streaming = true;
      pipeline(
        response,
        createHashAndLimitTransform(maxBytes),
        fs.createWriteStream(filePath, { flags: 'wx' }),
        { signal },
      ).then(resolve).catch(reject);
    };
    const request = signal ? https.get(url, { signal }, onResponse) : https.get(url, onResponse);

    request.on('error', (error) => {
      if (!streaming) reject(error);
    });
  });
}

async function removeIfExists(filePath) {
  await fs.promises.rm(filePath, { force: true });
}

function isIdeaAsset(asset) {
  return asset.assetPurpose === 'IDEA_REFERENCE' || asset.assetPurpose === 'IDEA_OUTPUT';
}

const ideaKinds = {
  PSD: ['.psd', '.rar', '.zip'],
  PNG: ['.png'],
  MOCKUP: ['.png', '.jpg', '.jpeg'],
};

async function validateIdeaUpload(file, purpose) {
  const allowed = purpose === 'IDEA_REFERENCE' ? ideaKinds.MOCKUP : getUploadPolicy().extensionsByPurpose.IDEA_OUTPUT;
  const ext = getSafeExtension(file.originalname);
  const mime = { '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg' }[ext];
  if (!allowed.includes(ext) || (mime && file.mimetype !== mime) || file.size > config.media.uploadMaxBytes) {
    throw new AppError('Invalid idea file', 400, true, 'MEDIA_FILE_TYPE_INVALID');
  }
  const handle = await fs.promises.open(file.path, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
    if (!hasValidSignature(file.originalname, buffer.subarray(0, bytesRead))) {
      throw new AppError('Invalid idea file', 400, true, 'MEDIA_FILE_TYPE_INVALID');
    }
  } finally {
    await handle.close();
  }
}

async function assertIdeaAssetReady(assetId, { purpose, accountId, taskId, kind }) {
  const asset = await getAsset(assetId);
  const reference = purpose === 'IDEA_REFERENCE';
  if (!isIdeaAsset(asset) || asset.assetPurpose !== purpose || !accountId
    || String(asset.metadata?.uploadedBy) !== String(accountId)
    || (!reference && (!taskId || String(asset.ownerId) !== String(taskId)))) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  if (asset.uploadStatus !== 'READY' || asset.discardedAt) {
    throw new AppError('Media asset is not ready', httpStatus.CONFLICT, true, 'MEDIA_ASSET_NOT_READY');
  }
  const extensions = reference ? ideaKinds.MOCKUP : ideaKinds[kind];
  if (!Array.isArray(extensions) || !extensions.includes(getSafeExtension(asset.originalFilename))) {
    throw new AppError('Invalid idea file type', 400, true, 'MEDIA_FILE_TYPE_INVALID');
  }
  return asset;
}

async function storeAsset({
  stream,
  filename,
  mimeType = null,
  sourceUrlRedacted = null,
  sourceUrlHash = null,
  metadata = {},
  shopId = null,
  ownerType = null,
  ownerId = null,
  maxBytes = DEFAULT_MAX_BYTES,
  storageProvider = getStorageProvider(),
  assetPurpose,
} = {}) {
  if (!stream || typeof stream.pipe !== 'function') {
    throw serviceError('stream is required', 'MEDIA_ASSET_STREAM_REQUIRED');
  }

  const originalFilename = sanitizeFilename(filename);
  const privateIdea = isIdeaAsset({ assetPurpose });
  const storeDirectUploadLocally = process.env.APP_ENV === 'development'
    && (privateIdea || ['MEDIA_UPLOAD', 'HR_AVATAR'].includes(metadata.source));

  const isScaledOutput = ownerType === 'PRODUCTION_TASK';
  const isOverCloudinaryLimit = Number(maxBytes) > 10 * 1024 * 1024;
  const isWasabiProvider = storageProvider === 'wasabi' || (privateIdea && storageProvider === 'cloudinary')
    || (isScaledOutput && String(process.env.PRODUCTION_SCALED_OUTPUT_STORAGE_PROVIDER || '').toLowerCase() === 'wasabi');

  if (!storeDirectUploadLocally && (isWasabiProvider || isOverCloudinaryLimit)) {
    const wasabiResult = await uploadToWasabi({
      stream,
      originalFilename,
      mimeType,
      maxBytes,
      ownerType,
    });

    return repository.create({
      originalFilename,
      storageFilename: wasabiResult.providerAssetId,
      mimeType,
      size: wasabiResult.size,
      sha256: wasabiResult.sha256,
      relativeStoragePath: wasabiResult.providerAssetId,
      provider: 'wasabi',
      providerAssetId: wasabiResult.providerAssetId,
      resourceType: mimeType?.startsWith('image/') ? 'image' : 'raw',
      uploadStatus: 'READY',
      secureUrl: null,
      sourceUrlRedacted,
      sourceUrlHash,
      ...(privateIdea && { assetPurpose }),
      metadata: { ...metadata, privateStorage: true },
      shopId,
      ownerType,
      ownerId,
    }).catch(async (error) => {
      try {
        await wasabi.deleteObject({ key: wasabiResult.providerAssetId });
      } catch (cleanupErr) {
        // ignore
      }
      throw error;
    });
  }

  if (!storeDirectUploadLocally && storageProvider === 'cloudinary') {
    const { uploadResult, resourceType, size, sha256 } = await uploadToCloudinary({
      stream,
      originalFilename,
      mimeType,
      maxBytes,
    });

    return repository.create({
      originalFilename,
      storageFilename: uploadResult.public_id,
      mimeType,
      size,
      sha256,
      relativeStoragePath: uploadResult.secure_url || uploadResult.url || uploadResult.public_id,
      provider: 'cloudinary',
      providerAssetId: uploadResult.public_id,
      resourceType: uploadResult.resource_type || resourceType,
      secureUrl: uploadResult.secure_url || null,
      sourceUrlRedacted,
      sourceUrlHash,
      metadata,
      shopId,
      ownerType,
      ownerId,
    }).catch(async (error) => {
      if (['ETSY_IMPORT', 'ETSY_LISTING_IMAGE'].includes(ownerType)) {
        await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || resourceType });
      }
      throw error;
    });
  }

  const root = getStorageRoot();
  const tmpDir = path.join(root, 'tmp');
  await fs.promises.mkdir(tmpDir, { recursive: true });

  const tempFilename = `${crypto.randomUUID()}.part`;
  const tempPath = path.join(tmpDir, tempFilename);
  ensureInsideRoot(root, tempPath);

  const hashAndLimit = createHashAndLimitTransform(maxBytes);
  let finalPath = null;

  try {
    await pipeline(
      stream,
      hashAndLimit,
      fs.createWriteStream(tempPath, { flags: 'wx' }),
    );

    const { size, sha256 } = hashAndLimit.getResult();
    const storageFilename = `${sha256}-${crypto.randomUUID()}${getSafeExtension(originalFilename)}`;
    finalPath = path.join(root, storageFilename);
    ensureInsideRoot(root, finalPath);
    await fs.promises.rename(tempPath, finalPath);

    try {
      return await repository.create({
        originalFilename,
        storageFilename,
        mimeType,
        size,
        sha256,
        relativeStoragePath: storageFilename,
        provider: 'local',
        providerAssetId: null,
        resourceType: null,
        secureUrl: null,
        sourceUrlRedacted,
        sourceUrlHash,
        ...(privateIdea && { assetPurpose, uploadStatus: 'READY' }),
        metadata: storeDirectUploadLocally || privateIdea ? { ...metadata, privateStorage: true } : metadata,
        shopId,
        ownerType,
        ownerId,
      });
    } catch (error) {
      await removeIfExists(finalPath);
      throw error;
    }
  } catch (error) {
    await removeIfExists(tempPath);
    throw error;
  }
}

async function discardUnattachedAsset(assetId, expectedMetadata, reason) {
  const asset = await repository.markDiscardedIfMetadataMatches(assetId, expectedMetadata, reason);
  if (!asset) {
    throw serviceError('Media asset does not match the unattached upload', 'MEDIA_ASSET_DISCARD_NOT_ALLOWED');
  }

  if (asset.provider === 'cloudinary') {
    assertCloudinaryConfig();
    await cloudinary.uploader.destroy(asset.providerAssetId, {
      resource_type: asset.resourceType || 'raw',
    });
    return asset;
  }

  if (asset.provider === 'wasabi') {
    await wasabi.deleteObject({ key: asset.providerAssetId });
    return asset;
  }

  const root = getStorageRoot();
  const filePath = path.resolve(root, asset.relativeStoragePath || '');
  ensureInsideRoot(root, filePath);
  await removeIfExists(filePath);
  return asset;
}

async function findDevelopmentAvatar(root, asset) {
  const { discardedAt, mimeType, sha256, size } = asset;
  if (discardedAt || !mimeType?.startsWith('image/') || !/^[a-f0-9]{64}$/.test(sha256 || '')
    || !Number.isInteger(size) || size <= 0 || size > DEFAULT_MAX_BYTES) return null;

  const localPath = path.join(root, 'dev-avatars', sha256);
  try {
    const stat = await fs.promises.lstat(localPath);
    if (!stat.isFile() || stat.size !== size) return null;
    const digest = crypto.createHash('sha256').update(await fs.promises.readFile(localPath)).digest('hex');
    return digest === sha256 ? localPath : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function buildLocalReadAccess(assetId, existingAsset = null, { signal, allowDevelopmentAvatar = false } = {}) {
  const mediaAsset = existingAsset || await repository.findById(assetId);

  if (!mediaAsset) {
    throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  const root = getStorageRoot();

  async function materializeRemoteReadAccess(url = mediaAsset.secureUrl || mediaAsset.relativeStoragePath) {
    const tmpDir = path.join(root, 'tmp');
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const localPath = path.join(tmpDir, `${crypto.randomUUID()}.read`);
    ensureInsideRoot(root, localPath);
    try {
      await downloadHttpsToFile(url, localPath, mediaAsset.size || DEFAULT_MAX_BYTES, signal);
    } catch (error) {
      await removeIfExists(localPath).catch(() => {});
      throw error;
    }

    return {
      mediaAsset,
      localPath,
      cleanup: async () => removeIfExists(localPath),
    };
  }

  if (mediaAsset.provider === 'cloudinary') {
    if (allowDevelopmentAvatar && process.env.APP_ENV === 'development' && mediaAsset.metadata?.source === 'HR_AVATAR') {
      const localPath = await findDevelopmentAvatar(root, mediaAsset);
      return { mediaAsset, localPath };
    }
    return materializeRemoteReadAccess();
  }

  if (mediaAsset.provider === 'wasabi') {
    const presigned = await wasabi.presignDownload({
      key: mediaAsset.providerAssetId,
      filename: mediaAsset.originalFilename || 'asset.bin',
      expiresIn: 300,
    });
    return materializeRemoteReadAccess(presigned);
  }

  const localPath = path.resolve(root, mediaAsset.relativeStoragePath || '');
  ensureInsideRoot(root, localPath);

  let stat;
  try {
    stat = await fs.promises.stat(localPath);
  } catch (error) {
    if (mediaAsset.secureUrl) return materializeRemoteReadAccess();
    throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  if (!stat.isFile()) {
    throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }

  if (Number.isInteger(mediaAsset.size) && stat.size !== mediaAsset.size) {
    throw serviceError('Media asset file size mismatch', 'MEDIA_ASSET_SIZE_MISMATCH');
  }

  return {
    mediaAsset,
    localPath,
  };
}

async function withReadAccess(readAccess, callback) {
  try {
    return await callback({
      mediaAsset: readAccess.mediaAsset,
      localPath: readAccess.localPath,
    });
  } finally {
    if (typeof readAccess.cleanup === 'function') {
      await readAccess.cleanup();
    }
  }
}

async function withAssetLocalReadFile(assetId, callback, { signal, allowDevelopmentAvatar = false } = {}) {
  if (typeof callback !== 'function') {
    throw serviceError('callback is required', 'MEDIA_ASSET_READ_CALLBACK_REQUIRED');
  }

  return withReadAccess(await buildLocalReadAccess(assetId, null, { signal, allowDevelopmentAvatar }), callback);
}

function toId(value) {
  if (!value) return null;
  if (value._id) return String(value._id);
  return String(value);
}

async function canReadProductionTaskAsset(asset, authContext = {}) {
  if (String(asset.ownerType || '').toUpperCase() !== 'PRODUCTION_TASK') return false;
  const taskId = toId(asset.ownerId);
  if (!taskId) return false;
  const productionPublic = require('../../production/public');
  return typeof productionPublic.canReadTaskById === 'function'
    && productionPublic.canReadTaskById(taskId, authContext);
}

async function assertAssetReadAccess(asset, authContext = {}) {
  const ownerType = String(asset.ownerType || '').toUpperCase();
  if (isIdeaAsset(asset)) {
    if (!asset.discardedAt && asset.uploadStatus === 'READY'
      && await require('../../design/public').canReadIdeaAsset(toId(asset._id), authContext)) return;
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  // Older PSD uploads carry no owner or shop. Only the approved task can establish scope.
  const unboundPsd = !ownerType && !asset.ownerId && !asset.shopId && asset.assetPurpose === 'PSD_TEMPLATE'
    && asset.uploadStatus === 'READY' && !asset.discardedAt && !asset.isDiscarded;
  if (privateAssetOwnerTypes.includes(ownerType)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  if (authContext.actionRbac && ['MEDIA:READ', 'MEDIA:DOWNLOAD'].includes(authContext.actionPolicy)) {
    const scope = asset.shopId ? { scopeType: 'shop', scopeId: String(asset.shopId) } : undefined;
    const own = authContext.accountId && String(asset.metadata?.uploadedBy) === String(authContext.accountId);
    const can = code => authPublic.canAction(authContext, code, scope);
    if (ownerType === 'CHAT' && asset.ownerId) {
      if (authPublic.canAction(authContext, 'CHAT:READ_MESSAGES')
        && await require('../../chat/public').canReadConversation(String(asset.ownerId), authContext.actionGrants)) return;
      throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
    }
    if (!ownerType && own && (!asset.shopId || can(authContext.actionPolicy))) return;
    if (unboundPsd) {
      const design = require('../../design/public');
      const access = authPublic.projectAction(authContext, authContext.actionPolicy + '+DESIGN:READ');
      if (await design.canReadApprovedPsdAsset(toId(asset._id), access)) return;
      throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
    }
    if (!can(authContext.actionPolicy)) throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
    const action = {
      DESIGN: 'DESIGN:READ', DESIGN_TASK: 'DESIGN:READ',
      PRODUCTION: 'PRODUCTION:READ', PRODUCTION_TASK: 'PRODUCTION:READ',
      CATALOG: 'LISTINGS:READ', CATALOG_LISTING: 'LISTINGS:READ', CATALOG_LISTING_VARIANT: 'LISTINGS:READ',
      CUSTOMIZATION: 'CUSTOMIZATIONS:READ', CUSTOMIZATION_PAYLOAD: 'CUSTOMIZATIONS:READ',
      ORDER: 'ORDERS:READ', ORDER_ITEM: 'ORDERS:READ', ETSY_LISTING_IMAGE: 'LISTINGS:READ',
      WORK_SCORE: 'WORK_SCORES:READ',
    }[ownerType];
    if (!action || !can(action)) throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
    if (!authPublic.personalSellerAccountId?.(authContext)) return;
  }
  if (authPublic.personalSellerAccountId?.(authContext) && (
    ['DESIGN', 'DESIGN_TASK', 'PRODUCTION', 'PRODUCTION_TASK', 'CATALOG', 'CATALOG_LISTING', 'CATALOG_LISTING_VARIANT', 'CUSTOMIZATION', 'CUSTOMIZATION_PAYLOAD'].includes(ownerType)
    || asset.metadata?.source === 'DESIGN_SUBMISSION'
  )) {
    const design = require('../../design/public');
    const production = require('../../production/public');
    const catalog = require('../../catalog/public');
    const sellerAuth = authContext.actionGrants
      ? { ...authContext.actionGrants, actionRbac: Boolean(authContext.actionRbac) }
      : authContext;
    if (await design.canReadSellerAsset(toId(asset._id), sellerAuth)
      || await production.canReadSellerTaskAsset(toId(asset._id), sellerAuth)
      || await catalog.canReadSellerAsset(toId(asset._id), sellerAuth)) return;
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  if (ownerType === 'CHAT' && asset.ownerId) {
    const chatPublic = require('../../chat/public');
    if (await chatPublic.canReadConversation(String(asset.ownerId), authContext)) return;
  }

  const isCustomization =
    ownerType === 'CUSTOMIZATION'
    || ownerType === 'CUSTOMIZATION_PAYLOAD'
    || asset.metadata?.source === 'CUSTOMIZATION_ZIP_ENTRY'
    || Boolean(asset.metadata?.sourceZipAssetId)
    || Boolean(asset.metadata?.sourceZipUrlRedacted);

  if (isCustomization) {
    if (asset.shopId) {
      if (authPublic.canAccessScope(authContext, 'ORDERS:READ', { scopeType: 'SHOP', scopeId: asset.shopId })) {
        return;
      }
    } else {
      const hasOrderRead = (authContext.permissions || []).includes('ORDERS:READ')
        || (authContext.scopes || []).some((scope) => (
          (scope.permissions || []).includes('ORDERS:READ')
        ));
      if (hasOrderRead) {
        return;
      }
    }
  }

  const permissions = ['MEDIA:READ', ...(ownerReadPermissions[ownerType] || [])];
  const scope = asset.shopId ? { scopeType: 'SHOP', scopeId: asset.shopId } : { scopeType: null, scopeId: null };

  const allowed = permissions.some((permission) => (
    authPublic.canAccessScope(authContext, permission, scope)
  ));
  if (allowed) return;
  if (unboundPsd) {
    const design = require('../../design/public');
    if (await design.canReadApprovedPsdAsset(toId(asset._id), authContext)) return;
  }
  if (await canReadProductionTaskAsset(asset, authContext)) return;
  const productionPublic = require('../../production/public');
  if (await productionPublic.canReadAssignedTaskInputAsset(toId(asset._id), authContext)) return;

  throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
}

async function getAsset(assetId) {
  const mediaAsset = await repository.findById(assetId);
  if (!mediaAsset) {
    throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }
  return mediaAsset;
}

async function getAuthorizedAsset(assetId, authContext) {
  const asset = await getAsset(assetId);
  await assertAssetReadAccess(asset, authContext);
  return asset;
}

async function getAuthorizedDownloadUrl(assetId, authContext, options = {}) {
  const asset = await getAuthorizedAsset(assetId, authContext);
  if (asset.provider !== 'wasabi') return null;
  if (asset.uploadStatus !== 'READY') {
    throw new AppError('Media asset is not ready', httpStatus.CONFLICT, true, 'MEDIA_ASSET_NOT_READY');
  }
  return wasabi.presignDownload({
    key: asset.providerAssetId,
    filename: asset.originalFilename || 'asset.bin',
    expiresIn: config.media.wasabi.downloadUrlTtlSeconds,
    disposition: options.disposition,
  });
}

async function getPublicAssetUrl(assetId, options = {}) {
  const asset = await getAsset(assetId);
  if (privateAssetOwnerTypes.includes(asset.ownerType) || isIdeaAsset(asset)) return null;
  if (asset.uploadStatus && asset.uploadStatus !== 'READY') return null;
  if (asset.provider === 'cloudinary') return asset.secureUrl || null;
  if (asset.provider === 'wasabi') {
    const publicBaseUrl = process.env.API_PUBLIC_BASE_URL
      ? String(process.env.API_PUBLIC_BASE_URL).replace(/\/+$/, '')
      : null;
    if (publicBaseUrl && !asset.metadata?.privateStorage && !authPublic.actionRbacEnabled?.()) {
      return `${publicBaseUrl}/api/media/public/assets/${asset._id || asset.id}/download`;
    }
    const expiresIn = options.expiresIn || (7 * 24 * 3600);
    return wasabi.presignDownload({
      key: asset.providerAssetId,
      filename: asset.originalFilename || 'asset.bin',
      expiresIn,
      disposition: options.disposition || 'inline',
    });
  }
  return null;
}

async function getPublicDownloadUrl(assetId, options = {}) {
  const asset = await getAsset(assetId);
  if (authPublic.actionRbacEnabled?.() && (!asset?.metadata?.published || asset.isDiscarded
    || asset.discardedAt || asset.ownerType === 'EXTERNAL_ORDER_IMPORT'
    || (asset.uploadStatus && asset.uploadStatus !== 'READY'))) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  if (!asset || asset.isDiscarded) return null;
  if (isIdeaAsset(asset) || asset.metadata?.privateStorage || privateAssetOwnerTypes.includes(asset.ownerType)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  if (asset.uploadStatus && asset.uploadStatus !== 'READY') return null;
  if (asset.provider === 'cloudinary') return asset.secureUrl || null;
  if (asset.provider === 'wasabi') {
    return wasabi.presignDownload({
      key: asset.providerAssetId,
      filename: asset.originalFilename || 'asset.bin',
      expiresIn: 7 * 24 * 3600,
      disposition: options.disposition || 'inline',
    });
  }
  return null;
}

async function withAuthorizedAssetLocalReadFile(assetId, authContext, callback) {
  if (typeof callback !== 'function') {
    throw serviceError('callback is required', 'MEDIA_ASSET_READ_CALLBACK_REQUIRED');
  }
  const asset = await getAuthorizedAsset(assetId, authContext);
  return withReadAccess(await buildLocalReadAccess(assetId, asset), callback);
}

async function getAssetsByIds(assetIds = [], { summary = false } = {}) {
  const ids = [...new Set((assetIds || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  if (summary) return repository.findSummariesByIds(ids);
  return (await repository.findByIds(ids)).filter((asset) => !privateAssetOwnerTypes.includes(asset.ownerType));
}

async function findAssetsByProviderAssetIds(provider, providerAssetIds = []) {
  const ids = [...new Set((providerAssetIds || []).filter(Boolean).map(String))];
  return ids.length ? repository.findByProviderAssetIds(provider, ids) : [];
}

async function registerExternalAsset(input = {}) {
  if (!input.provider || !input.providerAssetId || !input.originalFilename || !input.storageFilename) {
    throw serviceError('external asset fields are required', 'MEDIA_EXTERNAL_ASSET_INVALID');
  }
  return repository.create({
    originalFilename: sanitizeFilename(input.originalFilename),
    storageFilename: String(input.storageFilename),
    mimeType: input.mimeType || null,
    size: Number.isInteger(input.size) && input.size >= 0 ? input.size : 0,
    sha256: null,
    relativeStoragePath: String(input.relativeStoragePath || input.providerAssetId),
    provider: String(input.provider),
    assetPurpose: input.assetPurpose || null,
    uploadStatus: 'READY',
    providerAssetId: String(input.providerAssetId),
    resourceType: input.resourceType || null,
    secureUrl: input.secureUrl || null,
    metadata: input.metadata || {},
    shopId: input.shopId || null,
    ownerType: input.ownerType || null,
    ownerId: input.ownerId || null,
  });
}

async function attachAssetsToChat(assetIds = [], conversationId) {
  const ids = [...new Set((assetIds || []).filter(Boolean).map(String))];
  await Promise.all(ids.map((assetId) => repository.attachToChat(assetId, conversationId)));
}

async function findAssetIdsByOriginalFilename(search, limit) {
  return repository.findIdsByOriginalFilename(normalizeSearchTerm(search), limit);
}

async function canUseAsset(asset, auth, actionPolicy) {
  if (!authPublic.canAction(auth, actionPolicy)) return false;
  try {
    await assertAssetReadAccess(asset, { ...auth, actionPolicy });
    return true;
  } catch (error) {
    if (error.statusCode === httpStatus.FORBIDDEN) return false;
    throw error;
  }
}

async function listAssets(query, auth) {
  const page = await repository.list(query);
  if (!auth?.actionRbac) return page;
  const items = await Promise.all(page.items.map(async (asset) => ({
    ...asset,
    canRead: await canUseAsset(asset, auth, 'MEDIA:READ'),
    canDownload: (!asset.uploadStatus || asset.uploadStatus === 'READY')
      && await canUseAsset(asset, auth, 'MEDIA:DOWNLOAD'),
  })));
  return { ...page, items };
}

async function readAssetBuffer(assetId) {
  try {
    return await withAssetLocalReadFile(assetId, async ({ mediaAsset, localPath }) => ({
      asset: mediaAsset,
      buffer: await fs.promises.readFile(localPath),
    }));
  } catch (error) {
    if (['MEDIA_ASSET_NOT_FOUND', 'MEDIA_ASSET_FILE_NOT_FOUND'].includes(error.code)) {
      throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
    }
    throw error;
  }
}

async function assertMediaAssetExists(assetId) {
  const mediaAsset = await repository.findById(assetId);
  if (!mediaAsset || privateAssetOwnerTypes.includes(mediaAsset.ownerType) || isIdeaAsset(mediaAsset)) {
    throw new AppError('Media asset not found', httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
  }
  return mediaAsset;
}

// A known asset ID alone must not turn a private upload into another record's attachment.
async function assertAttachableAsset(asset, shopId, auth, target = {}) {
  if (!auth?.actionRbac || auth.system) return;
  if (asset.discardedAt || (asset.shopId && String(asset.shopId) !== String(shopId))) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  const own = auth.accountId && String(asset.metadata?.uploadedBy) === String(auth.accountId);
  const unbound = !asset.ownerType && !asset.ownerId;
  const sameTarget = target.ownerId && target.ownerType === asset.ownerType
    && String(target.ownerId) === String(asset.ownerId);
  if (own && (unbound || sameTarget)) return;
  if (unbound || asset.ownerType === 'CHAT' || !authPublic.canAction(auth, 'MEDIA:DOWNLOAD',
    { scopeType: 'shop', scopeId: shopId })) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  await assertAssetReadAccess(asset, { ...auth, actionPolicy: 'MEDIA:DOWNLOAD' });
}

async function assertMediaAssetReady(assetId) {
  const mediaAsset = await assertMediaAssetExists(assetId);
  if ((mediaAsset.uploadStatus || 'READY') !== 'READY') {
    throw new AppError('Media asset is not ready', httpStatus.CONFLICT, true, 'MEDIA_ASSET_NOT_READY');
  }
  return mediaAsset;
}

module.exports = {
  assertIdeaAssetReady,
  validateIdeaUpload,
  async bindProductionOutput(assetId, ownership, session) {
    if (!ownership.accountId) throw new AppError('Forbidden', 403, true, errorCodes.AUTHORIZATION_ERROR);
    const asset = await repository.bindProductionOutput(assetId, ownership, session);
    if (!asset) throw new AppError('Upload is not ready or does not belong to this task and account', 409, true, 'MEDIA_ASSET_NOT_READY');
    return asset;
  },
  discardUnattachedAsset,
  findAssetIdsByOriginalFilename,
  listAssets,
  getAsset,
  getAuthorizedAsset,
  getAuthorizedDownloadUrl,
  getPublicAssetUrl,
  getPublicDownloadUrl,
  attachAssetsToChat,
  getAssetsByIds,
  findAssetsByProviderAssetIds,
  registerExternalAsset,
  getStorageProvider,
  readAssetBuffer,
  storeAsset,
  withAssetLocalReadFile,
  withAuthorizedAssetLocalReadFile,
  assertMediaAssetExists,
  assertAttachableAsset,
  assertMediaAssetReady,
  withReadAccess,
  sanitizeFilename,
  createHashAndLimitTransform,
};
