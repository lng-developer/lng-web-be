const { randomUUID } = require("crypto");
const mappingPublic = require("../../../mapping/public");
const orderPublic = require("../../../order/public");
const customizationPublic = require("../../../customization/public");
const { withDistributedLock } = require("../../../../shared/utils/distributedLock");
const productionPublic = require("../../../production/public");
const listingImageSync = require("../../listingImageSync/public");
const logger = require("../../../../shared/utils/logger");
const rawRecordRepository = require("../repositories/externalOrderRawRecord.repository");
const issueRepository = require("../repositories/externalOrderImportIssue.repository");
const {
  externalOrderPostImportStatuses,
} = require("../constants/externalOrderImportStatuses");
const {
  externalOrderImportSources,
} = require("../constants/externalOrderImportSources");
const {
  externalOrderImportIssueSeverities,
  externalOrderImportIssueTypes,
} = require("../constants/externalOrderImportIssueTypes");

const addressChecks = new Map();
const LEASE_MS = 5 * 60 * 1000;
const TERMINAL_ITEM_STATUSES = new Set(["CANCELLED", "REFUNDED", "FAILED"]);
const TERMINAL_ORDER_STATUSES = new Set(["CANCELLED", "REFUNDED"]);
const CANCELLED_EXTERNAL_STATUSES = new Set([
  "CANCELLED",
  "CANCELED",
  "REFUNDED",
]);

function isCancelledExternalStatus(value) {
  return CANCELLED_EXTERNAL_STATUSES.has(
    String(value || "")
      .trim()
      .toUpperCase(),
  );
}

function isTerminalOrderOrItem(order, item) {
  const itemStatus = String(item?.status || "")
    .trim()
    .toUpperCase();
  if (TERMINAL_ITEM_STATUSES.has(itemStatus)) return true;

  const orderStatus = String(order?.status || "")
    .trim()
    .toUpperCase();
  if (TERMINAL_ORDER_STATUSES.has(orderStatus)) return true;

  const paymentStatus = String(order?.paymentStatus || "")
    .trim()
    .toUpperCase();
  if (paymentStatus === "REFUNDED") return true;

  if (
    isCancelledExternalStatus(item?.externalStatus) ||
    isCancelledExternalStatus(order?.externalStatus)
  ) {
    return true;
  }

  return false;
}

function getErrorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function getPayloadRawRecordIds(payload) {
  return (
    payload.rawRecordIds && payload.rawRecordIds.length
      ? payload.rawRecordIds
      : [payload.rawRecordId]
  ).filter(Boolean);
}

async function updatePayloadRawRecords(payload, leaseToken, patch) {
  await Promise.all(
    getPayloadRawRecordIds(payload).map((rawRecordId) =>
      rawRecordRepository.updatePostImportResultForLease(
        rawRecordId,
        leaseToken,
        patch,
      ),
    ),
  );
}

function issueTypeForStep(step) {
  if (step === "ADDRESS") return externalOrderImportIssueTypes.ADDRESS_VALIDATION_FAILED;
  if (step === "CUSTOMIZATION" || step === "ASSETS") return externalOrderImportIssueTypes.CUSTOMIZATION_CREATE_FAILED;
  return externalOrderImportIssueTypes.MAPPING_RECHECK_FAILED;
}

async function createFailureIssue(payload, error, step) {
  const issueType = issueTypeForStep(step);
  await issueRepository.create({
    source: payload.importSource || externalOrderImportSources.MANUAL_EXCEL,
    severity: externalOrderImportIssueSeverities.ERROR,
    importJobId: payload.importJobId,
    rawRecordId: payload.rawRecordId,
    externalOrderId: payload.externalOrderId,
    externalItemId: payload.externalItemId,
    issueType,
    errorCode: error.code || issueType,
    errorMessage: getErrorMessage(error),
    details: { orderId: payload.orderId, orderItemId: payload.orderItemId },
  });
}

async function enqueueImagesWhenImportJobIsReady(importJobId, shopId) {
  if (!importJobId || !shopId) return;

  try {
    if (await rawRecordRepository.hasUnfinishedPostImportRecords(importJobId)) return;
    const rawRecords = await rawRecordRepository.listAllByJob(importJobId, {
      importStatus: "IMPORTED",
    });
    if (!rawRecords.length || rawRecords.some((record) => ![
      externalOrderPostImportStatuses.COMPLETED,
      externalOrderPostImportStatuses.SKIPPED,
    ].includes(record.postImportStatus))) return;

    const missingAsinItemIds = [...new Set(rawRecords
      .filter((record) => !String(record.asin || "").trim() && record.orderItemId)
      .map((record) => String(record.orderItemId)))];
    const resolvedItems = missingAsinItemIds.length
      ? await orderPublic.findItemsByIds(missingAsinItemIds) : [];
    const resolvedAsins = new Map(resolvedItems
      .filter((item) => String(item.shopId) === String(shopId) && item.salesChannelCode === "AMAZON")
      .map((item) => [String(item._id), item.asin]));
    const asins = [...new Set(rawRecords
      .map((record) => (String(record.asin || "").trim()
        || String(resolvedAsins.get(String(record.orderItemId)) || "").trim()).toUpperCase())
      .filter(Boolean))];
    if (asins.length) {
      const BATCH_SIZE = 25;
      for (let i = 0; i < asins.length; i += BATCH_SIZE) {
        await listingImageSync.enqueueImportedOrderImages({
          shopId,
          asins: asins.slice(i, i + BATCH_SIZE),
        });
      }
    }
  } catch (error) {
    logger.warn("listing_image_sync_enqueue_failed", { importJobId, shopId, error });
  }
}

async function autoRequestPsdForFulfillmentPlan(result, payload) {
  if (result?.salesChannelCode !== "AMAZON") return;
  const listingId = result.listingId
    ? String(result.listingId)
    : (result.listing ? String(result.listing._id || result.listing.id || "") : null);
  const listingVariantId = result.listingVariantId ? String(result.listingVariantId) : null;
  if (!listingId) return;

  try {
    const catalogPublic = require("../../../catalog/public");
    const listing =
      typeof catalogPublic.getListingById === "function"
        ? await catalogPublic.getListingById(listingId)
        : null;
    if (!listing || !/^[A-Z0-9]{10}$/i.test(String(listing.asin || "").trim())) {
      return;
    }

    const designPublic = require("../../../design/public");
    if (typeof designPublic.createPsdTemplateTask !== "function") return;

    if (listingVariantId) {
      const variant = await catalogPublic.getListingVariantById(listingVariantId);
      if (variant?.psdReadiness?.status === "MISSING") {
        await designPublic.createPsdTemplateTask({
          listingId,
          listingVariantId,
          orderId: payload.orderId ? String(payload.orderId) : null,
          orderItemId: payload.orderItemId ? String(payload.orderItemId) : null,
          note: "Auto-requested from Amazon post-import mapping",
          priority: "NORMAL",
        }, { system: true, source: "AMAZON_ORDER_IMPORT" });
        return;
      }
    }

    if (!listing.defaultPsdTemplateAssetId) {
      await designPublic.createPsdTemplateTask({
        listingId,
        orderId: payload.orderId ? String(payload.orderId) : null,
        orderItemId: payload.orderItemId ? String(payload.orderItemId) : null,
        note: "Auto-requested from Amazon post-import mapping",
        priority: "NORMAL",
      }, { system: true, source: "AMAZON_ORDER_IMPORT" });
    }
  } catch (error) {
    logger.info("Auto PSD request skipped or already exists for Amazon fulfillment plan", {
      orderItemId: payload.orderItemId,
      listingId,
      listingVariantId,
      error: error.message,
    });
  }
}

async function requireReadyAddress(order) {
  if (!order?.shippingAddress?.countryCode) throw new Error("Shipping country is required before mapping");
  if (order.shippingAddress.countryCode !== "US") return;
  const ready = (current) => ["VALID", "OVERRIDDEN"].includes(current?.addressValidationStatus);
  if (ready(order)) return;
  const orderId = order._id || order.id;
  const key = String(orderId);
  if (!addressChecks.has(key)) {
    addressChecks.set(key, withDistributedLock(`post-import-address:${key}`, async () => {
      const current = await orderPublic.findById(orderId);
      return ready(current) ? current : orderPublic.validateAddress(orderId);
    }).finally(() => addressChecks.delete(key)));
  }
  const checked = await addressChecks.get(key);
  if (!checked) throw new Error("Address verification is in progress");
  if (!ready(checked)) throw new Error("Shipping address requires review before mapping");
}

async function processPostImportMapping(
  payload = {},
  { isFinalAttempt = false } = {},
) {
  let step;
  if (payload.deferred) {
    const records = await rawRecordRepository.findPostImportStepRecords(payload.importJobId, payload.orderItemId);
    const pending = records.filter((record) => !["COMPLETED", "SKIPPED"].includes(record.postImportStatus));
    if (!pending.length) return { skipped: true };
    payload = { ...payload, rawRecordIds: pending.map((record) => record._id), importSource: pending[0].source };
  }
  const leaseToken = randomUUID();
  const claimed = await rawRecordRepository.claimPostImportRecords(
    getPayloadRawRecordIds(payload),
    leaseToken,
    { leaseMs: LEASE_MS },
  );
  if (!claimed) return { skipped: true };

  try {
    const item =
      payload.orderItemId && typeof orderPublic.findItemById === "function"
        ? await orderPublic.findItemById(payload.orderItemId)
        : null;
    const targetOrderId = payload.orderId || item?.orderId || null;
    const order =
      targetOrderId && typeof orderPublic.findById === "function"
        ? await orderPublic.findById(targetOrderId)
        : null;

    const skipTerminal = async () => {
      await updatePayloadRawRecords(payload, leaseToken, {
        postImportStatus: externalOrderPostImportStatuses.SKIPPED,
        postImportFinishedAt: new Date(),
        postImportErrorCode: null,
        postImportErrorMessage: null,
      });
      await enqueueImagesWhenImportJobIsReady(
        payload.importJobId,
        order?.shopId || item?.shopId || null,
      );
      return { skipped: true, reason: "ORDER_TERMINAL" };
    };
    if (isTerminalOrderOrItem(order, item)) return await skipTerminal();

    const checkpoint = async (next) => {
      await rawRecordRepository.checkpointPostImportStep(getPayloadRawRecordIds(payload), leaseToken, next);
      step = next;
    };

    if (payload.deferred) {
      const records = await rawRecordRepository.findPostImportStepRecords(payload.importJobId, payload.orderItemId);
      const steps = ["ADDRESS", "CUSTOMIZATION", "ASSETS", "MAPPING", "PRODUCTION"];
      step = steps.find((entry) => records.some((record) => record.postImportStatus === "PROCESSING" && record.postImportStep === entry));
      if (!step) throw new Error("Post-import step is missing");
      if (!item || !order) throw new Error("Imported order or item was not found");
      const hasCustomization = item.customizationRawSummary?.hasCustomization;
      const prepareCustomization = async () => {
        if (step === "ADDRESS" && hasCustomization) await checkpoint("CUSTOMIZATION");
        if (step === "CUSTOMIZATION") {
          await customizationPublic.createPendingPayload({
            orderItemId: payload.orderItemId,
            orderId: targetOrderId,
            shopId: item.shopId,
            source: payload.importSource,
            rawRecordId: payload.rawRecordId,
            rawCustomization: item.customizationRawSummary,
          });
          await checkpoint("ASSETS");
        }
        if (step === "ASSETS") {
          await require("./customizationAssetProcessor.service").processCustomizationAssets(payload, { inline: true });
          await checkpoint("MAPPING");
        }
      };

      if (step !== "PRODUCTION") {
        // Wait for both branches before releasing the lease, even if one fails.
        const [address, customization] = await Promise.allSettled([
          requireReadyAddress(order),
          prepareCustomization(),
        ]);
        if (customization.status === "rejected") throw customization.reason;
        if (address.status === "rejected") {
          // Preserve the persisted customization checkpoint; report the address failure.
          step = "ADDRESS";
          throw address.reason;
        }
        if (step === "ADDRESS") await checkpoint("MAPPING");
        if (hasCustomization) {
          const current = await customizationPublic.getByOrderItem(payload.orderItemId);
          if (current?.status !== "PARSED") throw new Error("Customization requires review before mapping");
        }
      }
      const [currentOrder, currentItem] = await Promise.all([
        orderPublic.findById(targetOrderId),
        orderPublic.findItemById(payload.orderItemId),
      ]);
      if (!currentItem || !currentOrder) throw new Error("Imported order or item was not found");
      if (isTerminalOrderOrItem(currentOrder, currentItem)) return await skipTerminal();
      if (step !== "PRODUCTION") {
        try {
          await requireReadyAddress(currentOrder);
        } catch (error) {
          step = "ADDRESS";
          throw error;
        }
      }
    }

    const result = step === "PRODUCTION" ? null : await mappingPublic.recheckFulfillmentPlan(
      payload.orderItemId,
      { createDraftListing: true },
      {
        system: true,
        source: "EXTERNAL_ORDER_IMPORT",
      },
    );
    await autoRequestPsdForFulfillmentPlan(result, payload);
    if (payload.deferred && result?.status === "BLOCKED") {
      await updatePayloadRawRecords(payload, leaseToken, {
        postImportStatus: externalOrderPostImportStatuses.FAILED,
        postImportFinishedAt: new Date(),
        postImportErrorCode: "MAPPING_REVIEW_REQUIRED",
        postImportErrorMessage: (result.blockingReasons || []).join(", ") || "Mapping requires review",
      });
      return { skipped: false, result };
    }
    if (result?.status === "READY" || step === "PRODUCTION") {
      if (payload.deferred && step !== "PRODUCTION") await checkpoint("PRODUCTION");
      await productionPublic.createOrRecheckTaskForOrderItem(
        payload.orderItemId,
        {
          system: true,
          source: "EXTERNAL_ORDER_IMPORT",
        },
      );
    }
    await updatePayloadRawRecords(payload, leaseToken, {
      postImportStatus: externalOrderPostImportStatuses.COMPLETED,
      postImportFinishedAt: new Date(),
      postImportErrorCode: null,
      postImportErrorMessage: null,
    });
    await enqueueImagesWhenImportJobIsReady(payload.importJobId, result?.shopId || order?.shopId);
    return { skipped: false, result };
  } catch (error) {
    const retrying = payload.deferred && !isFinalAttempt;
    await updatePayloadRawRecords(payload, leaseToken, {
      postImportStatus: retrying ? externalOrderPostImportStatuses.QUEUED : externalOrderPostImportStatuses.FAILED,
      ...(retrying ? { postImportQueuedAt: new Date() } : {}),
      postImportFinishedAt: retrying ? null : new Date(),
      postImportErrorCode: error.code || issueTypeForStep(step),
      postImportErrorMessage: getErrorMessage(error),
    });
    if (isFinalAttempt) await createFailureIssue(payload, error, step);
    throw error;
  }
}

module.exports = {
  LEASE_MS,
  enqueueImagesWhenImportJobIsReady,
  processPostImportMapping,
};
