const logger = require('../../../../shared/utils/logger');
const errorCodes = require('../../../../shared/constants/errorCodes');
const orderPublic = require('../../../order/public');
const catalogPublic = require('../../../catalog/public');
const customizationPublic = require('../../../customization/public');
const listingImageSync = require('../../listingImageSync/public');
const rawRecordRepository = require('../repositories/externalOrderRawRecord.repository');
const issueRepository = require('../repositories/externalOrderImportIssue.repository');
const postImportMappingQueue = require('./postImportMappingQueue.service');
const { externalOrderImportSources } = require('../constants/externalOrderImportSources');
const {
  externalOrderImportIssueSeverities,
  externalOrderImportIssueTypes,
} = require('../constants/externalOrderImportIssueTypes');

function getErrorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function getPayloadRawRecordIds(payload) {
  return (payload.rawRecordIds && payload.rawRecordIds.length ? payload.rawRecordIds : [payload.rawRecordId])
    .filter(Boolean);
}

function isScientificNotation(value) {
  return /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(String(value || '').trim());
}

function isIntegerString(value) {
  return /^\d+$/.test(String(value || '').trim());
}

function isInvalidStatusTransition(error) {
  return error && error.code === errorCodes.CONFLICT_ERROR
    && /Invalid order item status transition/i.test(error.message || '');
}

function getCustomerInputs(processResult) {
  return processResult
    && processResult.payload
    && processResult.payload.parsedData
    && processResult.payload.parsedData.amazonCustomization
    && processResult.payload.parsedData.amazonCustomization.customerInputs;
}

function getCustomizationMismatch(payload, processResult) {
  const customerInputs = getCustomerInputs(processResult);
  if (!customerInputs) return null;

  const mismatches = [];
  if (customerInputs.orderId && String(customerInputs.orderId) !== String(payload.externalOrderId)) {
    mismatches.push({ field: 'orderId', expected: String(payload.externalOrderId), actual: String(customerInputs.orderId) });
  }

  if (customerInputs.orderItemId && String(customerInputs.orderItemId) !== String(payload.externalItemId)) {
    if (
      customerInputs.orderId
      && String(customerInputs.orderId) === String(payload.externalOrderId)
      && isScientificNotation(payload.externalItemId)
      && isIntegerString(customerInputs.orderItemId)
    ) {
      return { canonicalExternalItemId: String(customerInputs.orderItemId) };
    }

    mismatches.push({
      field: 'orderItemId',
      expected: String(payload.externalItemId),
      actual: String(customerInputs.orderItemId),
    });
  }

  if (mismatches.length === 0) return null;

  return {
    message: `Customization JSON mismatch: ${mismatches.map((entry) => `${entry.field} expected ${entry.expected} got ${entry.actual}`).join('; ')}`,
    details: { payloadId: processResult.payloadId || null, mismatches },
  };
}

function getCustomizationAsin(processResult) {
  const asin = getCustomerInputs(processResult) && getCustomerInputs(processResult).asin;
  return asin ? String(asin).trim() : '';
}

async function createFailureIssue(payload, error) {
  await issueRepository.create({
    source: externalOrderImportSources.MANUAL_EXCEL,
    severity: externalOrderImportIssueSeverities.ERROR,
    importJobId: payload.importJobId,
    rawRecordId: payload.rawRecordId,
    externalOrderId: payload.externalOrderId,
    externalItemId: payload.externalItemId,
    issueType: externalOrderImportIssueTypes.CUSTOMIZATION_CREATE_FAILED,
    errorCode: error.code || externalOrderImportIssueTypes.CUSTOMIZATION_CREATE_FAILED,
    errorMessage: getErrorMessage(error),
    details: { orderId: payload.orderId, orderItemId: payload.orderItemId },
  });
}

async function updatePayloadRawRecords(payload, patch) {
  await Promise.all(getPayloadRawRecordIds(payload).map((rawRecordId) => (
    rawRecordRepository.updatePostImportResult(rawRecordId, patch)
  )));
}

async function handleExtractedCustomization(payload, extractResult) {
  const mismatch = getCustomizationMismatch(payload, extractResult);
  if (mismatch?.canonicalExternalItemId) {
    await orderPublic.updateItemExternalItemId(payload.orderItemId, mismatch.canonicalExternalItemId);
    payload.externalItemId = mismatch.canonicalExternalItemId;
  } else if (mismatch) {
    if (mismatch.details.payloadId) {
      await customizationPublic.markNeedsReview(mismatch.details.payloadId, mismatch.message);
    }
    await issueRepository.create({
      source: externalOrderImportSources.MANUAL_EXCEL,
      severity: externalOrderImportIssueSeverities.ERROR,
      importJobId: payload.importJobId,
      rawRecordId: payload.rawRecordId,
      externalOrderId: payload.externalOrderId,
      externalItemId: payload.externalItemId,
      issueType: externalOrderImportIssueTypes.CUSTOMIZATION_MISMATCH,
      errorCode: externalOrderImportIssueTypes.CUSTOMIZATION_MISMATCH,
      errorMessage: mismatch.message,
      details: mismatch.details,
    });
    return false;
  }
  const customizationAsin = getCustomizationAsin(extractResult);
  if (customizationAsin && !payload.asin && typeof orderPublic.updateItemAsin === 'function') {
    await orderPublic.updateItemAsin(payload.orderItemId, customizationAsin);
    payload.asin = customizationAsin;
  }

  return true;
}

async function syncCustomizationListing(orderItemId, extractResult, resumingExtraction, inline) {
  const productImageUrl = getCustomerInputs(extractResult)?.listingPreviewImageUrl;
  const item = await orderPublic.findItemById(orderItemId);
  if (!item?.shopId || !item.salesChannelCode || !item.marketplaceCode || !item.sku || !item.title) return;
  const asin = String(item.asin || '').trim().toUpperCase();
  const syncMainImage = item.salesChannelCode === 'AMAZON' && item.marketplaceCode === 'US'
    && /^[A-Z0-9]{10}$/.test(asin) && item.quantity > 0;
  if (!syncMainImage && !productImageUrl) return;

  const listing = await catalogPublic.findOrCreateDraftListingForOrderItem({
    shopId: item.shopId,
    salesChannelCode: item.salesChannelCode,
    marketplaceCode: item.marketplaceCode,
    asin: item.asin,
    sku: item.sku,
    title: item.title,
    currency: item.price?.currency || item.currency,
    productImageUrl,
  }, { system: true, source: 'AMAZON_CUSTOMIZATION_PREVIEW' });
  const listingId = listing?._id || listing?.id;
  if (!listingId) return;

  if (resumingExtraction || String(item.listingId || '') !== String(listingId)) {
    if (!await orderPublic.updateItemListingId(orderItemId, listingId)) return;
  }
  // Standalone jobs can retry image work. Inline imports must still reach mapping.
  function onImageError(error) {
    if (!inline) throw error;
    logger.warn('Inline listing image sync failed', { orderItemId, listingId, code: error.code });
  }
  if (syncMainImage && !listing.previewImageUrl && listing.imageSync?.source !== 'MANUAL') {
    await listingImageSync.enqueueSoldListingImage({ shopId: item.shopId, listingId, asin }).catch(onImageError);
  }
  const displayImageUrl = catalogPublic.resolveListingDisplayImage(listing)
    || (listing.imageSync?.source !== 'MANUAL' && productImageUrl);
  if (displayImageUrl) {
    await orderPublic.syncOrderWorkbenchListingImage(listingId, displayImageUrl).catch(onImageError);
  }
}

async function processCustomizationAssets(payload = {}, { isFinalAttempt = false, inline = false } = {}) {
  try {
    const existing = await customizationPublic.getByOrderItem(payload.orderItemId);
    const parsed = existing?.status === 'PARSED' ? existing : await customizationPublic.parseForOrderItem(payload.orderItemId);
    if (inline && parsed?.status !== 'PARSED') throw new Error('Customization requires review before mapping');
    const item = parsed?.status === 'PARSED' ? await orderPublic.findItemById(payload.orderItemId) : null;
    // Asset retries must not move an order back from mapping or production.
    if (parsed?.status === 'PARSED' && item?.status === 'CUSTOMIZATION_PENDING') {
      try {
        await orderPublic.transitionItemStatus(payload.orderItemId, 'CUSTOMIZATION_PARSED', {
          system: true,
          source: 'CUSTOMIZATION_ASSET_WORKER',
        });
      } catch (error) {
        if (!isInvalidStatusTransition(error)) throw error;
        logger.warn('customization_asset_status_transition_skipped', {
          orderItemId: payload.orderItemId,
          error,
        });
      }
    }

    const downloadResult = await customizationPublic.downloadAssetsForOrderItem(payload.orderItemId, {
      retryFailed: inline,
      maxBytes: 50 * 1024 * 1024,
      timeoutMs: 30000,
      idleTimeoutMs: 15000,
      maxRedirects: 3,
    });

    if (inline && downloadResult.failedCount) throw new Error('Customization asset download failed');
    const downloadedZip = downloadResult.assets?.find((asset) => (
      asset.type === 'CUSTOMIZED_URL' && asset.status === 'DOWNLOADED' && (asset.assetId || asset.sourceUrl)
    ));
    const hasInlineDownload = inline && downloadResult.assets?.some((asset) => asset.status === 'DOWNLOADED');
    if ((downloadResult.downloadedCount || 0) > 0 || downloadedZip || hasInlineDownload) {
      const extractionStatus = downloadedZip?.metadata?.zipImageExtractionStatus;
      const resumingExtraction = !inline && Boolean(downloadResult.payload)
        && ['EXTRACTED', 'PARTIAL_FAILED'].includes(extractionStatus);
      let extractResult;
      if (resumingExtraction) {
        extractResult = { payloadId: downloadResult.payloadId, payload: downloadResult.payload };
      } else {
        const inspection = await customizationPublic.inspectDownloadedZipForOrderItem(payload.orderItemId, {
          maxEntries: 50,
          maxTotalUncompressedBytes: 100 * 1024 * 1024,
          maxSingleEntryUncompressedBytes: 50 * 1024 * 1024,
        });
        if (inline && inspection?.zipInspectionStatus === 'FAILED') throw new Error('Customization ZIP inspection failed');
        extractResult = await customizationPublic.extractZipImagesForOrderItem(payload.orderItemId, {
          maxImages: 10,
          maxSingleImageBytes: 50 * 1024 * 1024,
          maxTotalImageBytes: 100 * 1024 * 1024,
        });
      }
      if (await handleExtractedCustomization(payload, extractResult)) {
        await syncCustomizationListing(payload.orderItemId, extractResult, resumingExtraction, inline);
      }
      if (inline && extractResult?.failedCount) throw new Error('Customization ZIP extraction failed');
    }

    if (!inline) await postImportMappingQueue.enqueuePostImportMappingJob(payload);
    return { skipped: false, downloadedCount: downloadResult.downloadedCount || 0 };
  } catch (error) {
    if (inline) throw error;
    await updatePayloadRawRecords(payload, {
      postImportErrorCode: error.code || externalOrderImportIssueTypes.CUSTOMIZATION_CREATE_FAILED,
      postImportErrorMessage: getErrorMessage(error),
    });
    if (isFinalAttempt) await createFailureIssue(payload, error);
    throw error;
  }
}

module.exports = { processCustomizationAssets };
