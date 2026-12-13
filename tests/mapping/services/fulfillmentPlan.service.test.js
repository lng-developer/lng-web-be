jest.mock('../../../src/modules/order/public', () => ({
  findById: jest.fn(),
  findItemById: jest.fn(),
  listItems: jest.fn(),
  listItemsByOrder: jest.fn(),
  appendTimeline: jest.fn(),
  markFulfillmentReady: jest.fn(),
  updateItemListingId: jest.fn(),
  updateCostCenterStatusForOrder: jest.fn(),
  updatePsdStatusForOrder: jest.fn(),
  refreshFulfillmentStatusesForOrder: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

jest.mock('../../../src/modules/catalog/public', () => ({
  findListingForOrderItem: jest.fn(),
  findOrCreateListingForOrderItem: jest.fn(),
  findOrCreateDraftListingForOrderItem: jest.fn(),
  findListingBySku: jest.fn(),
  getListingById: jest.fn(),
  findProductTypeGroupByCode: jest.fn(),
  getInternalTemplateById: jest.fn(),
  getInternalTemplateForListing: jest.fn(),
  getListingVariantById: jest.fn(),
  resolveListingVariant: jest.fn(),
  getListingPsdReadiness: jest.fn(),
  setListingPreviewFromSourceUrl: jest.fn(),
}));

jest.mock('../../../src/modules/design/public', () => ({
  createPsdTemplateTaskFromListing: jest.fn(),
}));

jest.mock('../../../src/modules/customization/public', () => ({
  assertCustomizationReady: jest.fn(),
  getOrderItemCustomizationView: jest.fn(),
}));

jest.mock('../../../src/modules/finance/public', () => ({
  recalculateOrderItem: jest.fn(),
  requestSnapshotRecalculation: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/public', () => ({
  getVendorById: jest.fn(),
  getVendorProductById: jest.fn(),
  listActiveVendorProductsByProductTypeGroup: jest.fn(),
  listVendorProducts: jest.fn(),
  listActiveVendorCostCenters: jest.fn(),
  listActiveVendorCostCentersByProductIds: jest.fn(),
  listActiveVendorCostCenterMatchProbesByProductIds: jest.fn(),
  listActiveVendorCostCentersByIds: jest.fn(),
  searchVendorCostCenters: jest.fn(),
  selectCostRate: jest.fn(),
  isBurgerprintsVendor: ({ code } = {}) => code === 'BURGERPRINTS',
  filterAvailableVendorCostCenters: jest.fn(),
  getBurgerprintsShipping: (order, row) => order.shippingAddress.countryCode === 'US' && row.domesticShipping?.economyAmount > 0 ? { ...row.domesticShipping, method: 'standard' } : null,
}));

jest.mock('../../../src/modules/production/public', () => ({
  createOrRecheckTaskForOrderItem: jest.fn(),
  prepareForMappingOverride: jest.fn(),
  restartForVendorChange: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/repositories/fulfillmentPlan.repository', () => ({
  findActiveByOrderItem: jest.fn(),
  findByOrderItem: jest.fn(),
  listByOrderItemIds: jest.fn(),
  listByOrder: jest.fn(),
  updateSnapshot: jest.fn(),
  listBlockedByListingAndProductType: jest.fn(),
  listUnmatched: jest.fn(),
  summarize: jest.fn(),
  upsertActiveByOrderItem: jest.fn(),
  upsertByOrderItem: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository', () => ({
  request: jest.fn(),
  hasManualRequest: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/services/mappingRule.service', () => ({
  buildNormalizedInputs: jest.fn(),
  listNormalizationRules: jest.fn(),
  listNormalizationRuleGroups: jest.fn(),
  listSkuConfigRules: jest.fn(),
  listSkuNormalizeRules: jest.fn(),
  listActiveSkuNormalizeRulesForContext: jest.fn(),
  listActiveSkuConfigRulesForContext: jest.fn(),
  listVendorRoutingRules: jest.fn(),
  listActiveVendorRoutingRulesForContext: jest.fn(),
  listActiveNormalizationRulesForContext: jest.fn(),
  normalizeSemanticValue: jest.fn((val) => val),
}));

jest.mock('../../../src/shared/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
}));

const orderPublic = require('../../../src/modules/order/public');
const catalogPublic = require('../../../src/modules/catalog/public');
const designPublic = require('../../../src/modules/design/public');
const customizationPublic = require('../../../src/modules/customization/public');
const vendorPublic = require('../../../src/modules/vendor/public');
const financePublic = require('../../../src/modules/finance/public');
const productionPublic = require('../../../src/modules/production/public');
const authPublic = require('../../../src/modules/auth/public');
const repository = require('../../../src/modules/mapping/repositories/fulfillmentPlan.repository');
const mappingRuleService = require('../../../src/modules/mapping/services/mappingRule.service');
const logger = require('../../../src/shared/utils/logger');
const service = require('../../../src/modules/mapping/services/fulfillmentPlan.service');

describe('syncOrderItemQuantity', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.resetAllMocks());

  test('recalculates selected plans and grouped shipping in the caller transaction', async () => {
    const session = {};
    const order = { shippingAddress: { countryCode: 'US' } };
    const rate = { _id: 'rate', baseCostAmount: 1000, currency: 'USD', domesticShipping: { economyAmount: 500, additionalAmount: 200 } };
    const plans = ['item-a', 'item-b'].map(orderItemId => ({
      orderId: 'order', orderItemId, status: 'READY', selectionMode: 'MANUAL', vendorProductId: 'product', vendorCostCenterId: 'rate',
      snapshot: { orderItem: { quantity: 1 }, vendor: { id: 'vendor' }, costEstimate: service.buildCostEstimate({ costCenter: rate, item: { quantity: 1 }, order }) },
    }));
    repository.findByOrderItem.mockResolvedValue(plans[0]);
    repository.listByOrder.mockResolvedValue(plans);
    repository.updateSnapshot.mockImplementation(async (id, snapshot) => ({ ...plans.find(plan => plan.orderItemId === id), snapshot }));
    orderPublic.findById.mockResolvedValue(order);
    vendorPublic.listActiveVendorCostCenters.mockResolvedValue([rate]);
    vendorPublic.selectCostRate.mockReturnValue(rate);
    await service.syncOrderItemQuantity('item-a', 2, { session });
    const writes = repository.updateSnapshot.mock.calls;
    expect(writes).toHaveLength(2);
    expect(writes[0][1].orderItem.quantity).toBe(2);
    expect(writes[0][1].costEstimate.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'BASE_COST', amount: 2000 }),
      expect.objectContaining({ code: 'SHIPPING_ECONOMY', amount: 500 }),
      expect.objectContaining({ code: 'SHIPPING_ADDITIONAL', amount: 200 }),
    ]));
    expect(writes[1][1].costEstimate.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SHIPPING_ECONOMY', amount: 0 }),
      expect.objectContaining({ code: 'SHIPPING_ADDITIONAL', amount: 200 }),
    ]));
    expect(writes.every(call => call[2].session === session)).toBe(true);
    expect(repository.listByOrder).toHaveBeenCalledWith('order', { session });
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith('order', 'item-a', expect.any(Object), { source: 'MAPPING', session });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
    expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
  });

  test('rejects invalid quantity before reading or writing plans', async () => {
    await expect(service.syncOrderItemQuantity('item', 0)).rejects.toThrow('Quantity must be a positive integer');
    expect(repository.findByOrderItem).not.toHaveBeenCalled();
  });

  test('rejects unavailable selected rates without writing partial estimates', async () => {
    const plan = { orderId: 'order', orderItemId: 'item', status: 'READY', vendorProductId: 'product', vendorCostCenterId: 'missing', snapshot: {} };
    repository.findByOrderItem.mockResolvedValue(plan);
    repository.listByOrder.mockResolvedValue([plan]);
    vendorPublic.listActiveVendorCostCenters.mockResolvedValue([]);
    await expect(service.syncOrderItemQuantity('item', 2)).rejects.toThrow('Selected vendor cost center is unavailable');
    expect(repository.updateSnapshot).not.toHaveBeenCalled();
  });

  test('updates a blocked plan snapshot without selecting a vendor', async () => {
    const plan = { orderId: 'order', orderItemId: 'item', status: 'BLOCKED', snapshot: { orderItem: { quantity: 1 }, costEstimate: null } };
    repository.findByOrderItem.mockResolvedValue(plan);
    repository.listByOrder.mockResolvedValue([plan]);
    repository.updateSnapshot.mockResolvedValue(plan);
    await service.syncOrderItemQuantity('item', 2);
    expect(repository.updateSnapshot).toHaveBeenCalledWith('item', { orderItem: { quantity: 2 }, costEstimate: null }, { session: undefined });
    expect(vendorPublic.listActiveVendorCostCenters).not.toHaveBeenCalled();
  });
});

describe('buildCostEstimate', () => {
  const costCenter = {
    baseCostAmount: 1200,
    currency: 'USD',
    domesticShipping: { economyAmount: 599, additionalAmount: 299 },
    internationalShipping: { economyAmount: 899, additionalAmount: 399 },
    priorityShipping: { economyAmount: 1299, additionalAmount: 699 },
    importTaxAmount: 28,
    additionalCosts: { twoSidedPrintAmount: 250, twoPositionPrintAmount: 250 },
  };

  test('calculates US cost for all units with domestic shipping', () => {
    const result = service.buildCostEstimate({
      costCenter,
      item: { quantity: 3 },
      order: { shippingAddress: { countryCode: 'US' }, shippingService: { level: 'STANDARD' } },
      skuMapping: { configCode: 'TS2S' },
    });

    expect(result.totalAmount).toBe(5931);
    expect(result.lines).toEqual(expect.arrayContaining([
      { code: 'BASE_COST', label: 'Base cost', amount: 3600 },
      { code: 'LNG_FULFILLMENT_FEE', label: 'LNG fulfillment fee', amount: 300 },
      { code: 'TWO_POSITION_PRINT', label: 'Two-position print', amount: 750 },
      { code: 'SHIPPING_ECONOMY', label: 'Shipping economy', amount: 599 },
      { code: 'SHIPPING_ADDITIONAL', label: 'Additional-unit shipping', amount: 598 },
      { code: 'IMPORT_TAX', label: 'Import tax', amount: 84 },
    ]));
    expect(result.signals.shippingAdditionalUnitAmount).toBe(299);
  });

  test('uses the system LNG fulfillment fee instead of vendor pricing', () => {
    const result = service.buildCostEstimate({
      vendor: { unitSurchargeAmount: 50 },
      vendorProduct: { unitSurchargeAmount: 100 },
      costCenter: { ...costCenter, unitSurchargeAmount: 150 },
      item: { quantity: 2 },
      order: { shippingAddress: { countryCode: 'US' }, shippingService: { level: 'STANDARD' } },
    });

    expect(result.lines).toContainEqual({
      code: 'LNG_FULFILLMENT_FEE',
      label: 'LNG fulfillment fee',
      amount: 200,
    });
  });

  test('uses priority shipping for expedited orders', () => {
    const result = service.buildCostEstimate({
      costCenter,
      item: { quantity: 1 },
      order: { shippingAddress: { countryCode: 'US' }, shippingService: { name: 'Expedited' } },
    });

    expect(result.totalAmount).toBe(2627);
    expect(result.signals.shippingProfile).toBe('priority');
  });

  test('falls back to international shipping when the selected profile is missing', () => {
    const result = service.buildCostEstimate({
      costCenter: { ...costCenter, domesticShipping: {} },
      item: { quantity: 1 },
      order: { shippingAddress: { countryCode: 'US' }, shippingService: { level: 'STANDARD' } },
    });

    expect(result.totalAmount).toBe(2227);
    expect(result.signals.shippingProfile).toBe('international');
  });
});

describe('allocateOrderCostEstimates', () => {
  test('charges economy shipping once per vendor and shipping profile', () => {
    const plans = [
      {
        orderItemId: '660000000000000000001101',
        status: 'READY',
        snapshot: {
          vendor: { id: '660000000000000000004999' },
          costEstimate: {
            totalAmount: 1500,
            signals: { shippingProfile: 'international', shippingAdditionalUnitAmount: 200, quantity: 1 },
            lines: [
              { code: 'BASE_COST', amount: 1000 },
              { code: 'SHIPPING_ECONOMY', amount: 500 },
              { code: 'SHIPPING_ADDITIONAL', amount: 0 },
            ],
          },
        },
      },
      {
        orderItemId: '660000000000000000001102',
        status: 'READY',
        snapshot: {
          vendor: { id: '660000000000000000004999' },
          costEstimate: {
            totalAmount: 1500,
            signals: { shippingProfile: 'international', shippingAdditionalUnitAmount: 100, quantity: 1 },
            lines: [
              { code: 'BASE_COST', amount: 1200 },
              { code: 'SHIPPING_ECONOMY', amount: 300 },
              { code: 'SHIPPING_ADDITIONAL', amount: 0 },
            ],
          },
        },
      },
    ];

    const estimates = service.allocateOrderCostEstimates(plans);

    expect(estimates.get(plans[0].orderItemId).totalAmount).toBe(1500);
    expect(estimates.get(plans[1].orderItemId)).toMatchObject({ totalAmount: 1300 });
    expect(estimates.get(plans[1].orderItemId).lines).toEqual(expect.arrayContaining([
      { code: 'SHIPPING_ECONOMY', amount: 0 },
      { code: 'SHIPPING_ADDITIONAL', amount: 100 },
    ]));
  });
});

describe('fulfillmentPlan.service', () => {
  const orderItemId = '660000000000000000001001';
  const orderId = '660000000000000000001000';
  const shopId = '660000000000000000000201';
  const listingId = '660000000000000000002001';
  const listingVariantId = '660000000000000000002009';
  const templateId = '660000000000000000002002';
  const groupId = '660000000000000000003001';
  const selectedGroupId = '660000000000000000003002';
  const vendorProductId = '660000000000000000004001';
  const costCenterId = '660000000000000000005001';

  const item = {
    _id: orderItemId,
    orderId,
    shopId,
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'AMAZON_US',
    sku: 'SHIRT-L',
    asin: 'B0TESTASIN',
    title: 'Shirt',
    quantity: 1,
    customizationRawSummary: { hasCustomization: true },
  };

  const listing = {
    _id: listingId,
    sku: 'SHIRT-L',
    asin: 'B0TESTASIN',
    title: 'Listing Shirt',
    productTypeGroupId: groupId,
    internalTemplateId: templateId,
    psdStatus: 'PRESENT',
  };

  const template = {
    _id: templateId,
    code: 'SHIRT_TEMPLATE',
    name: 'Shirt Template',
    status: 'ACTIVE',
  };

  const vendorProduct = {
    _id: vendorProductId,
    code: 'VP_SHIRT',
    name: 'Vendor Shirt',
    status: 'ACTIVE',
    productTypeGroupId: groupId,
    vendorId: { _id: '660000000000000000004999', code: 'PRINTWAY', name: 'Printway', status: 'ACTIVE' },
  };
  const vendorId = '660000000000000000004999';

  const costCenter = {
    _id: costCenterId,
    vendorProductId,
    vendorId,
    code: 'SHIRT_L',
    sku: 'SHIRT-L',
    standardSize: 'L',
    standardColor: 'BLACK',
    baseCostAmount: 1200,
    currency: 'USD',
    domesticShipping: { economyAmount: 599, additionalAmount: 299 },
    priorityShipping: { economyAmount: 1299, additionalAmount: 699 },
    importTaxAmount: 28,
    additionalCosts: {
      embroideryAmount: 300,
      twoSidedPrintAmount: 250,
      twoPositionPrintAmount: 200,
    },
    status: 'ACTIVE',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    vendorPublic.filterAvailableVendorCostCenters.mockImplementation(async (_vendor, rows) => rows);
    orderPublic.findItemById.mockResolvedValue(item);
    orderPublic.listItems.mockResolvedValue({
      items: [item],
      pagination: { total: 1, page: 1, limit: 50 },
    });
    orderPublic.listItemsByOrder.mockResolvedValue([item]);
    orderPublic.updateItemListingId.mockResolvedValue({ _id: orderItemId, listingId });
    orderPublic.refreshFulfillmentStatusesForOrder = jest.fn().mockResolvedValue({ _id: orderId });
    catalogPublic.findListingForOrderItem.mockImplementation((params) => catalogPublic.findListingBySku(params));
    catalogPublic.findOrCreateListingForOrderItem.mockResolvedValue(listing);
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue(listing);
    catalogPublic.findListingBySku.mockResolvedValue(listing);
    catalogPublic.getListingById.mockResolvedValue({
      ...listing,
      productImageUrl: 'https://res.cloudinary.com/lng/listing-main.jpg',
    });
    catalogPublic.resolveListingVariant.mockImplementation(async (resolvedListingId, selectedGroupId) => ({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId: resolvedListingId,
        productTypeGroupId: selectedGroupId || groupId,
        internalTemplateId: null,
        psdTemplateAssetId: null,
        previewAssetId: null,
      },
    }));
    catalogPublic.getInternalTemplateById.mockResolvedValue(template);
    catalogPublic.getListingVariantById.mockResolvedValue({
      id: listingVariantId,
      listingId,
      psdReadiness: { status: 'PRESENT' },
    });
    catalogPublic.findProductTypeGroupByCode.mockResolvedValue(null);
    customizationPublic.assertCustomizationReady.mockResolvedValue({ status: 'PARSED' });
    customizationPublic.getOrderItemCustomizationView.mockResolvedValue({
      customerInputs: {
        options: [{ label: 'Select Size', value: 'L' }, { label: 'Text Color', value: 'Black' }],
        texts: [],
        images: [],
      },
    });
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValue([vendorProduct]);
    vendorPublic.listActiveVendorCostCenters.mockResolvedValue([costCenter]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValue([costCenter]);
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValue([costCenter]);
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([costCenter]);
    vendorPublic.getVendorById.mockResolvedValue(vendorProduct.vendorId);
    vendorPublic.getVendorProductById.mockResolvedValue(vendorProduct);
    vendorPublic.searchVendorCostCenters.mockResolvedValue({
      items: [{
        vendor: vendorProduct.vendorId,
        vendorProduct,
        vendorCostCenter: costCenter,
      }],
      pagination: { total: 1, page: 1, limit: 20 },
    });
    productionPublic.createOrRecheckTaskForOrderItem.mockResolvedValue({ id: '660000000000000000007001' });
    productionPublic.prepareForMappingOverride.mockResolvedValue({ allowed: true });
    productionPublic.restartForVendorChange.mockResolvedValue({ id: '660000000000000000007001' });
    repository.findByOrderItem.mockResolvedValue(null);
    repository.listByOrderItemIds.mockResolvedValue([]);
    repository.listBlockedByListingAndProductType.mockResolvedValue([]);
    repository.listUnmatched.mockResolvedValue({ items: [], pagination: { total: 0, page: 1, limit: 20 } });
    repository.summarize.mockResolvedValue({ total: 0, byStatus: {}, bySelectionMode: {}, byBlockingReason: {} });
    repository.upsertByOrderItem.mockImplementation(async (_orderItemId, payload) => ({
      _id: '660000000000000000006001',
      orderItemId,
      ...payload,
    }));
    mappingRuleService.buildNormalizedInputs.mockResolvedValue({
      normalizedInputs: [
        {
          semanticRole: 'SIZE',
          value: 'L',
          originalLabel: 'Select Size',
          originalValue: 'L',
          confidence: 'HIGH',
          reason: 'LABEL_HEURISTIC',
          source: 'HEURISTIC',
          ruleId: null,
        },
        {
          semanticRole: 'COLOR',
          value: 'BLACK',
          originalLabel: 'Text Color',
          originalValue: 'Black',
          confidence: 'HIGH',
          reason: 'LABEL_HEURISTIC',
          source: 'HEURISTIC',
          ruleId: null,
        },
      ],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValue([]);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([]);
    mappingRuleService.listActiveVendorRoutingRulesForContext.mockResolvedValue([]);
    mappingRuleService.listActiveNormalizationRulesForContext.mockResolvedValue([]);
    mappingRuleService.normalizeSemanticValue.mockImplementation((val) => val);
    mappingRuleService.listSkuConfigRules.mockResolvedValue({ items: [], pagination: { total: 2, page: 1, limit: 20 } });
    mappingRuleService.listSkuNormalizeRules.mockResolvedValue({ items: [], pagination: { total: 1, page: 1, limit: 20 } });
    mappingRuleService.listNormalizationRules.mockResolvedValue({ items: [], pagination: { total: 3, page: 1, limit: 20 } });
    mappingRuleService.listNormalizationRuleGroups.mockResolvedValue({
      semanticRules: { items: [], pagination: { total: 3, page: 1, limit: 20 } },
      valueAliases: { items: [], pagination: { total: 3, page: 1, limit: 20 } },
    });
    mappingRuleService.listVendorRoutingRules.mockResolvedValue({ items: [], pagination: { total: 4, page: 1, limit: 20 } });
  });

  test('unmatched queue reads the persisted paginated read model without scanning order items', async () => {
    repository.listUnmatched.mockResolvedValueOnce({
      items: [{
        orderItemId,
        snapshot: { orderItem: { id: orderItemId, externalOrderId: 'AMZ-1001', sku: item.sku, title: item.title } },
        blockingReasons: ['LISTING_NOT_FOUND'],
      }],
      pagination: { total: 1, page: 2, limit: 10 },
    });

    const result = await service.listUnmatchedOrderItems({
      blocker: 'LISTING_NOT_FOUND', page: 2, limit: 10,
    }, { permissions: ['MAPPING:READ'] });

    expect(result).toMatchObject({
      items: [{ orderItemId, sku: item.sku, blockedStage: 'PRODUCT_MAPPING' }],
      total: 1,
      page: 2,
      limit: 10,
      pagination: { total: 1, page: 2, limit: 10 },
      timing: { repositoryMs: expect.any(Number) },
    });
    expect(orderPublic.listItems).not.toHaveBeenCalled();
  });

  test('unmatched queue uses the same blocker groups as the pipeline stages', async () => {
    await service.listUnmatchedOrderItems({ stage: 'PRODUCT_MAPPING' }, { permissions: ['MAPPING:READ'] });
    await service.listUnmatchedOrderItems({ stage: 'VALUE_ALIASES' }, { permissions: ['MAPPING:READ'] });
    await service.listUnmatchedOrderItems({ stage: 'VENDOR_ROUTING' }, { permissions: ['MAPPING:READ'] });

    expect(repository.listUnmatched).toHaveBeenNthCalledWith(1, expect.objectContaining({
      blockers: ['LISTING_NOT_FOUND', 'LISTING_VARIANT_NOT_FOUND', 'LISTING_CONFIGURATION_REQUIRED', 'SKU_CONFIG_AMBIGUOUS'],
    }));
    expect(repository.listUnmatched).toHaveBeenNthCalledWith(2, expect.objectContaining({
      blockers: ['NO_VENDOR_COST_CENTER_CANDIDATE'],
    }));
    expect(repository.listUnmatched).toHaveBeenNthCalledWith(3, expect.objectContaining({
      blockers: ['NO_VENDOR_PRODUCT_CANDIDATE'],
    }));
  });

  test('summary maps exact persisted blocker counts without scanning order items', async () => {
    repository.summarize.mockResolvedValueOnce({
      total: 9,
      byStatus: { READY: 5, CONFIRMED: 1, BLOCKED: 3 },
      bySelectionMode: { AUTO: 4, MANUAL: 2 },
      byBlockingReason: {
        LISTING_NOT_FOUND: 2,
        CUSTOMIZATION_NOT_READY: 1,
        NO_VENDOR_PRODUCT_CANDIDATE: 1,
        NO_VENDOR_COST_CENTER_CANDIDATE: 2,
        SKU_CONFIG_AMBIGUOUS: 1,
      },
      byStage: {
        PRODUCT_MAPPING: 3,
        INPUT_SEMANTICS: 1,
        VALUE_ALIASES: 2,
        VENDOR_ROUTING: 1,
      },
    });

    const result = await service.summarizeMapping({ shopId }, { permissions: ['MAPPING:READ'] });

    expect(result).toEqual({
      readyPlanCount: 5,
      confirmedPlanCount: 1,
      totalPlanCount: 9,
      blockedSampleCount: 3,
      missingSkuConfigCount: 2,
      missingSemanticRuleCount: 1,
      missingVendorProductCount: 1,
      missingVendorCostCenterCount: 2,
      ambiguousSkuConfigCount: 1,
      stageCounts: {
        SKU_CLEANUP: 0,
        PRODUCT_MAPPING: 3,
        INPUT_SEMANTICS: 1,
        VALUE_ALIASES: 2,
        VENDOR_ROUTING: 1,
      },
      byStatus: { READY: 5, CONFIRMED: 1, BLOCKED: 3 },
      bySelectionMode: { AUTO: 4, MANUAL: 2 },
    });
    expect(orderPublic.listItems).not.toHaveBeenCalled();
  });

  test('recheck returns READY plan when auto match exists', async () => {
    const result = await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    expect(result).toMatchObject({
      status: 'READY',
      selectionMode: 'AUTO',
    });
    expect(repository.upsertByOrderItem).toHaveBeenCalled();
    expect(orderPublic.markFulfillmentReady).toHaveBeenCalledWith(orderItemId);
    expect(orderPublic.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'FULFILLMENT_PLAN_RECHECKED',
      orderId,
      orderItemId,
    }));
  });

  test('recheck refreshes the order cost-center status when side effects are deferred', async () => {
    const refreshFulfillmentStatusesForOrder = jest.fn().mockResolvedValue({ _id: orderId });
    orderPublic.refreshFulfillmentStatusesForOrder = refreshFulfillmentStatusesForOrder;
    await service.recheckFulfillmentPlan(orderItemId, {
      deferSideEffects: true,
      refreshOrderStatus: true,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    orderPublic.refreshFulfillmentStatusesForOrder = jest.fn().mockResolvedValue({ _id: orderId });
  });

  test('rechecks an existing READY manual selection when rules no longer auto-match', async () => {
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValueOnce([]);
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000000900',
      orderId,
      orderItemId,
      shopId,
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
    });

    const result = await service.recheckFulfillmentPlan(orderItemId, {}, {
      permissions: ['MAPPING:WRITE'],
    });

    expect(result).toMatchObject({
      status: 'READY',
      selectionMode: 'MANUAL',
    });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: expect.objectContaining({ costEstimate: expect.any(Object) }),
    }));
  });

  test('rechecks stale blocked plans after a listing variant receives PSD', async () => {
    repository.listBlockedByListingAndProductType.mockResolvedValueOnce([{ orderItemId }]);
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValueOnce([]);

    const result = await service.recheckBlockedFulfillmentPlansForListingVariant(
      listingId,
      groupId,
      { system: true },
    );

    expect(repository.listBlockedByListingAndProductType).toHaveBeenCalledWith(listingId, groupId);
    expect(result).toMatchObject({ checked: 1, blocked: 1 });
    expect(orderPublic.updatePsdStatusForOrder).toHaveBeenCalledWith(orderId);
  });

  test('recheck persists a BLOCKED plan without triggering production', async () => {
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValueOnce([]);

    const result = await service.recheckFulfillmentPlan(orderItemId, {}, {
      permissions: ['MAPPING:WRITE'],
    });

    expect(result).toMatchObject({
      status: 'BLOCKED',
      orderItemId,
      blockingReasons: ['NO_VENDOR_COST_CENTER_CANDIDATE'],
    });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      orderId,
      orderItemId,
      shopId,
      status: 'BLOCKED',
      listingVariantId,
      selectionMode: null,
      vendorProductId: null,
      vendorCostCenterId: null,
      blockingReasons: ['NO_VENDOR_COST_CENTER_CANDIDATE'],
      checks: expect.any(Object),
      snapshot: expect.objectContaining({
        orderItem: expect.objectContaining({ id: orderItemId, sku: item.sku }),
      }),
      resolvedBy: null,
      resolvedAt: null,
    }));
    expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
    expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
    expect(orderPublic.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'FULFILLMENT_PLAN_BLOCKED',
      source: 'MAPPING',
      metadata: { blockers: ['NO_VENDOR_COST_CENTER_CANDIDATE'] },
    }));
  });

  test('preview resolves listing by ASIN without creating listing or design task', async () => {
    catalogPublic.findListingForOrderItem.mockResolvedValueOnce(listing);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(true);
    expect(catalogPublic.findListingForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      asin: 'B0TESTASIN',
      sku: 'SHIRT-L',
    }));
    expect(catalogPublic.findOrCreateListingForOrderItem).not.toHaveBeenCalled();
    expect(orderPublic.updateItemListingId).not.toHaveBeenCalled();
    expect(designPublic.createPsdTemplateTaskFromListing).not.toHaveBeenCalled();
  });

  test('preview uses the listing variant selected by product type', async () => {
    const variantId = '660000000000000000002101';
    const variantTemplateId = '660000000000000000002102';
    const variantTemplate = { ...template, _id: variantTemplateId, code: 'HOODIE_TEMPLATE' };
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{ semanticRole: 'PRODUCT_TYPE', value: 'SHIRT' }],
      blockingReasons: [],
    });
    catalogPublic.findProductTypeGroupByCode.mockResolvedValueOnce({ _id: groupId, code: 'SHIRT' });
    mappingRuleService.buildNormalizedInputs.mockResolvedValue({
      normalizedInputs: [{ semanticRole: 'PRODUCT_TYPE', value: 'SHIRT' }],
      blockingReasons: [],
    });
    catalogPublic.findProductTypeGroupByCode.mockResolvedValue({ _id: groupId, code: 'SHIRT' });
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: variantId,
        listingId,
        productTypeGroupId: groupId,
        internalTemplateId: variantTemplateId,
      },
    });
    catalogPublic.getInternalTemplateById.mockResolvedValueOnce(variantTemplate);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.listingVariantId).toBe(variantId);
    expect(result.internalTemplate.id).toBe(variantTemplateId);
    expect(catalogPublic.resolveListingVariant).toHaveBeenCalledWith(listingId, groupId);
  });

  test('preview blocks when the listing has variants but not for the selected product type', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce(null);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('LISTING_VARIANT_NOT_FOUND');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).not.toHaveBeenCalled();
  });

  test('preview still vendor-matches from SKU config when listing variant is missing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({ ...item, sku: 'J2528-EBMA-1412026-580' });
    catalogPublic.resolveListingVariant.mockResolvedValueOnce(null);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010007',
      configCode: 'EBMA',
      productTypeGroupId: groupId,
      internalTemplateId: templateId,
    }]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(true);
    expect(result.productTypeGroupId).toBe(groupId);
    expect(result.vendorProductCandidates).toHaveLength(1);
    expect(result.costCenterCandidates).toHaveLength(1);
    expect(result.autoMatch).toEqual(expect.objectContaining({
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }));
    expect(result.blockingReasons).not.toContain('LISTING_VARIANT_NOT_FOUND');
    expect(result.blockingReasons).not.toContain('LISTING_CONFIGURATION_REQUIRED');
  });

  test('preview filters vendor candidates by listing print method', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId,
        productTypeGroupId: { _id: groupId, code: 'APPAREL', name: 'Apparel' },
        internalTemplateId: null,
        psdTemplateAssetId: null,
        previewAssetId: null,
        printMethod: 'DTF',
      },
    });
    const dtfProduct = { ...vendorProduct, _id: '660000000000000000003099' };
    const dtgProduct = { ...vendorProduct, _id: '660000000000000000003098' };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([dtgProduct, dtfProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([
      { ...costCenter, _id: '660000000000000000004098', vendorProductId: dtgProduct._id, printMethod: 'DTG' },
      { ...costCenter, _id: '660000000000000000004099', vendorProductId: dtfProduct._id, printMethod: 'DTF' },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.printMethod).toBe('DTF');
    expect(result.vendorProductCandidates).toHaveLength(2);
    expect(result.costCenterCandidates).toHaveLength(1);
    expect(result.costCenterCandidates[0].printMethod).toBe('DTF');
  });

  test('preview requires explicit cost center print method when listing has one', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId,
        productTypeGroupId: { _id: groupId, code: 'APPAREL', name: 'Apparel' },
        internalTemplateId: null,
        psdTemplateAssetId: null,
        previewAssetId: null,
        printMethod: 'DTF',
      },
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([
      { ...costCenter, printMethod: null },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.costCenterCandidates).toHaveLength(0);
    expect(result.blockingReasons).toContain('NO_VENDOR_COST_CENTER_CANDIDATE');
  });

  test('preview blocks before vendor matching when listing variant and SKU product mapping are missing', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce(null);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('LISTING_VARIANT_NOT_FOUND');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).not.toHaveBeenCalled();
  });

  test('preview blocks legacy listings that have no approved variant', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({ source: 'LEGACY', listing });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('LISTING_VARIANT_NOT_FOUND');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).not.toHaveBeenCalled();
  });

  test('recheck auto-creates missing ASIN listing from SKU config and continues vendor matching', async () => {
    const createdListing = {
      ...listing,
      _id: '660000000000000000002099',
      asin: 'B0NEWASIN',
      sku: 'J2520-NK-280226-2206',
      productTypeGroupId: groupId,
      internalTemplateId: null,
      psdStatus: 'MISSING',
    };
    orderPublic.findItemById.mockReset();
    catalogPublic.findListingForOrderItem.mockReset();
    catalogPublic.findListingBySku.mockReset();
    catalogPublic.findOrCreateListingForOrderItem.mockReset();
    mappingRuleService.listActiveSkuConfigRulesForContext.mockReset();
    repository.findByOrderItem.mockReset();
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockReset();
    vendorPublic.listActiveVendorCostCentersByProductIds.mockReset();
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      asin: 'B0NEWASIN',
      sku: 'J2520-NK-280226-2206',
    });
    catalogPublic.findListingForOrderItem.mockResolvedValue(null);
    catalogPublic.findListingBySku.mockResolvedValue(null);
    catalogPublic.findOrCreateListingForOrderItem.mockResolvedValue(createdListing);
    catalogPublic.getListingPsdReadiness.mockResolvedValueOnce({ status: 'MISSING' });
    customizationPublic.getOrderItemCustomizationView.mockResolvedValue({
      listingPreviewImageUrl: 'https://m.media-amazon.com/images/S/preview.png',
      customerInputs: {
        options: [{ label: 'Select Size', value: 'L' }, { label: 'Text Color', value: 'Black' }],
        texts: [],
        images: [],
      },
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([{
      _id: '660000000000000000010101',
      configCode: 'NK',
      productTypeGroupId: groupId,
      internalTemplateId: null,
    }]);
    repository.findByOrderItem.mockResolvedValue(null);
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValue([vendorProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValue([costCenter]);

    const result = await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    expect(catalogPublic.findOrCreateListingForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      asin: 'B0NEWASIN',
      sku: 'J2520-NK-280226-2206',
      title: 'Shirt',
      productImageUrl: 'https://m.media-amazon.com/images/S/preview.png',
    }), expect.objectContaining({ permissions: ['MAPPING:WRITE'] }));
    expect(orderPublic.updateItemListingId).toHaveBeenCalledWith(orderItemId, createdListing._id);
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      listingId: createdListing._id,
      productTypeGroupId: groupId,
      status: 'READY',
      selectionMode: 'AUTO',
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }));
    expect(result).toMatchObject({ status: 'READY' });
  });

  test('recheck creates missing listing before vendor cost center auto-match is ready', async () => {
    const createdListing = {
      ...listing,
      _id: '660000000000000000002098',
      asin: 'B0EARLYASIN',
      sku: 'J2520-NK-280226-2206',
      productTypeGroupId: groupId,
      internalTemplateId: null,
      psdStatus: 'MISSING',
    };
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      asin: 'B0EARLYASIN',
      sku: 'J2520-NK-280226-2206',
    });
    catalogPublic.findListingBySku.mockResolvedValue(null);
    catalogPublic.findOrCreateListingForOrderItem.mockResolvedValue(createdListing);
    catalogPublic.getInternalTemplateForListing.mockResolvedValue(null);
    catalogPublic.getListingPsdReadiness.mockResolvedValueOnce({ status: 'MISSING' });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([{
      _id: '660000000000000000010102',
      configCode: 'NK',
      productTypeAliases: ['NAPKINS'],
      productTypeGroupId: groupId,
      internalTemplateId: null,
    }]);
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValue([]);

    const result = await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    expect(result.status).toBe('BLOCKED');
    expect(result.blockingReasons).toContain('NO_VENDOR_COST_CENTER_CANDIDATE');
    expect(catalogPublic.findOrCreateListingForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      asin: 'B0EARLYASIN',
      sku: 'J2520-NK-280226-2206',
      title: 'Shirt',
    }), expect.objectContaining({ permissions: ['MAPPING:WRITE'] }));
    expect(orderPublic.updateItemListingId).toHaveBeenCalledWith(orderItemId, createdListing._id);
    expect(orderPublic.updateCostCenterStatusForOrder).toHaveBeenCalledWith(orderId);
    expect(orderPublic.updatePsdStatusForOrder).toHaveBeenCalledWith(orderId);
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'BLOCKED',
      listingId: createdListing._id,
    }));
  });

  test('recheck keeps listing blocked when SKU config is ambiguous', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2522-TS1S-070326-109',
    });
    catalogPublic.findListingBySku.mockResolvedValue(null);
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      { _id: '660000000000000000010003', configCode: 'TS1S', productTypeAliases: ['UNISEX T-SHIRT'], productTypeGroupId: groupId },
      { _id: '660000000000000000010004', configCode: 'TS1S', productTypeAliases: ['COMFORT COLOR T-SHIRT'], productTypeGroupId: selectedGroupId },
    ]);

    const result = await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    expect(result.status).toBe('BLOCKED');
    expect(result.blockingReasons).toContain('SKU_CONFIG_AMBIGUOUS');
    expect(catalogPublic.findOrCreateListingForOrderItem).not.toHaveBeenCalled();
    expect(designPublic.createPsdTemplateTaskFromListing).not.toHaveBeenCalled();
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'BLOCKED',
      blockingReasons: expect.arrayContaining(['SKU_CONFIG_AMBIGUOUS']),
    }));
  });

  test.each(['AMAZON', 'ETSY'])('post-import %s recheck creates a draft with its source image when SKU has no configuration', async (salesChannelCode) => {
    const imageUrl = salesChannelCode === 'ETSY' ? 'https://i.etsystatic.com/123/a.jpg' : 'https://m.media-amazon.com/images/S/preview.png';
    orderPublic.findItemById.mockResolvedValue({ ...item, salesChannelCode, externalListingId: '123', externalData: { etsy: { listingImageUrl: imageUrl } } });
    const draftListing = {
      ...listing,
      _id: '660000000000000000002097',
      productTypeGroupId: null,
      internalTemplateId: null,
      qcStatus: 'DRAFT',
    };
    catalogPublic.findListingForOrderItem.mockResolvedValue(null);
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue(draftListing);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([]);
    customizationPublic.getOrderItemCustomizationView.mockResolvedValue({
      listingPreviewImageUrl: salesChannelCode === 'ETSY' ? null : imageUrl,
      customerInputs: { texts: [], options: [], images: [] },
    });

    const result = await service.recheckFulfillmentPlan(orderItemId, { createDraftListing: true }, { permissions: ['MAPPING:WRITE'] });

    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      productImageUrl: imageUrl,
      shopId,
      asin: item.asin,
      sku: item.sku,
      title: item.title,
    }), expect.objectContaining({ permissions: ['MAPPING:WRITE'] }));
    expect(orderPublic.updateItemListingId).toHaveBeenCalledWith(orderItemId, draftListing._id);
    expect(result).toMatchObject({
      status: 'BLOCKED',
      blockingReasons: ['LISTING_CONFIGURATION_REQUIRED'],
    });
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      listingId: draftListing._id,
      blockingReasons: ['LISTING_CONFIGURATION_REQUIRED'],
    }));
  });

  test('post-import recheck creates a draft listing even when SKU configuration is ambiguous', async () => {
    const draftListing = {
      ...listing,
      _id: '660000000000000000002096',
      productTypeGroupId: null,
      internalTemplateId: null,
      qcStatus: 'DRAFT',
    };
    orderPublic.findItemById.mockResolvedValue({ ...item, sku: 'J2536-RDT-180426-1001' });
    catalogPublic.findListingForOrderItem.mockResolvedValue(null);
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue(draftListing);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([
      { _id: '660000000000000000010005', configCode: 'RDT', productTypeGroupId: groupId },
      { _id: '660000000000000000010006', configCode: 'RDT', productTypeGroupId: selectedGroupId },
    ]);

    const result = await service.recheckFulfillmentPlan(orderItemId, { createDraftListing: true }, { permissions: ['MAPPING:WRITE'] });

    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalled();
    expect(result.blockingReasons).toEqual(expect.arrayContaining([
      'SKU_CONFIG_AMBIGUOUS',
      'LISTING_CONFIGURATION_REQUIRED',
    ]));
  });

  test('batch recheck caps limit and skips existing READY plan', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'READY',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: {},
      blockingReasons: [],
    });

    const result = await service.recheckUnmatchedFulfillmentPlans({
      shopId,
      limit: 500,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(orderPublic.listItems).toHaveBeenCalledWith(expect.objectContaining({
      shopId,
      limit: 100,
    }));
    expect(result).toMatchObject({
      checked: 1,
      resolved: 0,
      blocked: 0,
      skippedExisting: 1,
    });
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ source: 'MAPPING' }));
    expect(result.items[0]).toMatchObject({
      orderItemId,
      status: 'SKIPPED_EXISTING',
    });
  });

  test('batch recheck defaults to ten items', async () => {
    await service.recheckUnmatchedFulfillmentPlans({ shopId }, { permissions: ['MAPPING:WRITE'] });

    expect(orderPublic.listItems).toHaveBeenCalledWith(expect.objectContaining({ shopId, limit: 10 }));
  });

  test('batch recheck creates production and updates order status once', async () => {
    const result = await service.recheckUnmatchedFulfillmentPlans({ shopId }, { permissions: ['MAPPING:WRITE'] });

    expect(result).toMatchObject({ checked: 1, resolved: 1 });
    expect(orderPublic.markFulfillmentReady).toHaveBeenCalledWith(orderItemId);
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ system: true, source: 'MAPPING' }));
    expect(orderPublic.updateCostCenterStatusForOrder).toHaveBeenCalledTimes(1);
    expect(orderPublic.updateCostCenterStatusForOrder).toHaveBeenCalledWith(orderId);
    expect(orderPublic.updatePsdStatusForOrder).toHaveBeenCalledTimes(1);
    expect(orderPublic.updatePsdStatusForOrder).toHaveBeenCalledWith(orderId);
  });

  test('batch keeps unmatched items out of production', async () => {
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValue([]);
    const result = await service.recheckUnmatchedFulfillmentPlans({ shopId }, { permissions: ['MAPPING:WRITE'] });
    expect(result).toMatchObject({ resolved: 0, blocked: 1 });
    expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
  });

  test('batch queues production without releasing incomplete customization', async () => {
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects').mockResolvedValue({ queued: true });
    customizationPublic.assertCustomizationReady.mockRejectedValue(new Error('missing photo asset'));
    try {
      await service.recheckUnmatchedFulfillmentPlans({ shopId }, { permissions: ['MAPPING:WRITE'] });
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ orderItemId, orderId, triggerProduction: true, markReady: false }));
      expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
      expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
    } finally { enqueue.mockRestore(); }
  });

  test.each(['READY', 'BLOCKED'])('durable %s mapping leaves order projections to workers during queue outage', async (status) => {
    const config = require('../../../src/config');
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    config.mapping.durableSideEffectsEnabled = true;
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects').mockResolvedValue({ queued: false, durable: true });
    try {
      if (status === 'BLOCKED') vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValue([]);
      const result = await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });
      expect(result.status).toBe(status);
      expect(enqueue).toHaveBeenCalled();
      expect(orderPublic.refreshFulfillmentStatusesForOrder).not.toHaveBeenCalled();
      expect(orderPublic.updateCostCenterStatusForOrder).not.toHaveBeenCalled();
      expect(orderPublic.updatePsdStatusForOrder).not.toHaveBeenCalled();
      expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
    } finally {
      config.mapping.durableSideEffectsEnabled = false;
      enqueue.mockRestore();
    }
  });

  test('compact preview returns counts and autoMatch without candidate lists', async () => {
    const probe = {
      _id: costCenterId,
      vendorProductId,
      vendorId,
      code: costCenter.code,
      sku: costCenter.sku,
      standardSize: costCenter.standardSize,
      standardColor: costCenter.standardColor,
      baseCostAmount: costCenter.baseCostAmount,
    };
    const unmatched = { ...probe, _id: '660000000000000000005002', sku: 'UNMATCHED',
      standardSize: 'S', standardColor: 'BLUE' };
    const details = { ...costCenter, name: 'Shirt Large', attributes: { production_line: 'ALPHA' } };
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValueOnce([probe, unmatched]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValue([details, unmatched]);
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValueOnce([details]);

    const result = await service.previewFulfillmentPlan(orderItemId, { includeCandidates: false }, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(true);
    expect(result.selectedVendorProductId).toBeNull();
    expect(result.selectedVendorCostCenterId).toBeNull();
    expect(result.autoMatch).toMatchObject({
      vendorProductId,
      vendorCostCenterId: costCenterId,
      confidence: 'HIGH',
    });
    expect(result.normalizedInputs[0]).toMatchObject({
      semanticRole: 'SIZE',
      source: 'HEURISTIC',
    });
    expect(result.checks).toMatchObject({
      vendorProducts: { count: 1 },
      costCenters: { count: 2 },
    });
    expect(result.candidateSummary).toMatchObject({
      vendorProductCount: 1,
      costCenterCount: 2,
      topCandidate: { id: costCenterId, confidence: 'HIGH', name: 'Shirt Large', productionLine: 'ALPHA' },
    });
    expect(vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds).toHaveBeenCalledWith([vendorProductId]);
    expect(vendorPublic.listActiveVendorCostCentersByProductIds).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledWith([costCenterId]);
    expect(result.vendorProductCandidates).toBeUndefined();
    expect(result.costCenterCandidates).toBeUndefined();
    expect(result.autoMatch.costEstimate.totalAmount).toBe(1328);
    expect(customizationPublic.getOrderItemCustomizationView.mock.calls[0]).toEqual([orderItemId]);
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test('compact preview refreshes candidates if a matched cost center is no longer active', async () => {
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValueOnce([]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([]);

    const result = await service.previewFulfillmentPlan(orderItemId, { includeCandidates: false }, { permissions: ['MAPPING:READ'] });

    expect(result).toMatchObject({
      ready: false,
      autoMatch: null,
      blockingReasons: ['NO_VENDOR_COST_CENTER_CANDIDATE'],
      candidateSummary: { costCenterCount: 0, topCandidate: null },
    });
    expect(vendorPublic.listActiveVendorCostCentersByProductIds).toHaveBeenCalledTimes(1);
  });

  test.each(['PRINTWAY', 'BURGERPRINTS'])('compact preview preserves the top low-confidence candidate for %s', async (vendorCode) => {
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValue([{
      ...vendorProduct,
      vendorId: { ...vendorProduct.vendorId, code: vendorCode },
    }]);
    const order = { ...await orderPublic.findById(), shippingAddress: { countryCode: 'US' } };
    orderPublic.findById.mockResolvedValueOnce(order).mockResolvedValueOnce(order);
    const first = {
      _id: '660000000000000000005402',
      vendorProductId,
      vendorId,
      code: 'VARIANT_1',
      sku: 'UNMATCHED-1',
      standardSize: 'S',
      standardColor: 'BLUE',
      baseCostAmount: 300,
    };
    const second = { ...first, _id: '660000000000000000005401', code: 'VARIANT_2', sku: 'UNMATCHED-2', baseCostAmount: 500 };
    const detailed = [
      { ...first, domesticShipping: { economyAmount: 1000, additionalAmount: 600 } },
      { ...second, domesticShipping: { economyAmount: 450, additionalAmount: 100 } },
    ];
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValue(detailed);
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValueOnce([first, second]);
    vendorPublic.listActiveVendorCostCentersByIds.mockImplementationOnce(async (ids) => (
      detailed.filter((candidate) => ids.includes(candidate._id))
    ));
    const authContext = { permissions: ['MAPPING:READ'] };
    const full = await service.previewFulfillmentPlan(orderItemId, {}, authContext);
    const compact = await service.previewFulfillmentPlan(orderItemId, { includeCandidates: false }, authContext);

    expect(compact).toMatchObject({
      ready: false,
      autoMatch: null,
      blockingReasons: ['NO_HIGH_CONFIDENCE_VENDOR_CANDIDATE'],
      checks: full.checks,
      candidateSummary: full.candidateSummary,
    });
    expect(compact.candidateSummary.topCandidate).toMatchObject({
      id: vendorCode === 'BURGERPRINTS' ? second._id : first._id,
      confidence: 'LOW',
      costEstimate: expect.objectContaining({ totalAmount: expect.any(Number) }),
    });
    expect(vendorPublic.listActiveVendorCostCentersByProductIds).toHaveBeenCalledTimes(1);
    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledWith(
      vendorCode === 'BURGERPRINTS' ? [first._id, second._id] : [first._id],
    );
  });

  test('search vendor candidates uses partial filters and does not persist fulfillment plan', async () => {
    const result = await service.searchVendorCandidatesForOrderItem(orderItemId, {
      q: 'beeful',
      size: 'L',
      color: 'Black',
      includeTotal: false,
      page: 1,
      limit: 20,
    }, { permissions: ['MAPPING:READ'] });

    expect(vendorPublic.searchVendorCostCenters).toHaveBeenCalledWith(expect.objectContaining({
      q: 'beeful',
      size: 'L',
      color: 'Black',
      includeTotal: false,
      page: 1,
      limit: 20,
    }));
    expect(vendorPublic.searchVendorCostCenters.mock.calls[0][0]).not.toHaveProperty('sku', item.sku);
    expect(result).toMatchObject({
      orderItemId,
      signals: {
        sku: item.sku,
        normalizedSize: 'L',
        normalizedColor: 'BLACK',
      },
      items: [{
        vendor: { id: vendorId, code: 'PRINTWAY', name: 'Printway' },
        vendorProduct: { id: vendorProductId, code: 'VP_SHIRT' },
        vendorCostCenter: { id: costCenterId, standardSize: 'L', standardColor: 'BLACK' },
        match: {
          confidence: 'HIGH',
          reasons: expect.arrayContaining(['SKU_EXACT']),
        },
      }],
      pagination: { total: 1, page: 1, limit: 20 },
    });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test.each(['preview', 'search'])('%s scans product colors in linear work', async (mode) => {
    let colorReads = 0;
    const centers = Array.from({ length: 200 }, (_, index) => ({
      ...costCenter, _id: String(index).padStart(24, '0'), sku: `SKU-${index}`,
      get standardColor() { colorReads += 1; return 'Black'; },
    }));
    if (mode === 'preview') {
      vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce(centers);
      await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });
    } else {
      vendorPublic.searchVendorCostCenters.mockResolvedValueOnce({
        items: centers.map((vendorCostCenter) => ({ vendor: vendorProduct.vendorId, vendorProduct, vendorCostCenter })),
        pagination: { total: centers.length, page: 1, limit: 200 },
      });
      await service.searchVendorCandidatesForOrderItem(orderItemId, { manualBrowse: true }, { permissions: ['MAPPING:READ'] });
    }
    expect(colorReads).toBeLessThan(centers.length * 20);
  });

  test('manual candidate results preserve the MangoTee line for the SKU', async () => {
    vendorPublic.searchVendorCostCenters.mockResolvedValueOnce({
      items: [{
        vendor: { id: vendorId, code: 'MANGOTEE' },
        vendorProduct,
        vendorCostCenter: { ...costCenter, sku: 'CTS-AC-0008', productionLine: 'ALPHA' },
      }],
      pagination: { total: 1, page: 1, limit: 20 },
    });

    const result = await service.searchVendorCandidatesForOrderItem(orderItemId, { q: 'CTS-AC-0008' }, { permissions: ['MAPPING:READ'] });
    expect(result.items[0].vendorCostCenter).toMatchObject({ sku: 'CTS-AC-0008', productionLine: 'ALPHA' });
  });

  test('manual candidate browsing does not inherit normalized size or color', async () => {
    vendorPublic.listVendorProducts.mockResolvedValue({
      items: [vendorProduct, { ...vendorProduct, id: 'product-2', name: 'Product Two' }],
      pagination: { total: 2, page: 1, limit: 100 },
    });

    const result = await service.searchVendorCandidatesForOrderItem(orderItemId, {
      vendorId,
      manualBrowse: true,
      page: 1,
      limit: 100,
    }, { permissions: ['MAPPING:READ'] });

    expect(vendorPublic.searchVendorCostCenters).toHaveBeenCalledWith(expect.objectContaining({
      vendorId,
      page: 1,
      limit: 100,
    }));
    expect(result.products).toHaveLength(2);
    expect(vendorPublic.searchVendorCostCenters.mock.calls[0][0].size).toBeUndefined();
    expect(vendorPublic.searchVendorCostCenters.mock.calls[0][0].color).toBeUndefined();
    expect(customizationPublic.getOrderItemCustomizationView).not.toHaveBeenCalled();
    expect(mappingRuleService.buildNormalizedInputs).not.toHaveBeenCalled();
  });

  test('preview adds two-position print cost for TS2S config', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2508-TS2S-25022026-666',
    });
    catalogPublic.findListingBySku.mockResolvedValueOnce({
      ...listing,
      sku: 'J2508-TS2S-25022026-666',
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.skuMapping.configCode).toBe('TS2S');
    expect(result.costCenterCandidates[0].costEstimate).toMatchObject({
      totalAmount: 1528,
      signals: {
        configCode: 'TS2S',
        twoPosition: true,
      },
    });
    expect(result.costCenterCandidates[0].costEstimate.lines).toEqual(expect.arrayContaining([
      { code: 'TWO_POSITION_PRINT', label: 'Two-position print', amount: 200 },
    ]));
  });

  test('preview does not add priority shipping when priority production is declined', async () => {
    customizationPublic.getOrderItemCustomizationView.mockResolvedValueOnce({
      customerInputs: {
        options: [
          { label: 'Select Size', value: 'L' },
          { label: 'Text Color', value: 'Black' },
          { label: 'Priority Production', value: 'No, Thanks.' },
        ],
        texts: [],
        images: [],
      },
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.costCenterCandidates[0].costEstimate).toMatchObject({
      totalAmount: 1328,
      signals: {
        priority: false,
      },
    });
    expect(result.costCenterCandidates[0].costEstimate.lines).not.toEqual(expect.arrayContaining([
      { code: 'SHIPPING_DOMESTIC_ECONOMY', label: 'Domestic economy shipping', amount: 599 },
      { code: 'SHIPPING_PRIORITY_ECONOMY', label: 'Priority economy shipping', amount: 1299 },
      { code: 'PRIORITY_COST', label: 'Priority production', amount: 0 },
    ]));
  });

  test('preview returns blocked when order item is missing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce(null);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('ORDER_ITEM_NOT_FOUND');
    expect(catalogPublic.findListingBySku).not.toHaveBeenCalled();
  });

  test('preview blocks when listing is missing', async () => {
    catalogPublic.findListingBySku.mockResolvedValueOnce(null);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('LISTING_NOT_FOUND');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).not.toHaveBeenCalled();
  });

  test('preview can resolve vendor candidates from SKU config when listing is missing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2520-NK-280226-2206',
    });
    catalogPublic.findListingBySku.mockResolvedValueOnce(null);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010101',
      configCode: 'NK',
      productTypeAliases: ['NAPKINS'],
      productTypeGroupId: groupId,
      internalTemplateId: null,
    }]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.blockingReasons).not.toContain('LISTING_NOT_FOUND');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).toHaveBeenCalledWith(groupId);
    expect(result.productTypeGroupId).toBe(groupId);
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2520',
      configCode: 'NK',
      ruleId: '660000000000000000010101',
      productTypeGroupId: groupId,
    });
  });

  test('preview blocks when customization is not ready', async () => {
    customizationPublic.assertCustomizationReady.mockRejectedValueOnce(new Error('not ready'));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('CUSTOMIZATION_NOT_READY');
  });

  test('reuses a parsed customization view without loading the payload again', async () => {
    customizationPublic.getOrderItemCustomizationView.mockResolvedValueOnce({
      status: 'PARSED',
      customerInputs: { options: [], texts: [], images: [] },
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.checks.customization).toMatchObject({ ok: true, status: 'PARSED' });
    expect(customizationPublic.assertCustomizationReady).not.toHaveBeenCalled();
  });

  test('starts mapping reads before the order detail query resolves', async () => {
    let resolveOrder;
    orderPublic.findById.mockImplementationOnce(() => new Promise((resolve) => { resolveOrder = resolve; }));

    const preview = service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mappingRuleService.listActiveSkuNormalizeRulesForContext).toHaveBeenCalled();
    resolveOrder({});
    await preview;
  });

  test('select requires explicit selected vendor product and cost center', async () => {
    await expect(service.selectFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] }))
      .rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  test('select rejects selected cost center that does not belong to selected product', async () => {
    vendorPublic.listActiveVendorCostCentersByIds.mockResolvedValue([
      { ...costCenter, vendorProductId: '660000000000000000004999' },
    ]);
    await expect(service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
      details: { blockingReasons: ['SELECTED_VENDOR_COST_CENTER_INVALID'] },
    });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test.each([false, true])('manual select checks stock for the populated BurgerPrints vendor (worker: %s)', async (waitForSideEffects) => {
    vendorPublic.getVendorProductById.mockResolvedValueOnce({
      ...vendorProduct,
      vendorId: { _id: vendorId, code: 'BURGERPRINTS', status: 'ACTIVE' },
    });
    vendorPublic.filterAvailableVendorCostCenters.mockResolvedValueOnce([]);

    await expect(service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] }, { waitForSideEffects })).rejects.toMatchObject({
      statusCode: 409,
      message: 'BurgerPrints SKU is out of stock',
    });
    expect(vendorPublic.filterAvailableVendorCostCenters).toHaveBeenCalledWith(
      expect.objectContaining({ _id: vendorId }), [costCenter],
    );
    expect(vendorPublic.getVendorById).not.toHaveBeenCalled();
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test('manual select saves the choice without releasing fulfillment when customization is pending', async () => {
    customizationPublic.assertCustomizationReady.mockRejectedValueOnce(new Error('missing photo asset'));

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(result).toMatchObject({
      status: 'READY',
      blockingReasons: ['CUSTOMIZATION_NOT_READY'],
      checks: expect.objectContaining({ customization: { ok: false, status: 'NOT_READY' } }),
    });
    expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
  });

  test.each([
    ['legacy queue', { queued: true }, false],
    ['inline fallback', { queued: false }, false],
    ['durable handoff', { queued: false, durable: true }, true],
  ])('manual select refreshes fulfillment status once with %s', async (_mode, queueResult, durable) => {
    const config = require('../../../src/config');
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const previousDurableSetting = config.mapping.durableSideEffectsEnabled;
    config.mapping.durableSideEffectsEnabled = durable;
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects').mockResolvedValue(queueResult);
    try {
      const result = await service.selectFulfillmentPlan(orderItemId, {
        vendorProductId, vendorCostCenterId: costCenterId,
      }, { permissions: ['MAPPING:WRITE'] });
      expect(result.status).toBe('READY');
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
        orderId, orderItemId, triggerProduction: true, markReady: durable, deferOrderRefresh: !durable,
      }));
      expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledTimes(1);
      expect(orderPublic.refreshFulfillmentStatusesForOrder.mock.invocationCallOrder[0])
        .toBeLessThan(enqueue.mock.invocationCallOrder[0]);
      if (queueResult.queued) {
        expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
        await service.applyFulfillmentSideEffects(enqueue.mock.calls[0][0]);
      }
      expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledTimes(1);
      expect(orderPublic.updateCostCenterStatusForOrder).not.toHaveBeenCalled();
      expect(orderPublic.updatePsdStatusForOrder).not.toHaveBeenCalled();
      expect(orderPublic.markFulfillmentReady).toHaveBeenCalledTimes(durable ? 0 : 1);
      expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledTimes(durable ? 0 : 1);
      if (!durable) {
        expect(orderPublic.refreshFulfillmentStatusesForOrder.mock.invocationCallOrder[0])
          .toBeLessThan(orderPublic.markFulfillmentReady.mock.invocationCallOrder[0]);
      }
    } finally {
      config.mapping.durableSideEffectsEnabled = previousDurableSetting;
      enqueue.mockRestore();
    }
  });

  test('manual Apply worker still checks Production when Order reports a blocked readiness checklist', async () => {
    orderPublic.markFulfillmentReady.mockRejectedValueOnce(Object.assign(new Error('Order item is not ready for fulfillment'), {
      code: 'CONFLICT_ERROR', details: { ready: false, blockingReasons: ['ADDRESS_NOT_VALID'] },
    }));
    await service.applyFulfillmentSideEffects({
      orderId, orderItemId, markReady: true, triggerProduction: true, deferOrderRefresh: true,
      financeItemIds: [orderItemId], strict: true,
    });
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ system: true }));
  });

  test('manual Apply commits the selected plan, Orders projection and durable sync work without waiting for Finance or Production', async () => {
    const mongoose = require('mongoose');
    const requests = require('../../../src/modules/mapping/repositories/fulfillmentSideEffectRequest.repository');
    const session = { withTransaction: async (work) => work(), endSession: jest.fn() };
    const startSession = jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    const signal = jest.spyOn(require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service'), 'signalOrder')
      .mockResolvedValue({ queued: false });
    requests.hasManualRequest.mockResolvedValue(false);
    requests.request.mockResolvedValue({ orderId, manualApply: true, requestedVersion: 5 });
    try {
      const result = await service.selectFulfillmentPlan(orderItemId, {
        vendorProductId, vendorCostCenterId: costCenterId,
      }, { system: true }, { waitForSideEffects: true, backgroundSync: true });
      expect(result.backgroundSyncPending).toBe(true);
      expect(catalogPublic.getListingById).not.toHaveBeenCalled();
      expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.any(Object), { session });
      expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(orderId, orderItemId,
        expect.objectContaining({ fulfillmentPlan: expect.any(Object) }), expect.objectContaining({ session }));
      expect(requests.request).toHaveBeenCalledWith(expect.objectContaining({
        orderId, orderItemId, manualApply: true, financeItemIds: [orderItemId],
      }), { session });
      expect(financePublic.recalculateOrderItem).not.toHaveBeenCalled();
      expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
    } finally {
      startSession.mockRestore();
      signal.mockRestore();
    }
  });

  test.each([false, true])('manual select reads only the selected cost center and saves the plan (worker: %s)', async (waitForSideEffects) => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId,
        productTypeGroupId: groupId,
        internalTemplateId: templateId,
      },
    });
    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' }, { waitForSideEffects });

    expect(mappingRuleService.listActiveVendorRoutingRulesForContext).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorCostCentersByProductIds).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorCostCenters).not.toHaveBeenCalled();
    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledTimes(1);
    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledWith([costCenterId]);
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      orderId,
      listingId,
      internalTemplateId: templateId,
      productTypeGroupId: groupId,
      vendorProductId,
      vendorCostCenterId: costCenterId,
      checks: expect.objectContaining({
        vendorProducts: { ok: true, count: 1 },
        costCenters: { ok: true, count: 1 },
      }),
      resolvedBy: '660000000000000000009001',
      snapshot: expect.objectContaining({
        vendorProduct: expect.objectContaining({
          vendor: expect.objectContaining({
            id: vendorId,
            code: 'PRINTWAY',
            name: 'Printway',
          }),
        }),
        costEstimate: expect.objectContaining({
          totalAmount: 1328,
          lines: expect.arrayContaining([
            { code: 'BASE_COST', label: 'Base cost', amount: 1200 },
            { code: 'IMPORT_TAX', label: 'Import tax', amount: 28 },
          ]),
        }),
      }),
    }));
    expect(financePublic.recalculateOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ system: true }));
    expect(orderPublic.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      orderItemId,
      eventType: 'MANUAL_VENDOR_MATCHED',
      source: 'MAPPING',
      actorId: '660000000000000000009001',
      message: 'Manual vendor matched',
      metadata: expect.objectContaining({
        selectionMode: 'MANUAL',
        vendorProductId,
        vendorCostCenterId: costCenterId,
        vendorId,
        vendorName: 'Printway',
      }),
    }));
    expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      orderId,
      orderItemId,
      expect.objectContaining({
        fulfillmentPlan: expect.objectContaining({ status: 'READY', selectionMode: 'MANUAL' }),
        listing: expect.objectContaining({ id: listingId, defaultPsdTemplateAssetId: null }),
        listingVariant: expect.objectContaining({ id: listingVariantId, psdReadiness: { status: 'PRESENT' } }),
      }),
      { source: 'MAPPING' },
    );
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('MANUAL');
    expect(result.costEstimate.totalAmount).toBe(1328);
  });

  test.each([false, true])('refreshes finance for all changed shipping allocations (manual worker: %s)', async (backgroundJobsEnabled) => {
    const otherId = '660000000000000000001099';
    const makePlan = (id, economy) => ({
      orderItemId: id, status: 'READY', snapshot: {
        vendor: { id: vendorId }, costEstimate: {
          totalAmount: 1000 + economy,
          signals: { shippingProfile: 'domestic', shippingAdditionalUnitAmount: 200, quantity: 1 },
          lines: [{ code: 'BASE_COST', amount: 1000 }, { code: 'SHIPPING_ECONOMY', amount: economy }, { code: 'SHIPPING_ADDITIONAL', amount: 0 }],
        },
      },
    });
    orderPublic.listItemsByOrder.mockResolvedValue([item, { _id: otherId }]);
    repository.listByOrderItemIds.mockResolvedValue([makePlan(orderItemId, 500), makePlan(otherId, 300)]);
    const config = require('../../../src/config');
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const previous = [config.redis.enabled, config.backgroundJobsEnabled, config.mapping.durableSideEffectsEnabled];
    config.redis.enabled = true;
    config.backgroundJobsEnabled = backgroundJobsEnabled;
    config.mapping.durableSideEffectsEnabled = false;
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects')
      .mockResolvedValue(backgroundJobsEnabled ? { queued: false, durable: true } : { queued: true });
    try {
      const result = await service.selectFulfillmentPlan(orderItemId, { vendorProductId, vendorCostCenterId: costCenterId }, { permissions: ['MAPPING:WRITE'] });
      expect(result.status).toBe('READY');
      if (backgroundJobsEnabled) {
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
          orderItemId, markReady: true, triggerProduction: true,
          financeItemIds: expect.arrayContaining([orderItemId, otherId]),
        }));
        expect(financePublic.recalculateOrderItem).not.toHaveBeenCalled();
        expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
        expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
      } else {
        expect(enqueue.mock.calls[0][0]).not.toHaveProperty('financeItemIds');
        expect(financePublic.recalculateOrderItem).toHaveBeenCalledTimes(2);
        expect(financePublic.recalculateOrderItem).toHaveBeenCalledWith(otherId, expect.objectContaining({ system: true }));
      }
    } finally {
      [config.redis.enabled, config.backgroundJobsEnabled, config.mapping.durableSideEffectsEnabled] = previous;
      enqueue.mockRestore();
    }
  });

  test('a failed status refresh retains durable manual Apply work for recovery', async () => {
    const config = require('../../../src/config');
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const previous = [config.redis.enabled, config.backgroundJobsEnabled];
    config.redis.enabled = true;
    config.backgroundJobsEnabled = true;
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects')
      .mockResolvedValue({ durable: true, queued: false });
    const failure = new Error('status refresh unavailable');
    orderPublic.refreshFulfillmentStatusesForOrder.mockRejectedValueOnce(failure);
    try {
      await expect(service.selectFulfillmentPlan(orderItemId, {
        vendorProductId, vendorCostCenterId: costCenterId,
      }, { permissions: ['MAPPING:WRITE'] })).rejects.toThrow(failure);
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
        orderItemId, financeItemIds: [orderItemId], deferOrderRefresh: false,
      }));
      expect(financePublic.recalculateOrderItem).not.toHaveBeenCalled();
    } finally {
      [config.redis.enabled, config.backgroundJobsEnabled] = previous;
      enqueue.mockRestore();
    }
  });

  test('manual-plan recheck keeps the global Finance queue behavior with workers enabled', async () => {
    const config = require('../../../src/config');
    const previous = [config.redis.enabled, config.backgroundJobsEnabled, config.finance.durableRecalculationEnabled];
    config.redis.enabled = true;
    config.backgroundJobsEnabled = true;
    config.finance.durableRecalculationEnabled = true;
    repository.findByOrderItem.mockResolvedValue({
      orderItemId, status: 'READY', selectionMode: 'MANUAL', vendorProductId, vendorCostCenterId: costCenterId,
    });
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects').mockResolvedValue({ queued: false, durable: true });
    financePublic.requestSnapshotRecalculation.mockResolvedValue({ persisted: true, queued: false });
    try {
      await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });
      expect(financePublic.requestSnapshotRecalculation).toHaveBeenCalledWith({ orderItemId, reason: 'FULFILLMENT_PLAN_UPDATED' });
      expect(financePublic.recalculateOrderItem).not.toHaveBeenCalled();
      expect(enqueue.mock.calls[0][0]).not.toHaveProperty('financeItemIds');
    } finally {
      [config.redis.enabled, config.backgroundJobsEnabled, config.finance.durableRecalculationEnabled] = previous;
      enqueue.mockRestore();
    }
  });

  test('recheck loads detailed cost centers only for high-confidence matches', async () => {
    vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds.mockResolvedValue([
      { ...costCenter, _id: '660000000000000000005002', sku: 'OTHER-SKU', standardSize: 'S' },
      costCenter,
    ]);

    await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    expect(vendorPublic.listActiveVendorCostCentersByIds).toHaveBeenCalledWith([costCenterId]);
  });

  test.each([
    ['https://m.media-amazon.com/images/I/preview.jpg', 'https://m.media-amazon.com/images/I/preview.jpg'],
    [null, 'https://res.cloudinary.com/lng/listing-main.jpg'],
  ])('syncs the workbench listing image with catalog preview %s', async (previewImageUrl, expectedImageUrl) => {
    catalogPublic.getListingById.mockResolvedValue({
      ...listing,
      previewImageUrl,
      productImageUrl: 'https://res.cloudinary.com/lng/listing-main.jpg',
    });

    await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(catalogPublic.getListingById).toHaveBeenCalledWith(listingId);
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      orderId,
      orderItemId,
      expect.objectContaining({
        listing: expect.objectContaining({
          productImageUrl: expectedImageUrl,
        }),
      }),
      { source: 'MAPPING' },
    );
  });

  test('does not overwrite existing workbench listing when fulfillment plan has no listing', async () => {
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      sku: 'UNKNOWN-SKU-WITHOUT-LISTING',
      asin: 'B0UNKNOWN',
    });
    catalogPublic.findListingBySku.mockResolvedValue(null);
    catalogPublic.findListingForOrderItem = jest.fn().mockResolvedValue(null);

    await service.recheckFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:WRITE'] });

    const updateCalls = orderPublic.updateOrderWorkbenchItem.mock.calls.filter(([callOrderId, callItemId]) => (
      callOrderId === orderId && callItemId === orderItemId
    ));
    expect(updateCalls.length).toBeGreaterThan(0);
    const lastUpdateCall = updateCalls[updateCalls.length - 1];
    expect(lastUpdateCall[2]).not.toHaveProperty('listing');
  });

  test('manual select persists a vendor choice when SKU config is ambiguous and listing is missing', async () => {
    orderPublic.findItemById.mockResolvedValue({
      ...item,
      sku: 'J2520-TS2S-110326-1113',
    });
    catalogPublic.findListingBySku.mockResolvedValue(null);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValue([
      { _id: '660000000000000000010003', configCode: 'TS2S', productTypeAliases: ['UNISEX T-SHIRT'], productTypeGroupId: groupId },
      { _id: '660000000000000000010004', configCode: 'TS2S', productTypeAliases: ['CREWNECK SWEATSHIRT'], productTypeGroupId: selectedGroupId },
    ]);

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      listingId: null,
      internalTemplateId: null,
      productTypeGroupId: groupId,
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }));
    expect(catalogPublic.findOrCreateListingForOrderItem).not.toHaveBeenCalled();
    expect(catalogPublic.findOrCreateDraftListingForOrderItem).not.toHaveBeenCalled();
    expect(orderPublic.updateItemListingId).not.toHaveBeenCalled();
    expect(orderPublic.markFulfillmentReady).toHaveBeenCalledWith(orderItemId);
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('MANUAL');
  });

  test('manual select persists an active vendor choice when the Listing has no variant and the vendor product has no product type', async () => {
    catalogPublic.resolveListingVariant.mockResolvedValueOnce(null);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([]);
    vendorPublic.getVendorProductById.mockResolvedValueOnce({ ...vendorProduct, productTypeGroupId: null });
    orderPublic.findById.mockResolvedValueOnce({ orderedAt: new Date('2026-09-16T20:39:27.000Z') });
    vendorPublic.selectCostRate.mockImplementationOnce((_costCenter, orderedAt) => {
      if (!orderedAt) throw new Error('orderedAt is required for manual cost selection');
      return {};
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      productTypeGroupId: null,
      vendorProductId,
      vendorCostCenterId: costCenterId,
      blockingReasons: ['LISTING_VARIANT_NOT_FOUND'],
    }));
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('MANUAL');
  });

  test('manual select auto-creates production task with system handoff context after READY plan is saved', async () => {
    const authContext = { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' };

    await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, authContext);

    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      ...authContext,
      system: true,
      source: 'MAPPING',
    }));
    expect(logger.info).toHaveBeenCalledWith('Auto production task trigger completed', expect.objectContaining({
      orderItemId,
      durationMs: expect.any(Number),
    }));
  });

  test('manual select still returns READY when production auto-trigger fails', async () => {
    productionPublic.createOrRecheckTaskForOrderItem.mockRejectedValueOnce(new Error('production unavailable'));

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(result.status).toBe('READY');
    expect(logger.warn).toHaveBeenCalledWith('Auto production task trigger skipped', expect.objectContaining({
      orderItemId,
      error: expect.any(Error),
    }));
  });

  test('manual select refreshes existing READY plan when same selection is repeated', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: {
        costEstimate: {
          currency: 'USD',
          totalAmount: 999,
          lines: [{ code: 'BASE_COST', label: 'Base cost', amount: 999 }],
          signals: { configCode: 'OLD', twoSided: false, embroidery: false, priority: false },
        },
      },
      blockingReasons: [],
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      resolvedBy: '660000000000000000009001',
      snapshot: expect.objectContaining({
        costEstimate: expect.objectContaining({
          totalAmount: 1328,
          lines: expect.arrayContaining([
            { code: 'BASE_COST', label: 'Base cost', amount: 1200 },
          ]),
        }),
      }),
    }));
    expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('MANUAL');
    expect(result.costEstimate.totalAmount).toBe(1328);
  });

  test('manual select returns existing CONFIRMED plan when same selection is repeated', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'CONFIRMED',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: {
        costEstimate: {
          currency: 'USD',
          totalAmount: 999,
          lines: [{ code: 'BASE_COST', label: 'Base cost', amount: 999 }],
          signals: { configCode: 'OLD', twoSided: false, embroidery: false, priority: false },
        },
      },
      blockingReasons: [],
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] });

    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
    expect(result.status).toBe('CONFIRMED');
    expect(result.costEstimate.totalAmount).toBe(999);
  });

  test('manual select overrides existing AUTO READY plan with a different vendor selection', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'READY',
      selectionMode: 'AUTO',
      vendorProductId: '660000000000000000004777',
      vendorCostCenterId: '660000000000000000005777',
      snapshot: {},
      blockingReasons: [],
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      resolvedBy: '660000000000000000009001',
    }));
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('MANUAL');
  });

  test('manual select can override resolved product type with selected vendor product group', async () => {
    const overrideGroupId = '660000000000000000003777';
    vendorPublic.getVendorProductById.mockResolvedValueOnce({
      ...vendorProduct,
      productTypeGroupId: overrideGroupId,
    });
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId,
        productTypeGroupId: groupId,
        internalTemplateId: templateId,
      },
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      productTypeGroupId: overrideGroupId,
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }));
    expect(result.status).toBe('READY');
  });

  test.each([false, true])('manual select overrides existing MANUAL READY plan before vendor send (wait: %s)', async (waitForSideEffects) => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: '660000000000000000005999',
      snapshot: {},
      blockingReasons: [],
    });

    const config = require('../../../src/config');
    const queue = require('../../../src/modules/mapping/services/fulfillmentSideEffectQueue.service');
    const previous = [config.redis.enabled, config.finance.durableRecalculationEnabled, config.mapping.durableSideEffectsEnabled];
    const enqueue = jest.spyOn(queue, 'enqueueFulfillmentSideEffects').mockResolvedValue({ queued: true });
    if (waitForSideEffects) [config.redis.enabled, config.finance.durableRecalculationEnabled, config.mapping.durableSideEffectsEnabled] = [true, true, true];
    let result;
    try {
      result = await service.selectFulfillmentPlan(orderItemId, {
        vendorProductId,
        vendorCostCenterId: costCenterId,
      }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' }, { waitForSideEffects });
      if (waitForSideEffects) {
        expect(financePublic.recalculateOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ system: true }));
        expect(financePublic.requestSnapshotRecalculation).not.toHaveBeenCalled();
        expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
        expect(productionPublic.createOrRecheckTaskForOrderItem).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      }
    } finally {
      [config.redis.enabled, config.finance.durableRecalculationEnabled, config.mapping.durableSideEffectsEnabled] = previous;
      enqueue.mockRestore();
    }

    expect(productionPublic.prepareForMappingOverride).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      system: true,
      source: 'MAPPING_OVERRIDE',
    }));
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }));
    expect(productionPublic.restartForVendorChange).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      system: true,
      source: 'MAPPING_OVERRIDE',
    }), { includeDisplayDetails: false });
    expect(result.status).toBe('READY');
  });

  test('manual select after vendor rematch triggers production restart', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'BLOCKED',
      selectionMode: null,
      vendorProductId: null,
      vendorCostCenterId: null,
      snapshot: {},
      blockingReasons: ['VENDOR_REMATCH_REQUIRED'],
    });

    const result = await service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'], accountId: '660000000000000000009001' });

    expect(productionPublic.restartForVendorChange).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      system: true,
      source: 'MAPPING_OVERRIDE',
    }), { includeDisplayDetails: false });
    expect(result.status).toBe('READY');
  });

  test('resetFulfillmentPlanForVendorRematch resets plan and refreshes order fulfillment statuses', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderId,
      orderItemId,
      shopId,
      status: 'READY',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: { vendorCostCenter: { id: costCenterId } },
    });
    repository.upsertByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderId,
      orderItemId,
      shopId,
      status: 'BLOCKED',
      vendorProductId: null,
      vendorCostCenterId: null,
      blockingReasons: ['VENDOR_REMATCH_REQUIRED'],
      snapshot: { vendor: null, vendorProduct: null, vendorCostCenter: null, costEstimate: null },
    });

    const result = await service.resetFulfillmentPlanForVendorRematch(orderItemId, { permissions: ['MAPPING:WRITE'] });

    expect(result.status).toBe('BLOCKED');
    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'BLOCKED',
      vendorProductId: null,
      vendorCostCenterId: null,
      blockingReasons: ['VENDOR_REMATCH_REQUIRED'],
    }));
    expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
  });

  test('manual select rejects existing MANUAL READY plan when production guard blocks override', async () => {
    productionPublic.prepareForMappingOverride.mockRejectedValueOnce(Object.assign(new Error('sent'), {
      statusCode: 409,
      code: 'CONFLICT_ERROR',
      details: { status: 'SENT_TO_VENDOR' },
    }));
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderItemId,
      status: 'READY',
      selectionMode: 'MANUAL',
      vendorProductId,
      vendorCostCenterId: '660000000000000000005999',
      snapshot: {},
      blockingReasons: [],
    });

    await expect(service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test('out-of-stock normalized input blocks preview and confirm', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'COLOR',
        value: 'ASH',
        originalLabel: 'Product Type & Color',
        originalValue: 'Unisex T-Shirt / Ash (Out of Stock)',
        confidence: 'HIGH',
        reason: 'OUT_OF_STOCK_HEURISTIC',
        source: 'HEURISTIC',
        ruleId: null,
        flags: { outOfStock: true },
      }],
      blockingReasons: ['SELECTED_OPTION_OUT_OF_STOCK'],
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('SELECTED_OPTION_OUT_OF_STOCK');

    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'COLOR',
        value: 'ASH',
        originalLabel: 'Product Type & Color',
        originalValue: 'Unisex T-Shirt / Ash (Out of Stock)',
        confidence: 'HIGH',
        reason: 'OUT_OF_STOCK_HEURISTIC',
        source: 'HEURISTIC',
        ruleId: null,
        flags: { outOfStock: true },
      }],
      blockingReasons: ['SELECTED_OPTION_OUT_OF_STOCK'],
    });

    await expect(service.selectFulfillmentPlan(orderItemId, {
      vendorProductId,
      vendorCostCenterId: costCenterId,
    }, { permissions: ['MAPPING:WRITE'] })).rejects.toMatchObject({
      statusCode: 409,
      details: {
        blockingReasons: expect.arrayContaining(['SELECTED_OPTION_OUT_OF_STOCK']),
        checks: expect.objectContaining({
          vendorProducts: { ok: true, count: 1 },
          costCenters: { ok: true, count: 1 },
        }),
      },
    });
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
  });

  test.each([{}, { manualApply: true }])('resolve still auto-matches with options %j', async (options) => {
    const result = await service.resolveFulfillmentPlan(orderItemId, options, {
      permissions: ['MAPPING:WRITE'],
      accountId: '660000000000000000009001',
    });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'AUTO',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      snapshot: expect.objectContaining({
        costEstimate: expect.objectContaining({ totalAmount: 1328 }),
      }),
    }));
    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('AUTO');
    expect(mappingRuleService.listActiveVendorRoutingRulesForContext).toHaveBeenCalled();
  });

  test('resolve auto keeps same READY plan but retries production handoff', async () => {
    repository.findByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderId,
      orderItemId,
      shopId,
      status: 'READY',
      selectionMode: 'AUTO',
      vendorProductId,
      vendorCostCenterId: costCenterId,
    });

    const result = await service.resolveFulfillmentPlan(orderItemId, {}, {
      permissions: ['MAPPING:WRITE'],
      accountId: '660000000000000000009001',
    });

    expect(result.status).toBe('READY');
    expect(result.selectionMode).toBe('AUTO');
    expect(repository.upsertByOrderItem).not.toHaveBeenCalled();
    expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({ source: 'MAPPING' }));
  });

  test('resolve auto-saves vendor match without releasing fulfillment when customization is not ready', async () => {
    customizationPublic.assertCustomizationReady.mockRejectedValueOnce(new Error('missing photo asset'));

    const result = await service.resolveFulfillmentPlan(orderItemId, {}, {
      permissions: ['MAPPING:WRITE'],
      accountId: '660000000000000000009001',
    });

    expect(repository.upsertByOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      status: 'READY',
      selectionMode: 'AUTO',
      vendorProductId,
      vendorCostCenterId: costCenterId,
      blockingReasons: ['CUSTOMIZATION_NOT_READY'],
      checks: expect.objectContaining({
        customization: { ok: false, status: 'NOT_READY' },
      }),
    }));
    expect(orderPublic.refreshFulfillmentStatusesForOrder).toHaveBeenCalledWith(orderId);
    expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      system: true,
      source: 'MAPPING',
    }));
    expect(result.status).toBe('READY');
    expect(result.blockingReasons).toContain('CUSTOMIZATION_NOT_READY');
  });

  test('resolve auto-creates production task after AUTO READY plan is saved', async () => {
    const authContext = {
      permissions: ['MAPPING:WRITE'],
      accountId: '660000000000000000009001',
    };

    await service.resolveFulfillmentPlan(orderItemId, {}, authContext);

    expect(productionPublic.createOrRecheckTaskForOrderItem).toHaveBeenCalledWith(orderItemId, expect.objectContaining({
      ...authContext,
      system: true,
      source: 'MAPPING',
    }));
  });

  test('preview resolves vendor candidates from normalized product type selection', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'PRODUCT_TYPE',
        value: 'UNISEX T-SHIRT',
        originalLabel: 'Select Product Type & Color',
        originalValue: 'Unisex T-Shirt/Dark Heather',
        confidence: 'HIGH',
        reason: 'COMBINED_PRODUCT_COLOR',
        source: 'HEURISTIC',
        ruleId: null,
        flags: { outOfStock: false },
      }],
      blockingReasons: [],
    });
    catalogPublic.findProductTypeGroupByCode.mockResolvedValueOnce({
      _id: selectedGroupId,
      code: 'UNISEX_T_SHIRT',
      name: 'Unisex T-shirt',
      status: 'ACTIVE',
    });

    await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findProductTypeGroupByCode).toHaveBeenCalledWith('UNISEX_T_SHIRT');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).toHaveBeenCalledWith(selectedGroupId);
    expect(mappingRuleService.listActiveVendorRoutingRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      productTypeGroupId: selectedGroupId,
    }));
  });

  test('preview auto-matches vendor from combined product type slash color customization', async () => {
    const ashCostCenterId = '660000000000000000005401';
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [
        {
          semanticRole: 'PRODUCT_TYPE',
          value: 'UNISEX T-SHIRT',
          originalLabel: 'Select Product Type / Color',
          originalValue: 'Unisex T-Shirt/Ash',
          confidence: 'HIGH',
          reason: 'COMBINED_PRODUCT_COLOR',
          source: 'HEURISTIC',
          ruleId: null,
        },
        {
          semanticRole: 'COLOR',
          value: 'ASH',
          originalLabel: 'Select Product Type / Color',
          originalValue: 'Unisex T-Shirt/Ash',
          confidence: 'HIGH',
          reason: 'COMBINED_PRODUCT_COLOR',
          source: 'HEURISTIC',
          ruleId: null,
        },
        {
          semanticRole: 'SIZE',
          value: 'M',
          originalLabel: 'Select Size',
          originalValue: 'M',
          confidence: 'HIGH',
          reason: 'LABEL_HEURISTIC',
          source: 'HEURISTIC',
          ruleId: null,
        },
      ],
      blockingReasons: [],
    });
    catalogPublic.findProductTypeGroupByCode.mockResolvedValueOnce({
      _id: selectedGroupId,
      code: 'UNISEX_T_SHIRT',
      name: 'Unisex T-Shirt',
      status: 'ACTIVE',
    });
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([{
      ...vendorProduct,
      productTypeGroupId: selectedGroupId,
    }]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([{
      ...costCenter,
      _id: ashCostCenterId,
      standardSize: 'M',
      standardColor: 'ASH',
      baseCostAmount: 777,
    }]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(true);
    expect(result.autoMatch).toMatchObject({
      vendorProductId,
      vendorCostCenterId: ashCostCenterId,
      confidence: 'HIGH',
    });
    expect(result.costCenterCandidates[0]).toMatchObject({
      id: ashCostCenterId,
      matchReasons: expect.arrayContaining(['STANDARD_SIZE', 'STANDARD_COLOR']),
      confidence: 'HIGH',
    });
  });

  test('preview canonicalizes SKU before listing lookup and config parsing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2508-L-DM-260526-3979',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010004',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'SIZE',
      appliesWhenValues: ['S', 'M', 'L', 'XL'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 1,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2508-DM-260526-3979' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2508-DM-260526-3979',
    }));
    expect(mappingRuleService.listActiveSkuConfigRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      configCode: 'DM',
    }));
    expect(result.skuNormalization).toMatchObject({
      originalSku: 'J2508-L-DM-260526-3979',
      canonicalSku: 'J2508-DM-260526-3979',
      removedSegments: [{ index: 1, value: 'L', role: 'SIZE' }],
    });
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2508',
      configCode: 'DM',
      dateCode: '260526',
      sequence: '3979',
    });
  });

  test('preview removes stray segment before config code and parses real config', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2501-Z-TS1S-32132-33',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010033',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'OTHER',
      appliesWhenValues: ['Z'],
      outputAction: 'REPLACE_SEGMENT',
      replacementValue: 'X',
      priority: 1,
      status: 'ACTIVE',
    }, {
      _id: '660000000000000000010034',
      configCode: 'TS1S',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'OTHER',
      appliesWhenValues: ['Z'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 100,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2501-TS1S-32132-33' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2501-TS1S-32132-33',
    }));
    expect(mappingRuleService.listActiveSkuConfigRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      configCode: 'TS1S',
    }));
    expect(mappingRuleService.listActiveSkuNormalizeRulesForContext).toHaveBeenCalledWith(expect.not.objectContaining({
      configCode: expect.anything(),
    }));
    expect(result.skuNormalization).toMatchObject({
      originalSku: 'J2501-Z-TS1S-32132-33',
      canonicalSku: 'J2501-TS1S-32132-33',
      removedSegments: [{ index: 1, value: 'Z', role: 'OTHER' }],
    });
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2501',
      configCode: 'TS1S',
      dateCode: '32132',
      sequence: '33',
    });
  });

  test('preview removes country segment with config-scoped SKU normalize rule', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2504-L-TS1S-US-050226-1',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010012',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'SIZE',
      appliesWhenValues: ['L'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 0,
      status: 'ACTIVE',
    }, {
      _id: '660000000000000000010013',
      configCode: 'TS1S',
      patternType: 'SEGMENT',
      segmentIndex: 2,
      segmentRole: 'CONFIG',
      appliesWhenValues: ['TS1S'],
      outputAction: 'REPLACE_SEGMENT',
      replacementValue: 'TS2S',
      priority: 1,
      status: 'ACTIVE',
    }, {
      _id: '660000000000000000010014',
      configCode: 'TS1S',
      patternType: 'SEGMENT',
      segmentIndex: 3,
      segmentRole: 'COUNTRY',
      appliesWhenValues: ['US'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 2,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2504-TS2S-050226-1' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(mappingRuleService.listActiveSkuNormalizeRulesForContext).toHaveBeenCalledWith(expect.not.objectContaining({
      configCode: expect.anything(),
    }));
    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2504-TS2S-050226-1',
    }));
    expect(result.skuNormalization).toMatchObject({
      originalSku: 'J2504-L-TS1S-US-050226-1',
      canonicalSku: 'J2504-TS2S-050226-1',
      removedSegments: [
        { index: 3, value: 'US', role: 'COUNTRY' },
        { index: 1, value: 'L', role: 'SIZE' },
      ],
    });
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2504',
      configCode: 'TS2S',
      dateCode: '050226',
      sequence: '1',
    });
  });

  test('preview preserves raw segment indices across multiple generic removals', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2504-L-TS1S-US-050226-1',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010015',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'SIZE',
      appliesWhenValues: ['L'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 1,
      status: 'ACTIVE',
    }, {
      _id: '660000000000000000010016',
      patternType: 'SEGMENT',
      segmentIndex: 3,
      segmentRole: 'COUNTRY',
      appliesWhenValues: ['US'],
      outputAction: 'REMOVE_SEGMENT',
      priority: 2,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2504-TS1S-050226-1' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.skuNormalization).toMatchObject({
      canonicalSku: 'J2504-TS1S-050226-1',
      removedSegments: [
        { index: 1, value: 'L', role: 'SIZE' },
        { index: 3, value: 'US', role: 'COUNTRY' },
      ],
    });
  });

  test('preview replaces SKU config segment before listing lookup and config parsing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2508-TS1S-25022026-666',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010024',
      patternType: 'SEGMENT',
      segmentIndex: 1,
      segmentRole: 'CONFIG',
      appliesWhenValues: ['TS1S'],
      outputAction: 'REPLACE_SEGMENT',
      replacementValue: 'TS2S',
      priority: 1,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2508-TS2S-25022026-666' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2508-TS2S-25022026-666',
    }));
    expect(mappingRuleService.listActiveSkuConfigRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      configCode: 'TS2S',
    }));
    expect(result.skuNormalization).toMatchObject({
      originalSku: 'J2508-TS1S-25022026-666',
      canonicalSku: 'J2508-TS2S-25022026-666',
      replacedSegments: [{ index: 1, from: 'TS1S', to: 'TS2S', role: 'CONFIG' }],
    });
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2508',
      configCode: 'TS2S',
      dateCode: '25022026',
      sequence: '666',
    });
  });

  test('preview replaces SKU employee segment', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2508-TS1S-25022026-666',
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010025',
      patternType: 'SEGMENT',
      segmentIndex: 0,
      segmentRole: 'EMPLOYEE',
      appliesWhenValues: ['J2508'],
      outputAction: 'REPLACE_SEGMENT',
      replacementValue: 'J2512',
      priority: 1,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2508-TS1S-25022026-666' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2508-TS1S-25022026-666',
    }));
    expect(result.skuNormalization).toMatchObject({
      canonicalSku: 'J2512-TS1S-25022026-666',
      replacedSegments: [{ index: 0, from: 'J2508', to: 'J2512', role: 'EMPLOYEE' }],
    });
  });

  test('rechecks seller-normalized orders using their original catalog SKU', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2512-TS1S-25022026-666',
      externalData: { originalSku: 'J2508-TS1S-25022026-666' },
    });
    mappingRuleService.listActiveSkuNormalizeRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010025',
      patternType: 'SEGMENT',
      segmentIndex: 0,
      segmentRole: 'EMPLOYEE',
      appliesWhenValues: ['J2508'],
      outputAction: 'REPLACE_SEGMENT',
      replacementValue: 'J2512',
      priority: 1,
      status: 'ACTIVE',
    }]);
    catalogPublic.findListingBySku.mockImplementationOnce(async ({ sku }) => (
      sku === 'J2508-TS1S-25022026-666' ? { ...listing, sku } : null
    ));

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findListingBySku).toHaveBeenCalledWith(expect.objectContaining({
      sku: 'J2508-TS1S-25022026-666',
    }));
    expect(result.skuNormalization).toMatchObject({
      canonicalSku: 'J2512-TS1S-25022026-666',
      replacedSegments: [{ index: 0, from: 'J2508', to: 'J2512', role: 'EMPLOYEE' }],
    });
  });

  test('preview resolves product type from SKU config rule before listing fallback', async () => {
    const skuItem = {
      ...item,
      sku: 'J2522-TS1S-070326-109',
    };
    orderPublic.findItemById.mockResolvedValueOnce(skuItem);
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'PRODUCT_TYPE',
        value: 'COMFORT COLOR T-SHIRT',
        originalLabel: 'Select Product Type',
        originalValue: 'Comfort Color T-Shirt',
        confidence: 'HIGH',
        reason: 'LABEL_HEURISTIC',
        source: 'HEURISTIC',
        ruleId: null,
      }],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      {
        _id: '660000000000000000010003',
        configCode: 'TS1S',
        productTypeAliases: ['UNISEX T-SHIRT'],
        productTypeGroupId: groupId,
        internalTemplateId: null,
      },
      {
        _id: '660000000000000000010004',
        configCode: 'TS1S',
        productTypeAliases: ['COMFORT COLOR T-SHIRT'],
        productTypeGroupId: selectedGroupId,
        internalTemplateId: '660000000000000000002099',
      },
    ]);
    catalogPublic.getInternalTemplateById.mockResolvedValueOnce({
      _id: '660000000000000000002099',
      code: 'TS1S_COMFORT_COLOR',
      name: 'Comfort Color Template',
      status: 'ACTIVE',
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(mappingRuleService.listActiveSkuConfigRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      configCode: 'TS1S',
      shopId,
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
    }));
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).toHaveBeenCalledWith(selectedGroupId);
    expect(result.skuMapping).toMatchObject({
      employeeCode: 'J2522',
      configCode: 'TS1S',
      ruleId: '660000000000000000010004',
      productTypeGroupId: selectedGroupId,
      internalTemplateId: '660000000000000000002099',
      matchedAlias: 'COMFORT COLOR T-SHIRT',
      ambiguous: false,
    });
    expect(result.productTypeGroupId).toBe(selectedGroupId);
  });

  test('preview prefers listing variant template over SKU rule template and normalizes with final template', async () => {
    const listingTemplateId = '660000000000000000002011';
    const skuRuleTemplateId = '660000000000000000002099';
    const listingTemplate = {
      _id: listingTemplateId,
      code: 'LISTING_TEMPLATE',
      requiredFields: [{ key: 'customName', label: 'Custom Name', required: true }],
    };
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2522-TS1S-070326-109',
    });
    catalogPublic.findListingBySku.mockResolvedValueOnce({ ...listing, sku: 'J2522-TS1S-070326-109' });
    catalogPublic.resolveListingVariant.mockResolvedValueOnce({
      source: 'VARIANT',
      listing,
      variant: {
        _id: listingVariantId,
        listingId,
        productTypeGroupId: groupId,
        internalTemplateId: listingTemplateId,
      },
    });
    catalogPublic.getInternalTemplateById.mockResolvedValueOnce(listingTemplate);
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([{
      _id: '660000000000000000010099',
      configCode: 'TS1S',
      productTypeAliases: [],
      productTypeGroupId: groupId,
      internalTemplateId: skuRuleTemplateId,
    }]);
    mappingRuleService.buildNormalizedInputs
      .mockResolvedValueOnce({
        normalizedInputs: [{
          semanticRole: 'SIZE',
          value: 'L',
          originalLabel: 'Select Size',
          originalValue: 'L',
          confidence: 'HIGH',
          reason: 'LABEL_HEURISTIC',
          source: 'HEURISTIC',
          ruleId: null,
        }],
        blockingReasons: [],
      });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.internalTemplate).toMatchObject({ id: listingTemplateId, code: 'LISTING_TEMPLATE' });
    expect(result.skuMapping.internalTemplateId).toBe(skuRuleTemplateId);
    expect(mappingRuleService.buildNormalizedInputs).toHaveBeenCalledTimes(2);
    expect(mappingRuleService.buildNormalizedInputs.mock.calls[1][0]).toMatchObject({
      internalTemplate: listingTemplate,
    });
  });

  test('preview blocks ambiguous SKU config when product type signal is missing', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2522-TS1S-070326-109',
    });
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      { _id: '660000000000000000010003', configCode: 'TS1S', productTypeAliases: ['UNISEX T-SHIRT'], productTypeGroupId: groupId },
      { _id: '660000000000000000010004', configCode: 'TS1S', productTypeAliases: ['COMFORT COLOR T-SHIRT'], productTypeGroupId: selectedGroupId },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.ready).toBe(false);
    expect(result.blockingReasons).toContain('SKU_CONFIG_AMBIGUOUS');
    expect(result.skuMapping).toMatchObject({
      configCode: 'TS1S',
      ambiguous: true,
    });
  });

  test('preview selects the SKU config whose product group matches the resolved product type', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2522-TS1S-070326-109',
    });
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'PRODUCT_TYPE',
        value: 'UNISEX T-SHIRT',
        originalLabel: 'Select Product Type & Color',
        originalValue: 'Unisex T-Shirt/Black',
        confidence: 'HIGH',
      }],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      { _id: '660000000000000000010201', configCode: 'TS1S', productTypeGroupId: groupId, priority: 100 },
      { _id: '660000000000000000010202', configCode: 'TS1S', productTypeGroupId: selectedGroupId, priority: 100 },
    ]);
    catalogPublic.findProductTypeGroupByCode.mockResolvedValueOnce({
      _id: selectedGroupId,
      code: 'UNISEX_T_SHIRT',
      status: 'ACTIVE',
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.blockingReasons).not.toContain('SKU_CONFIG_AMBIGUOUS');
    expect(result.skuMapping).toMatchObject({
      ruleId: '660000000000000000010202',
      productTypeGroupId: selectedGroupId,
      ambiguous: false,
    });
  });

  test('preview selects platform SKU config over global when product type signal is missing', async () => {
    const globalRule = {
      _id: '660000000000000000010103',
      configCode: 'NK',
      productTypeGroupId: groupId,
      internalTemplateId: null,
      priority: 100,
    };
    const platformRule = {
      _id: '660000000000000000010104',
      salesChannelCode: 'AMAZON',
      configCode: 'NK',
      productTypeGroupId: selectedGroupId,
      internalTemplateId: null,
      priority: 100,
    };
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2520-NK-280226-2206',
    });
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([globalRule, platformRule]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.blockingReasons).not.toContain('SKU_CONFIG_AMBIGUOUS');
    expect(result.skuMapping).toMatchObject({
      ruleId: platformRule._id,
      productTypeGroupId: selectedGroupId,
      ambiguous: false,
    });
  });

  test('preview selects shop SKU config over platform and global rules', async () => {
    const shopRule = {
      _id: '660000000000000000010105',
      shopId,
      salesChannelCode: 'AMAZON',
      configCode: 'NK',
      productTypeGroupId: selectedGroupId,
      internalTemplateId: null,
      priority: 100,
    };
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2520-NK-280226-2206',
    });
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      {
        _id: '660000000000000000010106',
        configCode: 'NK',
        productTypeGroupId: groupId,
        internalTemplateId: null,
        priority: 100,
      },
      {
        _id: '660000000000000000010107',
        salesChannelCode: 'AMAZON',
        configCode: 'NK',
        productTypeGroupId: groupId,
        internalTemplateId: null,
        priority: 100,
      },
      shopRule,
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.blockingReasons).not.toContain('SKU_CONFIG_AMBIGUOUS');
    expect(result.skuMapping).toMatchObject({
      ruleId: shopRule._id,
      productTypeGroupId: selectedGroupId,
      ambiguous: false,
    });
  });

  test('preview does not mark duplicate same-target SKU config rules as ambiguous', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2520-NK-280226-2206',
    });
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    mappingRuleService.listActiveSkuConfigRulesForContext.mockResolvedValueOnce([
      {
        _id: '660000000000000000010108',
        configCode: 'NK',
        productTypeGroupId: groupId,
        internalTemplateId: templateId,
        priority: 100,
      },
      {
        _id: '660000000000000000010109',
        configCode: 'NK',
        productTypeGroupId: groupId,
        internalTemplateId: templateId,
        priority: 100,
      },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.blockingReasons).not.toContain('SKU_CONFIG_AMBIGUOUS');
    expect(result.skuMapping).toMatchObject({
      productTypeGroupId: groupId,
      internalTemplateId: templateId,
      ambiguous: false,
    });
  });

  test('preview resolves product type by exact candidate codes before regex', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [{
        semanticRole: 'PRODUCT_TYPE',
        value: 'COMFORT COLORS T-SHIRT',
        originalLabel: 'Select Product Type',
        originalValue: 'Comfort Colors T-Shirt',
        confidence: 'HIGH',
        reason: 'LABEL_HEURISTIC',
        source: 'HEURISTIC',
        ruleId: null,
        flags: { outOfStock: false },
      }],
      blockingReasons: [],
    });
    catalogPublic.findProductTypeGroupByCode
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: selectedGroupId, code: 'COMFORT_COLOR_T_SHIRT', status: 'ACTIVE' });

    await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(catalogPublic.findProductTypeGroupByCode).toHaveBeenNthCalledWith(1, 'COMFORT_COLORS_T_SHIRT');
    expect(catalogPublic.findProductTypeGroupByCode).toHaveBeenNthCalledWith(2, 'COMFORT_COLOR_T_SHIRT');
    expect(vendorPublic.listActiveVendorProductsByProductTypeGroup).toHaveBeenCalledWith(selectedGroupId);
  });

  test('preview prefers matching cost center before vendor routing priority', async () => {
    const beefulProduct = {
      _id: '660000000000000000004101',
      code: 'BEEFUL_5000',
      name: 'Beeful Tee',
      status: 'ACTIVE',
      productTypeGroupId: groupId,
      vendorId: '660000000000000000004111',
    };
    const mangoteeProduct = {
      _id: '660000000000000000004201',
      code: 'MANGOTEE_5000',
      name: 'Mangotee Tee',
      status: 'ACTIVE',
      productTypeGroupId: groupId,
      vendorId: '660000000000000000004222',
    };
    const beefulNoMatch = {
      _id: '660000000000000000005101',
      vendorProductId: beefulProduct._id,
      vendorId: beefulProduct.vendorId,
      code: 'BEEFUL_RED_S',
      standardSize: 'S',
      standardColor: 'RED',
      baseCostAmount: 100,
      status: 'ACTIVE',
    };
    const mangoteeMatch = {
      _id: '660000000000000000005201',
      vendorProductId: mangoteeProduct._id,
      vendorId: mangoteeProduct.vendorId,
      code: 'MANGOTEE_BLACK_L',
      standardSize: 'L',
      standardColor: 'BLACK',
      baseCostAmount: 999,
      status: 'ACTIVE',
    };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([beefulProduct, mangoteeProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([beefulNoMatch, mangoteeMatch]);
    mappingRuleService.listActiveVendorRoutingRulesForContext.mockResolvedValueOnce([
      { vendorId: beefulProduct.vendorId, priority: 1, specificity: 1 },
      { vendorId: mangoteeProduct.vendorId, priority: 2, specificity: 1 },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.costCenterCandidates[0]).toMatchObject({
      id: mangoteeMatch._id,
      vendorProductId: mangoteeProduct._id,
      confidence: 'HIGH',
    });
    expect(result.autoMatch).toMatchObject({
      vendorProductId: mangoteeProduct._id,
      vendorCostCenterId: mangoteeMatch._id,
    });
  });

  test('preview auto matches the lowest total high-confidence candidate without vendor routing', async () => {
    const exactSkuProduct = { ...vendorProduct, _id: '660000000000000000004501', vendorId: '660000000000000000004511' };
    const lowestCostProduct = { ...vendorProduct, _id: '660000000000000000004502', vendorId: '660000000000000000004512' };
    const exactSkuCostCenter = {
      ...costCenter,
      _id: '660000000000000000005501',
      vendorProductId: exactSkuProduct._id,
      vendorId: exactSkuProduct.vendorId,
      sku: item.sku,
      standardSize: 'S',
      standardColor: 'RED',
      baseCostAmount: 2000,
    };
    const lowestCostCenter = {
      ...costCenter,
      _id: '660000000000000000005502',
      vendorProductId: lowestCostProduct._id,
      vendorId: lowestCostProduct.vendorId,
      sku: null,
      standardSize: 'L',
      standardColor: 'BLACK',
      baseCostAmount: 500,
    };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([exactSkuProduct, lowestCostProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([exactSkuCostCenter, lowestCostCenter]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toMatchObject({
      vendorProductId: lowestCostProduct._id,
      vendorCostCenterId: lowestCostCenter._id,
    });
  });

  test('preview follows vendor routing over a cheaper high-confidence candidate', async () => {
    const routedProduct = { ...vendorProduct, _id: '660000000000000000004601', vendorId: '660000000000000000004611' };
    const cheaperProduct = { ...vendorProduct, _id: '660000000000000000004602', vendorId: '660000000000000000004612' };
    const routedCostCenter = {
      ...costCenter,
      _id: '660000000000000000005601',
      vendorProductId: routedProduct._id,
      vendorId: routedProduct.vendorId,
      sku: null,
      standardSize: 'L',
      standardColor: 'BLACK',
      baseCostAmount: 2000,
    };
    const cheaperCostCenter = {
      ...costCenter,
      _id: '660000000000000000005602',
      vendorProductId: cheaperProduct._id,
      vendorId: cheaperProduct.vendorId,
      sku: item.sku,
      standardSize: 'S',
      standardColor: 'RED',
      baseCostAmount: 500,
    };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([routedProduct, cheaperProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([routedCostCenter, cheaperCostCenter]);
    mappingRuleService.listActiveVendorRoutingRulesForContext.mockResolvedValueOnce([
      { vendorId: routedProduct.vendorId, priority: 1, specificity: 1 },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toMatchObject({
      vendorProductId: routedProduct._id,
      vendorCostCenterId: routedCostCenter._id,
    });
  });

  test('preview uses conditional vendor routing after size and color match', async () => {
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      sku: 'J2501-TS1S-32132-33',
      asin: 'B0COND123',
    });
    const genericProduct = {
      _id: '660000000000000000004301',
      code: 'GENERIC_TEE',
      name: 'Generic Tee',
      status: 'ACTIVE',
      productTypeGroupId: groupId,
      vendorId: '660000000000000000004333',
    };
    const conditionalProduct = {
      _id: '660000000000000000004401',
      code: 'ASH_TEE',
      name: 'Ash Tee',
      status: 'ACTIVE',
      productTypeGroupId: groupId,
      vendorId: '660000000000000000004444',
    };
    const genericMatch = {
      _id: '660000000000000000005301',
      vendorProductId: genericProduct._id,
      vendorId: genericProduct.vendorId,
      code: 'GENERIC_BLACK_L',
      standardSize: 'L',
      standardColor: 'BLACK',
      baseCostAmount: 500,
      status: 'ACTIVE',
    };
    const conditionalMatch = {
      _id: '660000000000000000005401',
      vendorProductId: conditionalProduct._id,
      vendorId: conditionalProduct.vendorId,
      code: 'ASH_BLACK_L',
      standardSize: 'L',
      standardColor: 'BLACK',
      baseCostAmount: 500,
      status: 'ACTIVE',
    };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([genericProduct, conditionalProduct]);
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([genericMatch, conditionalMatch]);
    mappingRuleService.listActiveVendorRoutingRulesForContext.mockResolvedValueOnce([
      { vendorId: genericProduct.vendorId, priority: 1, specificity: 1 },
      {
        vendorId: conditionalProduct.vendorId,
        priority: 1,
        specificity: 4,
        configCode: 'TS1S',
        normalizedSize: 'L',
        normalizedColor: 'BLACK',
      },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(mappingRuleService.listActiveVendorRoutingRulesForContext).toHaveBeenCalledWith(expect.objectContaining({
      configCode: 'TS1S',
      asin: 'B0COND123',
      normalizedSize: 'L',
      normalizedColor: 'BLACK',
    }));
    expect(result.costCenterCandidates[0]).toMatchObject({
      id: conditionalMatch._id,
      vendorProductId: conditionalProduct._id,
      confidence: 'HIGH',
    });
    expect(result.autoMatch).toMatchObject({
      vendorProductId: conditionalProduct._id,
      vendorCostCenterId: conditionalMatch._id,
    });
  });

  test('preview matches a prefixed dimension size and pack color after normalization', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [
        {
          semanticRole: 'SIZE',
          value: '4.8X4.8',
          originalLabel: 'Sizes',
          originalValue: '4.8x4.8 INCHES',
          confidence: 'HIGH',
          reason: 'DIMENSION_SIZE_HEURISTIC',
          source: 'HEURISTIC',
          ruleId: null,
        },
        {
          semanticRole: 'COLOR',
          value: '50 PCS',
          originalLabel: 'Quantity',
          originalValue: 'Pack 50pcs',
          confidence: 'HIGH',
          reason: 'NORMALIZATION_RULE',
          source: 'RULE',
          ruleId: '660000000000000000010031',
        },
      ],
      blockingReasons: [],
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([{
      ...costCenter,
      _id: '660000000000000000005301',
      code: 'NAPKIN_50',
      sku: 'LNGNKL50',
      standardSize: 'Scalloped - 4.8" x 4.8"',
      standardColor: '50 pcs',
      baseCostAmount: 744,
    }]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.costCenterCandidates[0]).toMatchObject({
      id: '660000000000000000005301',
      confidence: 'HIGH',
      matchReasons: expect.arrayContaining(['STANDARD_SIZE', 'STANDARD_COLOR']),
    });
    expect(result.autoMatch).toMatchObject({
      vendorCostCenterId: '660000000000000000005301',
      confidence: 'HIGH',
    });
  });

  test('preview auto matches an exact size when the vendor does not differentiate color', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [
        { semanticRole: 'SIZE', value: '4.3X4.3' },
        { semanticRole: 'COLOR', value: 'OPTION 4' },
      ],
      blockingReasons: [],
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([{
      ...costCenter,
      _id: '660000000000000000005302',
      sku: 'OTHER-SKU',
      standardSize: 'Scalloped - 4.3X4.3 INCHES',
      standardColor: null,
      vendorSize: '4.3X4.3',
      vendorColor: null,
    }]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.costCenterCandidates[0]).toMatchObject({
      id: '660000000000000000005302',
      confidence: 'HIGH',
      matchReasons: expect.arrayContaining(['STANDARD_SIZE', 'VENDOR_SIZE']),
    });
    expect(result.autoMatch).toMatchObject({
      vendorCostCenterId: '660000000000000000005302',
      confidence: 'HIGH',
    });
  });

  test.each([false, true])('ranks BurgerPrints facilities by total cost with routing=%s', async (routed) => {
    const burgerprintsVendor = { _id: '660000000000000000004613', code: 'BURGERPRINTS' };
    const product = { ...vendorProduct, vendorId: burgerprintsVendor };
    orderPublic.findById.mockResolvedValueOnce({
      ...await orderPublic.findById(),
      shippingAddress: { countryCode: 'US' },
    });
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([product]);
    if (routed) {
      mappingRuleService.listActiveVendorRoutingRulesForContext.mockResolvedValueOnce([
        { vendorId: burgerprintsVendor._id, priority: 1, specificity: 1 },
      ]);
    }
    const expensive = {
      ...costCenter,
      _id: '660000000000000000005310',
      baseCostAmount: 300,
      domesticShipping: { economyAmount: 1000, additionalAmount: 600 },
    };
    const cheapest = {
      ...costCenter,
      _id: '660000000000000000005311',
      baseCostAmount: 500,
      domesticShipping: { economyAmount: 450, additionalAmount: 100 },
    };
    const unpriced = { ...cheapest, _id: '660000000000000000005312', baseCostAmount: 1, domesticShipping: null };
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([unpriced, expensive, cheapest]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toMatchObject({ vendorCostCenterId: cheapest._id });
    expect(result.costCenterCandidates.map(({ id }) => id)).toEqual([
      cheapest._id, expensive._id, unpriced._id,
    ]);
  });

  test('skips BurgerPrints candidates with unverified shipping in Auto and keeps them visible in preview', async () => {
    orderPublic.findById.mockResolvedValueOnce({
      ...await orderPublic.findById(),
      shippingAddress: { countryCode: 'US' },
    });
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([{
      ...vendorProduct,
      vendorId: { ...vendorProduct.vendorId, code: 'BURGERPRINTS' },
    }]);
    const unpriced = { ...costCenter, _id: '660000000000000000005308', baseCostAmount: 1,
      domesticShipping: { economyAmount: 0, additionalAmount: 0 } };
    const priced = { ...costCenter, domesticShipping: { economyAmount: 515, additionalAmount: 229 } };
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([unpriced, priced]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toMatchObject({ vendorCostCenterId: String(priced._id) });
    expect(result.costCenterCandidates).toEqual(expect.arrayContaining([expect.objectContaining({
      id: unpriced._id,
      costEstimate: expect.objectContaining({ signals: expect.objectContaining({ shippingRateKnown: false }) }),
    })]));
  });

  test('skips the cheapest BurgerPrints SKU when the vendor reports it out of stock', async () => {
    const burgerprints = { ...vendorProduct.vendorId, code: 'BURGERPRINTS' };
    vendorPublic.listActiveVendorProductsByProductTypeGroup.mockResolvedValueOnce([{ ...vendorProduct, vendorId: burgerprints }]);
    orderPublic.findById.mockResolvedValueOnce({
      ...await orderPublic.findById(),
      shippingAddress: { countryCode: 'US' },
    });
    const shipping = { economyAmount: 500, additionalAmount: 200 };
    const soldOut = { ...costCenter, _id: '660000000000000000005341', sku: 'AS-BLACK-L', baseCostAmount: 100, domesticShipping: shipping };
    const alternative = { ...costCenter, _id: '660000000000000000005342', sku: 'ZI-BLACK-L', baseCostAmount: 300, domesticShipping: shipping };
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([soldOut, alternative]);
    vendorPublic.filterAvailableVendorCostCenters.mockResolvedValueOnce([alternative]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(vendorPublic.filterAvailableVendorCostCenters).toHaveBeenCalledWith(burgerprints, [soldOut, alternative]);
    expect(result.costCenterCandidates.map(({ id }) => id)).toEqual([alternative._id]);
    expect(result.autoMatch).toMatchObject({ vendorCostCenterId: alternative._id });
  });

  test('preview auto matches when vendor product has uniform color (e.g. Mica) and buyer custom does not provide color', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [
        { semanticRole: 'SIZE', value: '3.5 in' },
      ],
      blockingReasons: [],
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([
      {
        ...costCenter,
        _id: '660000000000000000005303',
        sku: 'OTHER-SKU-1',
        standardSize: '3,5 in',
        standardColor: 'Mica',
        vendorSize: '3,5 in',
        vendorColor: 'Mica',
        baseCostAmount: 500,
      },
      {
        ...costCenter,
        _id: '660000000000000000005304',
        sku: 'OTHER-SKU-2',
        standardSize: '4 in',
        standardColor: 'Mica',
        vendorSize: '4 in',
        vendorColor: 'Mica',
        baseCostAmount: 600,
      },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.costCenterCandidates[0]).toMatchObject({
      id: '660000000000000000005303',
      confidence: 'HIGH',
      matchReasons: expect.arrayContaining(['STANDARD_SIZE', 'VENDOR_SIZE']),
    });
    expect(result.autoMatch).toMatchObject({
      vendorCostCenterId: '660000000000000000005303',
      confidence: 'HIGH',
    });
  });

  test('preview auto matches when item has raw string variantRaw or variations with size', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [],
      blockingReasons: [],
    });
    orderPublic.findItemById.mockResolvedValueOnce({
      ...item,
      variantRaw: 'Choose Size: 4 Inches, Number Name: 3 Name, Enter Your Name: The Leeper Family \nGrace, Seth, Parker\n2026',
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([
      {
        ...costCenter,
        _id: '6600000000000000005303',
        sku: 'OTHER-SKU-1',
        standardSize: '3,5 in',
        standardColor: 'Mica',
        vendorSize: '3,5 in',
        vendorColor: 'Mica',
        baseCostAmount: 500,
      },
      {
        ...costCenter,
        _id: '6600000000000000005304',
        sku: 'OTHER-SKU-2',
        standardSize: '4 in',
        standardColor: 'Mica',
        vendorSize: '4 in',
        vendorColor: 'Mica',
        baseCostAmount: 600,
      },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toMatchObject({
      vendorCostCenterId: '6600000000000000005304',
      confidence: 'HIGH',
    });
  });

  test('preview does not auto match when vendor product has multiple colors and buyer custom does not provide color', async () => {
    mappingRuleService.buildNormalizedInputs.mockResolvedValueOnce({
      normalizedInputs: [
        { semanticRole: 'SIZE', value: '3.5 in' },
      ],
      blockingReasons: [],
    });
    vendorPublic.listActiveVendorCostCentersByProductIds.mockResolvedValueOnce([
      {
        ...costCenter,
        _id: '660000000000000000005305',
        sku: 'OTHER-SKU-BLACK',
        standardSize: '3.5 in',
        standardColor: 'Black',
        vendorSize: '3.5 in',
        vendorColor: 'Black',
        baseCostAmount: 500,
      },
      {
        ...costCenter,
        _id: '660000000000000000005306',
        sku: 'OTHER-SKU-WHITE',
        standardSize: '3.5 in',
        standardColor: 'White',
        vendorSize: '3.5 in',
        vendorColor: 'White',
        baseCostAmount: 500,
      },
    ]);

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });

    expect(result.autoMatch).toBeNull();
    expect(result.blockingReasons).toContain('NO_HIGH_CONFIDENCE_VENDOR_CANDIDATE');
  });

  test('scoped user cannot access another shop item', async () => {
    authPublic.canAccessScope.mockReturnValue(false);

    await expect(service.previewFulfillmentPlan(orderItemId, {}, {
      permissions: [],
      scopes: [],
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUTHORIZATION_ERROR',
    });
  });

  test('system handoff can read fulfillment plan without user shop scope', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findActiveByOrderItem.mockResolvedValueOnce({
      _id: '660000000000000000006001',
      orderId,
      orderItemId,
      shopId,
      status: 'READY',
      snapshot: {},
    });

    await expect(service.getFulfillmentPlanForOrderItem(orderItemId, {
      system: true,
      source: 'PRODUCTION',
    })).resolves.toMatchObject({
      id: '660000000000000000006001',
      status: 'READY',
    });
  });

  test('batch fulfillment plan read skips per-item order lookup for global mapping read', async () => {
    const secondOrderItemId = '660000000000000000001002';
    repository.listByOrderItemIds.mockResolvedValueOnce([
      {
        _id: '660000000000000000006001',
        orderItemId,
        status: 'READY',
        snapshot: {},
      },
      {
        _id: '660000000000000000006002',
        orderItemId: secondOrderItemId,
        status: 'READY',
        snapshot: {},
      },
    ]);

    const result = await service.listFulfillmentPlansByOrderItemIds(
      [orderItemId, secondOrderItemId],
      { permissions: ['MAPPING:READ'] },
    );

    expect(orderPublic.findItemById).not.toHaveBeenCalled();
    expect(repository.listByOrderItemIds).toHaveBeenCalledWith([orderItemId, secondOrderItemId]);
    expect(result).toHaveLength(2);
  });

  test('strict queued handoff rejects when production creation fails', async () => {
    const error = new Error('production temporarily unavailable');
    productionPublic.createOrRecheckTaskForOrderItem.mockRejectedValueOnce(error);
    await expect(service.applyFulfillmentSideEffects({
      orderItemId, orderId, triggerProduction: true, strict: true,
    })).rejects.toBe(error);
  });

  test.each(['NEED_PRODUCTION', 'TRACKING_PENDING', 'SHIPPED', 'CANCELLED'])('mapping side effects do not rewind %s', async (status) => {
    orderPublic.findItemById.mockResolvedValue({ ...item, status });
    await service.applyFulfillmentSideEffects({ orderItemId, orderId: item.orderId, markReady: true });
    expect(orderPublic.markFulfillmentReady).not.toHaveBeenCalled();
  });

  test('preview passes normalizationRules to cost center scoring for size matching', async () => {
    mappingRuleService.listActiveNormalizationRulesForContext.mockResolvedValueOnce([
      {
        semanticRole: 'SIZE',
        matchTarget: 'VALUE',
        matchType: 'EXACT',
        matchValues: ['XXL'],
        normalizedValue: '2XL',
      },
    ]);
    mappingRuleService.normalizeSemanticValue.mockImplementation((val) => {
      if (String(val).toUpperCase() === 'XXL') return '2XL';
      return val;
    });

    const result = await service.previewFulfillmentPlan(orderItemId, {}, { permissions: ['MAPPING:READ'] });
    expect(mappingRuleService.listActiveNormalizationRulesForContext).toHaveBeenCalled();
  });
});
