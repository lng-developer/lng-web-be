jest.mock(
  "../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository",
  () => ({
    claimPostImportRecords: jest.fn(),
    findPostImportStepRecords: jest.fn(),
    checkpointPostImportStep: jest.fn(),
    updatePostImportResultForLease: jest.fn(),
    listAllByJob: jest.fn(),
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
  findItemById: jest.fn(),
  findById: jest.fn(),
  validateAddress: jest.fn(),
  ensureOpenOrderCase: jest.fn(),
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
    issueRepository.create.mockResolvedValue({});
    mappingPublic.recheckFulfillmentPlan.mockResolvedValue({
      status: "BLOCKED",
    });
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({
      id: "660000000000000000000701",
    });
  });

  describe("address validation failures", () => {
    const order = {
      _id: payload.orderId, status: "PROCESSING", shippingAddress: { countryCode: "US" },
      addressValidationStatus: "NOT_CHECKED",
    };
    const failure = Object.assign(new Error("Smarty returned HTTP 402"), { code: "SMARTY_REQUEST_FAILED" });
    const job = { data: { ...payload, deferred: true }, opts: { attempts: 3 }, attemptsMade: 2 };

    beforeEach(() => {
      rawRecordRepository.findPostImportStepRecords.mockResolvedValue([{
        _id: payload.rawRecordId, source: "AMAZON_EXTENSION_REPORT",
        postImportStep: "MAPPING", postImportStatus: "PROCESSING",
      }]);
      orderPublic.findById.mockResolvedValue(order);
      orderPublic.validateAddress.mockRejectedValue(failure);
    });

    test("keeps retries quiet, then opens a high-priority case and retains the import issue", async () => {
      await expect(processPostImportMappingJob({ ...job, attemptsMade: 1 })).rejects.toBe(failure);
      expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
      expect(issueRepository.create).not.toHaveBeenCalled();

      await expect(processPostImportMappingJob(job)).rejects.toBe(failure);
      expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith({
        orderId: payload.orderId, caseType: "ADDRESS", severity: "HIGH",
        title: "Address validation failed", description: failure.message,
      }, { system: true });
      expect(issueRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        issueType: "ADDRESS_VALIDATION_FAILED", errorCode: failure.code,
      }));
      expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    });

    test("shares one case when another item is on its last attempt", async () => {
      const results = await Promise.allSettled([0, 2, 2].map((attemptsMade, index) =>
        processPostImportMappingJob({
          ...job, attemptsMade, data: { ...job.data, orderItemId: `item-${index}` },
        })));
      expect(results.map((r) => r.reason)).toEqual([failure, failure, failure]);
      expect(orderPublic.validateAddress).toHaveBeenCalledTimes(1);
      expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledTimes(1);
    });

    test("also handles a failed second check when the address changes during customization", async () => {
      orderPublic.findById.mockResolvedValueOnce({ ...order, addressValidationStatus: "VALID" });
      orderPublic.validateAddress.mockRejectedValueOnce(new Error("internal details"));
      await expect(processPostImportMappingJob(job)).rejects.toThrow("internal details");
      expect(orderPublic.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
        caseType: "ADDRESS", description: "Address verification failed after the final import attempt.",
      }), { system: true });
    });

    test.each([{ addressValidationStatus: "VALID" }, { addressValidationStatus: "OVERRIDDEN" }, { status: "CANCELLED" }])(
      "does not open a stale case when the order changes to %j", async (patch) => {
        orderPublic.validateAddress.mockImplementationOnce(async () => {
          orderPublic.findById.mockResolvedValue({ ...order, ...patch });
          throw failure;
        });
        await expect(processPostImportMappingJob(job)).rejects.toBe(failure);
        expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
      },
    );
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
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
    expect(mappingPublic.recheckFulfillmentPlan).not.toHaveBeenCalled();
    expect(step).toBe("ADDRESS");

    orderPublic.findById.mockResolvedValue({ ...order, addressValidationStatus: "OVERRIDDEN" });
    orderPublic.validateAddress.mockClear();
    mappingPublic.recheckFulfillmentPlan.mockRejectedValueOnce(new Error("mapping unavailable"));
    await expect(processPostImportMappingJob({ data: deferred })).rejects.toThrow("mapping unavailable");
    expect(orderPublic.validateAddress).not.toHaveBeenCalled();
    expect(orderPublic.ensureOpenOrderCase).not.toHaveBeenCalled();
    expect(step).toBe("MAPPING");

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

  test("processes mapping without loading the full import report", async () => {
    await processPostImportMappingJob({ data: payload });
    expect(rawRecordRepository.listAllByJob).not.toHaveBeenCalled();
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
