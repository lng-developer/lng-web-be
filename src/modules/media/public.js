const fs = require('fs');
const path = require('path');
const AppError = require('../../shared/errors/appError');
const errorCodes = require('../../shared/constants/errorCodes');
const httpStatus = require('../../shared/constants/httpStatus');
const mediaAssetService = require('./services/mediaAsset.service');

const allowedImageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const allowedDocumentExtensions = new Set(['.psd', '.pdf', '.zip', '.rar']);
const allowedExactMimeTypes = new Set([
  'application/pdf', 'application/vnd.rar', 'application/zip', 'application/x-rar-compressed',
  'application/x-zip', 'application/x-zip-compressed', 'image/vnd.adobe.photoshop',
  'application/x-photoshop', 'application/octet-stream',
]);

function skippedImportArchiveKey(jobId, sha256) {
  if (!/^[a-f0-9]{24}$/.test(jobId) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Invalid import archive reference');
  }
  const sandbox = ['development', 'test'].includes(process.env.APP_ENV);
  const database = sandbox ? 'lng_web_be_develop' : 'lng_web_be';
  return `archives/${database}/externalorderrawrecords/skipped/${jobId}/${sha256}.bson.gz`;
}

function trackingReportKey(submissionId, sha256) {
  if (!/^[a-f0-9]{24}$/.test(submissionId) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Invalid tracking report reference');
  }
  const environment = process.env.APP_ENV === 'production' ? 'production' : 'development';
  return `archives/${environment}/amazon-tracking/${submissionId}/${sha256}.txt`;
}

function isAllowedUpload(file = {}) {
  const extension = path.extname(file.originalname || '').toLowerCase();
  const mimeType = String(file.mimetype || '').toLowerCase();
  return (mimeType.startsWith('image/') && allowedImageExtensions.has(extension))
    || (allowedDocumentExtensions.has(extension) && allowedExactMimeTypes.has(mimeType));
}

async function storeUploadedFile(file, metadata = {}, ownership = {}) {
  if (!file) throw new AppError('file is required', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  try {
    if (!isAllowedUpload(file)) {
      throw new AppError('file type is not allowed', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
    }
    if (ownership.assetPurpose) await mediaAssetService.validateIdeaUpload(file, ownership.assetPurpose);
    return await mediaAssetService.storeAsset({
      ...(ownership.assetPurpose && { assetPurpose: ownership.assetPurpose }),
      stream: fs.createReadStream(file.path), filename: file.originalname,
      mimeType: file.mimetype || null, metadata, maxBytes: file.size,
      shopId: ownership.shopId || null,
      ownerType: ownership.ownerType || null,
      ownerId: ownership.ownerId || null,
    });
  } finally {
    if (file.path) await fs.promises.rm(file.path, { force: true, maxRetries: 3, retryDelay: 50 });
  }
}

const publicPort = {
  bindProductionOutput: mediaAssetService.bindProductionOutput,
  ...require('./services/listingImage.service'),
  storeEtsyListingImage: require('./services/etsyListingImage.service').storeEtsyListingImage,
  storeImportAsset: require('./services/etsyImportAsset.service').storeImportAsset,
  discardUnattachedAsset: mediaAssetService.discardUnattachedAsset,
  findAssetIdsByOriginalFilename: mediaAssetService.findAssetIdsByOriginalFilename,
  getAsset: mediaAssetService.getAsset,
  attachAssetsToChat: mediaAssetService.attachAssetsToChat,
  getAssetsByIds: mediaAssetService.getAssetsByIds,
  findAssetsByProviderAssetIds: mediaAssetService.findAssetsByProviderAssetIds,
  getPublicAssetUrl: mediaAssetService.getPublicAssetUrl,
  getPublicDownloadUrl: mediaAssetService.getPublicDownloadUrl,
  getStorageProvider: mediaAssetService.getStorageProvider,
  storeTrackingReport(submissionId, sha256, body) {
    return require('./services/wasabiStorage.service').putObject({
      key: trackingReportKey(submissionId, sha256), body, contentType: 'text/plain', contentLength: body.length,
    });
  },
  readTrackingReport(submissionId, { sha256, size }) {
    return require('./services/wasabiStorage.service').readObjectRange({
      key: trackingReportKey(submissionId, sha256), start: 0, end: size - 1,
    });
  },
  storeSkippedImportArchive(jobId, sha256, body) {
    return require('./services/wasabiStorage.service').putObject({
      key: skippedImportArchiveKey(jobId, sha256), body, contentType: 'application/gzip', contentLength: body.length,
    });
  },
  readSkippedImportArchive(jobId, sha256) {
    return require('./services/wasabiStorage.service').readObjectRange({
      key: skippedImportArchiveKey(jobId, sha256),
      start: 0,
      end: 1024 * 1024 - 1,
    });
  },
  readAssetBuffer: mediaAssetService.readAssetBuffer,
  storeAsset: mediaAssetService.storeAsset,
  registerExternalAsset: mediaAssetService.registerExternalAsset,
  storeUploadedFile,
  withAssetLocalReadFile: mediaAssetService.withAssetLocalReadFile,
  assertMediaAssetExists: mediaAssetService.assertMediaAssetExists,
  assertAttachableAsset: mediaAssetService.assertAttachableAsset,
  assertMediaAssetReady: mediaAssetService.assertMediaAssetReady,
  assertIdeaAssetReady: mediaAssetService.assertIdeaAssetReady,
};

module.exports = publicPort;
