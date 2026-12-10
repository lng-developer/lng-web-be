jest.mock(
  "../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository",
  () => ({
    claimPostImportRecords: jest.fn(),
    findPostImportStepRecords: jest.fn(),
    checkpointPostImportStep: jest.fn(),
    updatePostImportResultForLease: jest.fn(),
    listAllByJob: jest.fn(),
    hasUnfinishedPostImportRecords: jest.fn(),
  }),
);

jest.mock(
  "../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository",
  () => ({
    create: jest.fn(),
  }),
);

jest.mock("../../../../src/modules/mapping/public", () => ({
  recheckFulfillmentPlan: jest.fn(),
}));
jest.mock("../../../../src/modules/order/public", () => ({
  findItemsByIds: jest.fn(),
  findItemById: jest.fn(),
  findById: jest.fn(),
  validateAddress: jest.fn(),
}));

jest.mock("../../../../src/modules/customization/public", () => ({
  createPendingPayload: jest.fn(),
  getByOrderItem: jest.fn(),
}));
jest.mock("../../../../src/modules/integration/externalOrderImport/services/customizationAssetProcessor.service", () => ({
  processCustomizationAssets: jest.fn(),
}));
jest.mock("../../../../src/modules/production/public", () => ({
  createOrRecheckTaskForOrderItem: jest.fn(),
}));

jest.mock("../../../../src/modules/integration/listingImageSync/public", () => ({
  enqueueImportedOrderImages: jest.fn(),
}));

jest.mock("../../../../src/modules/design/public", () => ({
  createPsdTemplateTask: jest.fn().mockResolvedValue({ created: true }),
}));

jest.mock("../../../../src/modules/catalog/public", () => ({
  getListingById: jest.fn().mockResolvedValue(null),
  getListingVariantById: jest.fn().mockResolvedValue(null),
}));

const rawRecordRepository = require("../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository");
const issueRepository = require("../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository");
const mappingPublic = require("../../../../src/modules/mapping/public");
const orderPublic = require("../../../../src/modules/order/public");
const productionPublic = require("../../../../src/modules/production/public");
const listingImageSync = require("../../../../src/modules/integration/listingImageSync/public");
const designPublic = require("../../../../src/modules/design/public");
const catalogPublic = require("../../../../src/modules/catalog/public");
const {
  processPostImportMappingJob,
} = require("../../../../src/modules/integration/externalOrderImport/workers/postImportMapping.worker");

describe("postImportMapping.worker", () => {
  const payload = {
    importJobId: "660000000000000000000601",
    rawRecordId: "660000000000000000000501",
    rawRecordIds: ["660000000000000000000501", "660000000000000000000502"],
    orderId: "660000000000000000000301",
    orderItemId: "660000000000000000000401",
    externalOrderId: "113-1",
    externalItemId: "ITEM-1",
    asin: "B012345678",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    orderPublic.findItemsByIds.mockResolvedValue([]);
    orderPublic.findItemById.mockResolvedValue({
      _id: payload.orderItemId,
      orderId: payload.orderId,
      status: "NEW",
    });
    orderPublic.findById.mockResolvedValue({
      _id: payload.orderId,
      status: "OPEN",
      paymentStatus: "PAID",
    });
    rawRecordRepository.claimPostImportRecords.mockResolvedValue(true);
    rawRecordRepository.updatePostImportResultForLease.mockResolvedValue({});
    rawRecordRepository.listAllByJob.mockResolvedValue([]);
    rawRecordRepository.hasUnfinishedPostImportRecords.mockResolvedValue(false);
    issueRepository.create.mockResolvedValue({});
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({
      status: "BLOCKED",
    });
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({
      id: "660000000000000000000701",
    });
    listingImageSync.enqueueImportedOrderImages.mockResolvedValue(null);
  });

  test("gates mapping on address readiness and resumes from the persisted mapping step", async () => {
    let step = "ADDRESS";
    rawRecordRepository.findPostImportStepRecords.mockImplementation(async () => [{
      _id: payload.rawRecordId, source: "AMAZON_EXTENSION_REPORT", postImportStep: step, postImportStatus: "PROCESSING",
    }]);
    rawRecordRepository.checkpointPostImportStep.mockImplementation(async (_ids, _lease, next) => { step = next; });
    const order = { _id: payload.orderId, shippingAddress: { countryCode: "US" } };
    orderPublic.findById.mockResolvedValue(order);
    orderPublic.validateAddress.mockResolvedValue({ ...order, addressValidationStatus: "INVALID" });
    const deferred = { ...payload, deferred: true };

    await expect(processPostImportMappingJob({ data: deferred })).rejects.toThrow("requires review");
    expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    expect(step).toBe("ADDRESS");

    orderPublic.findById.mockResolvedValue({ ...order, addressValidationStatus: "OVERRIDDEN" });
    mappingPublic.recheckFulfillmentPlan.mockRejectedValueOnce(new Error("mapping unavailable"));
    await expect(processPostImportMappingJob({ data: deferred })).rejects.toThrow("mapping unavailable");
    expect(step).toBe("MAPPING");
    orderPublic.validateAddress.mockClear();

    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "READY" });
    await processPostImportMappingJob({ data: deferred });
    expect(orderPublic.validateAddress).not.toHaveBeenCalled();
    expect(step).toBe("PRODUCTION");
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledTimes(1);
  });

  test("retries failed customization assets without recreating the payload or running mapping early", async () => {
    const customization = require("../../../../src/modules/customization/public");
    const assets = require("../../../../src/modules/integration/externalOrderImport/services/customizationAssetProcessor.service");
    const deferred = { ...payload, deferred: true };
    let step = "ADDRESS";
    rawRecordRepository.findPostImportStepRecords.mockImplementation(async () => [{
      _id: payload.rawRecordId, source: "AMAZON_EXTENSION_REPORT", postImportStep: step, postImportStatus: "PROCESSING",
    }]);
    rawRecordRepository.checkpointPostImportStep.mockImplementation(async (_ids, _lease, next) => { step = next; });
    orderPublic.findById.mockResolvedValue({ _id: payload.orderId, shippingAddress: { countryCode: "US" }, addressValidationStatus: "VALID" });
    orderPublic.findItemById.mockResolvedValue({ customizationRawSummary: { hasCustomization: true } });
    assets.processCustomizationAssets.mockRejectedValueOnce(new Error("asset download failed"));
    await expect(processPostImportMappingJob({ data: deferred, opts: { attempts: 3 } })).rejects.toThrow("asset download failed");
    expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    expect(rawRecordRepository.updatePostImportResultForLease).toHaveBeenLastCalledWith(
      payload.rawRecordId, expect.any(String), expect.objectContaining({ postImportStatus: "QUEUED" }),
    );
    expect(step).toBe("ASSETS");

    customization.getByOrderItem.mockResolvedValue({ status: "PARSED" });
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "READY" });
    await processPostImportMappingJob({ data: deferred });
    expect(customization.createPendingPayload).toHaveBeenCalledTimes(1);
    expect(assets.processCustomizationAssets).toHaveBeenCalledTimes(2);
    expect(mappingPublic.recheckFulfillmentPlan).toHaveBeenCalledTimes(1);
  });

  test("runs mapping recheck and marks all raw records completed", async () => {
    await processPostImportMappingJob({ data: payload });

    expect(rawRecordRepository.claimPostImportRecords).toHaveBeenCalledWith(
      payload.rawRecordIds,
      expect.any(String),
      expect.objectContaining({ leaseMs: expect.any(Number) }),
    );
    expect(mappingPublic.recheckFulfillmentPlan).toHaveBeenCalledWith(
      payload.orderItemId,
      {
        createDraftListing: true,
      },
      {
        system: true,
        source: "EXTERNAL_ORDER_IMPORT",
      },
    );
    expect(
      rawRecordRepository.updatePostImportResultForLease,
    ).toHaveBeenCalledWith(
      "660000000000000000000501",
      expect.any(String),
      expect.objectContaining({
        postImportStatus: "COMPLETED",
        postImportErrorCode: null,
      }),
    );
    expect(issueRepository.create).not.toHaveBeenCalled();
  });

  test('does not load the entire import on each unfinished image-sync eligibility check', async () => {
    const { enqueueImagesWhenImportJobIsReady } = require('../../../../src/modules/integration/externalOrderImport/services/postImportMappingProcessor.service');
    rawRecordRepository.hasUnfinishedPostImportRecords.mockResolvedValue(true);
    for (let i = 0; i < 20; i += 1) {
      await enqueueImagesWhenImportJobIsReady(payload.importJobId, 'shop');
    }
    expect(rawRecordRepository.hasUnfinishedPostImportRecords).toHaveBeenCalledTimes(20);
    expect(rawRecordRepository.listAllByJob).not.toHaveBeenCalled();
    expect(listingImageSync.enqueueImportedOrderImages).not.toHaveBeenCalled();
  });

  test("auto-requests PSD when an Amazon mapping plan has no PSD", async () => {
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({
      status: "BLOCKED",
      salesChannelCode: "AMAZON",
      listingId: "660000000000000000000801",
    });
    catalogPublic.getListingById.mockResolvedValue({
      _id: "660000000000000000000801",
      asin: "B012345678",
      defaultPsdTemplateAssetId: null,
    });
    designPublic.createPsdTemplateTask.mockResolvedValue({ created: true });

    await processPostImportMappingJob({ data: payload });

    expect(designPublic.createPsdTemplateTask).toHaveBeenCalledWith(
      expect.objectContaining({
        listingId: "660000000000000000000801",
        orderId: payload.orderId,
        orderItemId: payload.orderItemId,
        priority: "NORMAL",
      }),
      { system: true, source: "AMAZON_ORDER_IMPORT" },
    );
  });

  test("marks failed and creates import issue when mapping throws", async () => {
    mappingPublic.recheckFulfillmentPlan.mockRejectedValue(
      new Error("mapping down"),
    );

    await expect(
      processPostImportMappingJob({ data: payload }),
    ).rejects.toThrow("mapping down");

    expect(
      rawRecordRepository.updatePostImportResultForLease,
    ).toHaveBeenCalledWith(
      "660000000000000000000501",
      expect.any(String),
      expect.objectContaining({
        postImportStatus: "FAILED",
        postImportErrorCode: "MAPPING_RECHECK_FAILED",
        postImportErrorMessage: "mapping down",
      }),
    );
    expect(issueRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        importJobId: payload.importJobId,
        rawRecordId: payload.rawRecordId,
        externalOrderId: payload.externalOrderId,
        externalItemId: payload.externalItemId,
        issueType: "MAPPING_RECHECK_FAILED",
        errorMessage: "mapping down",
      }),
    );
  });

  test("creates a production task after a ready mapping recheck", async () => {
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "READY" });

    await processPostImportMappingJob({ data: payload });

    expect(
      productionPublic.createOrRecheckTaskForOrderItem,
    ).toHaveBeenCalledWith(
      payload.orderItemId,
      expect.objectContaining({
        system: true,
        source: "EXTERNAL_ORDER_IMPORT",
      }),
    );
  });

  test("queues one deduplicated ASIN batch only after the import job has finished post-import mapping", async () => {
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "BLOCKED", shopId: "660000000000000000000201" });
    rawRecordRepository.listAllByJob.mockResolvedValue([
      { importStatus: "IMPORTED", postImportStatus: "COMPLETED", asin: "B012345678" },
      { importStatus: "IMPORTED", postImportStatus: "COMPLETED", asin: "b098765432" },
      { importStatus: "IMPORTED", postImportStatus: "COMPLETED", asin: "B012345678" },
    ]);

    await processPostImportMappingJob({ data: payload });

    expect(listingImageSync.enqueueImportedOrderImages).toHaveBeenCalledWith({
      shopId: "660000000000000000000201",
      asins: ["B012345678", "B098765432"],
    });
    expect(rawRecordRepository.updatePostImportResultForLease).toHaveBeenCalledWith(
      payload.rawRecordId,
      expect.any(String),
      expect.objectContaining({ postImportStatus: "COMPLETED" }),
    );
  });

  test.each(["B0HQJ6F2KL", null])("uses resolved item ASINs with another raw ASIN %s and deduplicates the batch", async (rawAsin) => {
    const shopId = "660000000000000000000201";
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "BLOCKED", shopId });
    rawRecordRepository.listAllByJob.mockResolvedValue([
      { postImportStatus: "COMPLETED", asin: null, orderItemId: payload.orderItemId },
      { postImportStatus: "COMPLETED", asin: "  ", orderItemId: payload.orderItemId },
      { postImportStatus: "COMPLETED", asin: rawAsin },
      { postImportStatus: "SKIPPED", asin: null, orderItemId: "missing-item" },
    ]);
    orderPublic.findItemsByIds.mockResolvedValue([
      { _id: payload.orderItemId, shopId, salesChannelCode: "AMAZON", asin: "b0hqj6f2kl" },
    ]);
    await processPostImportMappingJob({ data: payload });
    expect(orderPublic.findItemsByIds).toHaveBeenCalledTimes(1);
    expect(orderPublic.findItemsByIds).toHaveBeenCalledWith([payload.orderItemId, "missing-item"]);
    expect(listingImageSync.enqueueImportedOrderImages).toHaveBeenCalledTimes(1);
    expect(listingImageSync.enqueueImportedOrderImages).toHaveBeenCalledWith({ shopId, asins: ["B0HQJ6F2KL"] });
  });

  test("does not enqueue fallback ASINs from another shop or Etsy", async () => {
    const shopId = "660000000000000000000201";
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "BLOCKED", shopId });
    rawRecordRepository.listAllByJob.mockResolvedValue([
      { postImportStatus: "COMPLETED", orderItemId: "foreign" },
      { postImportStatus: "COMPLETED", orderItemId: "etsy" },
    ]);
    orderPublic.findItemsByIds.mockResolvedValue([
      { _id: "foreign", shopId: "other", salesChannelCode: "AMAZON", asin: "B0HQJ6F2KL" },
      { _id: "etsy", shopId, salesChannelCode: "ETSY", asin: "B0HQJ6F2KL" },
    ]);
    await processPostImportMappingJob({ data: payload });
    expect(listingImageSync.enqueueImportedOrderImages).not.toHaveBeenCalled();
  });

  test("does not queue images while another imported record is still pending", async () => {
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({ status: "BLOCKED", shopId: "660000000000000000000201" });
    rawRecordRepository.listAllByJob.mockResolvedValue([
      { importStatus: "IMPORTED", postImportStatus: "COMPLETED", asin: "B012345678" },
      { importStatus: "IMPORTED", postImportStatus: "QUEUED", asin: "B098765432" },
    ]);

    await processPostImportMappingJob({ data: payload });

    expect(listingImageSync.enqueueImportedOrderImages).not.toHaveBeenCalled();
  });

  test("skips mapping when another worker already owns the lease", async () => {
    rawRecordRepository.claimPostImportRecords.mockResolvedValue(false);

    await processPostImportMappingJob({ data: payload });

    expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    expect(
      rawRecordRepository.updatePostImportResultForLease,
    ).not.toHaveBeenCalled();
  });

  test("skips auto-requesting PSD when Amazon listing lacks a valid ASIN", async () => {
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({
      status: "BLOCKED",
      salesChannelCode: "AMAZON",
      listingId: "660000000000000000000801",
    });
    catalogPublic.getListingById.mockResolvedValue({
      _id: "660000000000000000000801",
      asin: null,
      sku: "CUSTOM-BLANK-SKU",
      defaultPsdTemplateAssetId: null,
    });

    await processPostImportMappingJob({ data: payload });

    expect(designPublic.createPsdTemplateTask).not.toHaveBeenCalled();
  });

  test("skips mapping and marks raw records SKIPPED when order item is cancelled", async () => {
    orderPublic.findItemById.mockResolvedValue({
      _id: payload.orderItemId,
      orderId: payload.orderId,
      shopId: "660000000000000000000201",
      status: "CANCELLED",
    });

    await processPostImportMappingJob({ data: payload });

    expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    expect(designPublic.createPsdTemplateTask).not.toHaveBeenCalled();
    expect(
      productionPublic.createOrRecheckTaskForOrderItem,
    ).not.toHaveBeenCalled();
    expect(
      rawRecordRepository.updatePostImportResultForLease,
    ).toHaveBeenCalledWith(
      "660000000000000000000501",
      expect.any(String),
      expect.objectContaining({ postImportStatus: "SKIPPED" }),
    );
  });
});
