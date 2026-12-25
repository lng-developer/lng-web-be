jest.mock('../../../src/modules/order/repositories/orderSearch.repository', () => ({
  findOrders: async () => [],
  findItems: async () => [{ _id: '660000000000000000000401', orderId: '660000000000000000000301' }],
}));

jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  findBatchReferences: async () => [],
}));

jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  findById: jest.fn(),
  list: jest.fn(),
  listWorkbench: jest.fn(),
  countByTabs: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/orderItem.repository', () => ({
  findById: jest.fn(),
  findByIds: jest.fn(),
  listByOrder: jest.fn(),
  listAllByOrder: jest.fn(),
  listByOrderIds: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/orderCase.repository', () => ({
  listLatestOpenByOrderIds: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/orderWorkbenchProjection.repository', () => ({
  countByTabs: jest.fn(),
  findPage: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  personalSellerAccountId: require('../../../src/modules/auth/services/sellerAccess.service').personalSellerAccountId,
  canAccessScope: jest.fn(),
  getCurrentAccount: jest.fn(),
}));

jest.mock('../../../src/modules/hr/public', () => ({
  getEmployeeProfileByAccountId: jest.fn(),
  listEmployeeProfilesByAccountIds: jest.fn(),
  listEmployeeProfilesByEmployeeCodes: jest.fn(),
}));

jest.mock('../../../src/modules/order/services/orderTimeline.service', () => ({
  listByOrder: jest.fn(),
  listByOrderItem: jest.fn(),
}));

jest.mock('../../../src/modules/customization/public', () => ({
  getOrderItemCustomizationView: jest.fn(),
  listOrderItemCustomizationViews: jest.fn(),
}));

jest.mock('../../../src/modules/mapping/public', () => ({
  findVendorReferences: async () => [],
  getFulfillmentPlanForOrderItem: jest.fn(),
  listFulfillmentPlansByOrderItemIds: jest.fn(),
}));

jest.mock('../../../src/modules/production/public', () => ({
  listTaskSummariesByOrderItemIds: jest.fn(),
  listWorkbenchTaskSummariesByOrderItemIds: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/public', () => ({
  findBatchReferences: async () => [],
  listSummariesByOrderItemIds: jest.fn(),
}));

jest.mock('../../../src/modules/finance/public', () => ({
  listActualFulfillmentTotals: jest.fn(),
}));

jest.mock('../../../src/modules/catalog/public', () => ({
  findExternalListingIds: async () => [],
  getListingById: jest.fn(),
  getListingsByIds: jest.fn(),
  getListingSummariesByIds: jest.fn(),
  getListingVariantById: jest.fn(),
  getListingVariantsByIds: jest.fn(),
}));

jest.mock('../../../src/modules/shop/public', () => ({
  findById: jest.fn(),
  findByIds: jest.fn(),
}));

jest.mock('../../../src/shared/utils/logger', () => ({
  warn: jest.fn(),
}));

jest.mock('../../../src/config/database', () => ({
  getMongoConnectionTelemetry: jest.fn(),
}));

const errorCodes = require('../../../src/shared/constants/errorCodes');
const authPublic = require('../../../src/modules/auth/public');
const hrPublic = require('../../../src/modules/hr/public');
const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const orderItemRepository = require('../../../src/modules/order/repositories/orderItem.repository');
const orderCaseRepository = require('../../../src/modules/order/repositories/orderCase.repository');
const projectionRepository = require('../../../src/modules/order/repositories/orderWorkbenchProjection.repository');
const orderTimelineService = require('../../../src/modules/order/services/orderTimeline.service');
const customizationPublic = require('../../../src/modules/customization/public');
const mappingPublic = require('../../../src/modules/mapping/public');
const productionPublic = require('../../../src/modules/production/public');
const shipmentPublic = require('../../../src/modules/shipment/public');
const financePublic = require('../../../src/modules/finance/public');
const catalogPublic = require('../../../src/modules/catalog/public');
const shopPublic = require('../../../src/modules/shop/public');
const logger = require('../../../src/shared/utils/logger');
const database = require('../../../src/config/database');
const service = require('../../../src/modules/order/services/orderQuery.service');
const { packWorkbenchItem } = require('../../../src/modules/order/utils/workbenchItemStorage');

describe('orderQuery.service summary and expanded reads', () => {
  const orderId = '660000000000000000000301';
  const itemId = '660000000000000000000401';
  const secondItemId = '660000000000000000000402';
  const thirdItemId = '660000000000000000000403';
  const shopId = '660000000000000000000201';
  const otherShopId = '660000000000000000000202';

  function scopedShopAuth(permissions, scopedShopId = shopId) {
    return {
      permissions: [],
      scopes: [{ scopeType: 'shop', scopeId: scopedShopId, permissions }],
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    orderItemRepository.findByIds.mockResolvedValue([]);
    database.getMongoConnectionTelemetry.mockResolvedValue({
      pingMs: 24,
      driverRoundTripMs: 31,
      errorCode: null,
    });
    authPublic.canAccessScope.mockImplementation((authContext = {}, permission, scope = {}) => (
      (authContext.scopes || []).some((grantedScope) => (
        grantedScope.scopeType === scope.scopeType
        && String(grantedScope.scopeId) === String(scope.scopeId)
        && (grantedScope.permissions || []).includes(permission)
      ))
    ));
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValue([]);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([]);
    shopPublic.findById.mockResolvedValue({ _id: shopId, name: 'Acc1', status: 'ACTIVE' });
    shopPublic.findByIds.mockResolvedValue([{ _id: shopId, name: 'Acc1', status: 'ACTIVE' }]);
    orderRepository.findById.mockResolvedValue({ _id: orderId, shopId, externalOrderId: '114-1' });
    orderRepository.list.mockResolvedValue({
      items: [{ _id: orderId, shopId, externalOrderId: '114-1', status: 'IMPORTED' }],
      total: 1,
      page: 1,
      limit: 20,
      tabCounts: { ALL: 1 },
    });
    orderRepository.listWorkbench.mockResolvedValue({
      items: [{ _id: orderId, shopId, externalOrderId: '114-1', status: 'IMPORTED', items: [] }],
      total: 1,
      page: 1,
      limit: 20,
    });
    orderRepository.countByTabs.mockResolvedValue({ ALL: 2, NEW_ORDER: 1 });
    orderItemRepository.listAllByOrder.mockResolvedValue([{ _id: itemId, orderId, shopId, title: 'Custom Shirt' }]);
    orderItemRepository.findById.mockResolvedValue({ _id: itemId, orderId, shopId, title: 'Custom Shirt' });
    orderItemRepository.listByOrderIds.mockResolvedValue([{ _id: itemId, orderId, shopId, title: 'Custom Shirt' }]);
    orderTimelineService.listByOrder.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    orderTimelineService.listByOrderItem.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    customizationPublic.getOrderItemCustomizationView.mockResolvedValue({
      payloadId: '660000000000000000000501',
      orderItemId: itemId,
      customerInputs: { texts: [{ label: 'Custom Name', value: 'NURSE' }] },
      imageAssets: [{ secureUrl: 'https://res.cloudinary.com/demo/image/upload/a.png' }],
    });
    customizationPublic.listOrderItemCustomizationViews.mockResolvedValue([{
      payloadId: '660000000000000000000501',
      orderItemId: itemId,
      customerInputs: { texts: [{ label: 'Custom Name', value: 'NURSE' }] },
      imageAssets: [{ secureUrl: 'https://res.cloudinary.com/demo/image/upload/a.png' }],
    }]);
    mappingPublic.getFulfillmentPlanForOrderItem.mockResolvedValue({
      orderItemId: itemId,
      costEstimate: {
        currency: 'USD',
        totalAmount: 1894,
        lines: [{ code: 'BASE_COST', label: 'Base cost', amount: 1200 }],
        signals: { configCode: 'TS1S', twoSided: false, embroidery: false, priority: true },
      },
    });
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValue([{
      orderItemId: itemId,
      listingVariantId: '660000000000000000000901',
      costEstimate: {
        currency: 'USD',
        totalAmount: 1894,
        lines: [{ code: 'BASE_COST', label: 'Base cost', amount: 1200 }],
        signals: { configCode: 'TS1S', twoSided: false, embroidery: false, priority: true },
      },
    }]);
    catalogPublic.getListingVariantsByIds.mockResolvedValue([{
      id: '660000000000000000000901',
      psdReadiness: { status: 'PRESENT' },
    }]);
    productionPublic.listTaskSummariesByOrderItemIds.mockResolvedValue([{
      id: '660000000000000000000601',
      orderItemId: itemId,
      productionStatus: 'BLOCKED',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'NOT_READY',
      assignedDesignUserId: '660000000000000000000701',
      qcBy: '660000000000000000000702',
      blockers: ['PSD_MISSING'],
      readyAt: null,
      sentToVendorAt: null,
    }]);
    productionPublic.listWorkbenchTaskSummariesByOrderItemIds.mockResolvedValue([{
      id: '660000000000000000000601',
      orderItemId: itemId,
      productionStatus: 'BLOCKED',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'NOT_READY',
      assignedDesignUserId: '660000000000000000000701',
      qcBy: '660000000000000000000702',
    }]);
    shipmentPublic.listSummariesByOrderItemIds.mockResolvedValue([]);
    orderCaseRepository.listLatestOpenByOrderIds.mockResolvedValue([]);
    catalogPublic.getListingById.mockResolvedValue({
      _id: '660000000000000000000801',
      sku: 'J2520-NK',
      asin: 'B000TEST01',
      title: 'Napkin listing',
      psdStatus: 'PRESENT',
      psdTemplateAssetId: '660000000000000000000802',
    });
    catalogPublic.getListingsByIds.mockResolvedValue([{
      _id: '660000000000000000000801',
      sku: 'J2520-NK',
      asin: 'B000TEST01',
      title: 'Napkin listing',
      psdStatus: 'PRESENT',
      psdTemplateAssetId: '660000000000000000000802',
    }]);
    catalogPublic.getListingSummariesByIds.mockResolvedValue([{
      _id: '660000000000000000000801',
      sku: 'J2520-NK',
      asin: 'B000TEST01',
      title: 'Napkin listing',
      psdStatus: 'PRESENT',
      psdTemplateAssetId: '660000000000000000000802',
    }]);
  });

  test('shop-scoped ORDERS:WRITE can read orders in its shop', async () => {
    const result = await service.listOrders({}, scopedShopAuth(['ORDERS:WRITE']));

    expect(orderRepository.list).toHaveBeenCalledWith(expect.objectContaining({
      shopIds: [shopId],
    }));
    expect(result.items).toHaveLength(1);

    const order = await service.getOrder(orderId, scopedShopAuth(['ORDERS:WRITE']));
    expect(order).toMatchObject({ _id: orderId, shopId });
  });

  test('shop-scoped ORDERS:WRITE cannot read another shop', async () => {
    const result = await service.listOrders({ shopId: otherShopId }, scopedShopAuth(['ORDERS:WRITE']));

    expect(orderRepository.list).not.toHaveBeenCalled();
    expect(result).toMatchObject({ items: [], total: 0 });
  });

  test('returns summary tab counts with scoped shop filter', async () => {
    const result = await service.getOrderSummary(
      { tab: 'NO_PSD', shopId },
      { permissions: [], scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
    );

    expect(orderRepository.countByTabs).toHaveBeenCalledWith({ tab: 'NO_PSD', shopId, shopIds: [shopId] });
    expect(result).toEqual({ tabCounts: { ALL: 2, NEW_ORDER: 1 } });
  });

  test('reads summary tab counts from projection when the guarded flag is enabled', async () => {
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    projectionRepository.countByTabs.mockResolvedValueOnce({ ALL: 2, NEW_ORDER: 1 });

    try {
      const result = await service.getOrderSummary(
        { tab: 'NO_PSD', shopId },
        { permissions: [], scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'] }] },
      );

      expect(projectionRepository.countByTabs).toHaveBeenCalledWith({ tab: 'NO_PSD', shopId, shopIds: [shopId] });
      expect(orderRepository.countByTabs).not.toHaveBeenCalled();
      expect(result).toEqual({ tabCounts: { ALL: 2, NEW_ORDER: 1 } });
    } finally {
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('logs Mongo telemetry for a slow projection-backed summary', async () => {
    const previousProjectionRead = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const previousThreshold = process.env.ORDER_SUMMARY_SLOW_MS;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    process.env.ORDER_SUMMARY_SLOW_MS = '0';
    projectionRepository.countByTabs.mockResolvedValueOnce({ ALL: 2, NEW_ORDER: 1 });

    try {
      await service.getOrderSummary({}, { permissions: ['ORDERS:READ'] });

      expect(logger.warn).toHaveBeenCalledWith('slow_order_summary_request', expect.objectContaining({
        module: 'order',
        route: 'GET /api/orders/summary',
        projectionRead: true,
        durationMs: expect.any(Number),
        mongoConnection: { pingMs: 24, driverRoundTripMs: 31, errorCode: null },
      }));
    } finally {
      if (previousProjectionRead === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previousProjectionRead;
      if (previousThreshold === undefined) delete process.env.ORDER_SUMMARY_SLOW_MS;
      else process.env.ORDER_SUMMARY_SLOW_MS = previousThreshold;
    }
  });

  test('returns a slow summary without waiting for Mongo telemetry', async () => {
    const previousProjectionRead = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const previousThreshold = process.env.ORDER_SUMMARY_SLOW_MS;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    process.env.ORDER_SUMMARY_SLOW_MS = '0';
    projectionRepository.countByTabs.mockResolvedValueOnce({ ALL: 2, NEW_ORDER: 1 });
    let resolveTelemetry;
    database.getMongoConnectionTelemetry.mockReturnValue(new Promise((resolve) => { resolveTelemetry = resolve; }));

    try {
      const result = await Promise.race([
        service.getOrderSummary({}, { permissions: ['ORDERS:READ'] }),
        new Promise((resolve) => setTimeout(() => resolve('telemetry-blocked'), 25)),
      ]);

      expect(result).toEqual({ tabCounts: { ALL: 2, NEW_ORDER: 1 } });
    } finally {
      resolveTelemetry?.({ pingMs: 24, driverRoundTripMs: 31, errorCode: null });
      if (previousProjectionRead === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previousProjectionRead;
      if (previousThreshold === undefined) delete process.env.ORDER_SUMMARY_SLOW_MS;
      else process.env.ORDER_SUMMARY_SLOW_MS = previousThreshold;
    }
  });

  test('forces an own-scoped reader to their assigned orders', async () => {
    const authContext = {
      accountId: '660000000000000000000901',
      permissions: [],
      scopes: [{ scopeType: 'own', scopeId: null, permissions: ['ORDERS:READ'] }],
    };

    await service.listOrders({}, authContext);

    expect(orderRepository.list).toHaveBeenCalledWith({
      assignedStaffIds: ['660000000000000000000901'],
    });
  });

  test('Seller cannot override SKU owner with another employeeCode filter', async () => {
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], scopeType: 'team', permissions: ['ORDERS:READ'] }] };
    await service.listOrders({ employeeCode: 'J9999' }, auth);
    expect(orderRepository.list).toHaveBeenLastCalledWith({ employeeCode: 'J2502' });
    await service.getOrderSummary({ employeeCode: 'J9999' }, auth);
    expect(orderRepository.countByTabs).toHaveBeenLastCalledWith({ employeeCode: 'J2502' });
  });

  test.each([false, true])('seller shop filter is not widened by granted shops (projection %s)', async (projection) => {
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    const auth = {
      actionRbac: true, accountId: 'seller-a', roles: ['SALES'],
      scopes: [shopId, otherShopId].map(scopeId => ({ scopeType: 'shop', scopeId, permissions: ['ORDERS:READ'] })),
    };
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = String(projection);
    const workbench = projection ? projectionRepository.findPage : orderRepository.listWorkbench;
    const summary = projection ? projectionRepository.countByTabs : orderRepository.countByTabs;
    workbench.mockResolvedValueOnce({ items: [], total: 0 });
    try {
      await service.listOrders({ shopId }, auth);
      await service.listOrderWorkbench({ shopId }, auth);
      await service.getOrderSummary({ shopId }, auth);
      for (const read of [orderRepository.list, workbench, summary]) {
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ employeeCode: 'J2502', shopIds: [shopId] }));
      }
      const outside = { shopId: '660000000000000000000290' };
      expect((await service.listOrders(outside, auth)).items).toEqual([]);
      expect((await service.listOrderWorkbench(outside, auth)).items).toEqual([]);
      await service.getOrderSummary(outside, auth);
      for (const read of [orderRepository.list, workbench, summary]) expect(read).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('mixed-Seller workbench hides other SKU items and their amounts', async () => {
    hrPublic.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J2502' });
    const own = { item: { sku: 'J2502-TEST', price: { itemPriceAmount: 100, itemPromotionDiscountAmount: 10 } } };
    const other = { item: { sku: 'J9999-TEST', price: { itemPriceAmount: 500 } } };
    orderRepository.list.mockResolvedValueOnce({ items: [{
      order: { totalAmount: 590, itemsCount: 2, itemsSummary: [{ sku: 'J2502-TEST' }, { sku: 'J9999-TEST' }] },
      items: [own, other],
    }] });
    const auth = { accountId: 'seller-a', scopes: [{ roles: ['SALES'], permissions: ['ORDERS:READ'] }] };
    const result = await service.listOrders({}, auth);
    expect(result.items[0].items).toEqual([own]);
    expect(result.items[0].order).toMatchObject({ totalAmount: 90, itemsCount: 1, itemsSummary: [{ sku: 'J2502-TEST' }] });
  });

  test('filters enriched source rows before pagination and uses the same scope for summary', async () => {
    const query = { page: 2, limit: 1, stage: 'NEED_CUSTOMIZATION', search: 'test' };
    const auth = scopedShopAuth(['ORDERS:READ']);
    const source = { total: 1, page: 1, limit: 100, items: [{
      _id: orderId, shopId, status: 'PROCESSING',
      items: [{ _id: itemId, orderId, customizationRawSummary: { hasCustomization: true } }],
    }] };
    shipmentPublic.listSummariesByOrderItemIds.mockResolvedValue([]);
    productionPublic.listWorkbenchTaskSummariesByOrderItemIds.mockResolvedValue([]);
    customizationPublic.listOrderItemCustomizationViews.mockResolvedValue([]);
    orderRepository.listWorkbench.mockResolvedValueOnce(source);
    await service.listOrderWorkbench(query, auth, { forceSourceRead: true });
    expect(orderRepository.listWorkbench).toHaveBeenNthCalledWith(1, expect.objectContaining({
      page: 1, limit: 100, stageCandidates: true, shopIds: [shopId], searchReferences: [{ orderId, orderItemId: itemId, value: 'test' }],
    }));
    expect(orderRepository.listWorkbench).toHaveBeenNthCalledWith(2, expect.objectContaining({
      page: 2, limit: 1, stageMatch: { stage: query.stage, ids: [orderId] }, shopIds: [shopId],
    }));
    orderRepository.listWorkbench.mockResolvedValueOnce(source);
    await service.getOrderSummary(query, auth);
    expect(orderRepository.countByTabs).toHaveBeenCalledWith(expect.objectContaining({
      stageMatch: { stage: query.stage, ids: [orderId] }, shopIds: [shopId], searchReferences: [{ orderId, orderItemId: itemId, value: 'test' }],
    }));
  });

  test('returns expanded order items with customization dto', async () => {
    const authContext = { permissions: ['ORDERS:READ'] };
    const result = await service.getExpandedOrder(orderId, authContext);

    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledWith(orderId);
    expect(customizationPublic.listOrderItemCustomizationViews).toHaveBeenCalledWith([itemId], expect.objectContaining({ system: true }), undefined);
    expect(mappingPublic.listFulfillmentPlansByOrderItemIds).toHaveBeenCalledWith([itemId], expect.objectContaining({ system: true }));
    expect(productionPublic.listTaskSummariesByOrderItemIds).toHaveBeenCalledWith([itemId], expect.objectContaining({ system: true }));
    expect(customizationPublic.getOrderItemCustomizationView).not.toHaveBeenCalled();
    expect(mappingPublic.getFulfillmentPlanForOrderItem).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      order: { _id: orderId },
      items: [{
        item: { _id: itemId },
        fulfillmentPlan: {
          costEstimate: {
            totalAmount: 1894,
          },
        },
        production: {
          productionStatus: 'BLOCKED',
          blockers: ['PSD_MISSING'],
        },
        customization: {
          payloadId: '660000000000000000000501',
          customerInputs: { texts: [{ label: 'Custom Name', value: 'NURSE' }] },
          imageAssets: [{ secureUrl: 'https://res.cloudinary.com/demo/image/upload/a.png' }],
        },
      }],
    });
    expect(result.items[0].customization.assets).toBeUndefined();
    expect(result.items[0].customization.parsedData).toBeUndefined();
  });

  test('keeps expanded order available when item has no customization payload', async () => {
    customizationPublic.listOrderItemCustomizationViews.mockResolvedValueOnce([]);

    const result = await service.getExpandedOrder(orderId, { permissions: ['ORDERS:READ'] });

    expect(result.items[0].customization).toBeNull();
  });

  test('returns workbench rows with compact joined item context', async () => {
    const authContext = { permissions: ['ORDERS:READ'] };
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValueOnce([{
      employeeCode: 'J2508',
      fullName: 'Nguyen Duc Son',
      accountId: '660000000000000000000901',
    }]);
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        status: 'IMPORTED',
        items: [{
          _id: itemId,
          orderId,
          shopId,
          listingId: '660000000000000000000801',
          sku: 'J2508-TS1S-05032026-335',
          title: 'Custom Napkin',
          quantity: 1,
        }],
      }],
      total: 1,
      page: 1,
      limit: 20,
      tabCounts: { ALL: 1 },
    });
    orderItemRepository.listByOrderIds.mockResolvedValueOnce([{
        _id: itemId,
        orderId,
        shopId,
        listingId: '660000000000000000000801',
        sku: 'J2508-TS1S-05032026-335',
        title: 'Custom Napkin',
        quantity: 1,
      }]);

    const result = await service.listOrderWorkbench({ page: 1, limit: 20 }, authContext);

    expect(orderRepository.listWorkbench).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
    });
    expect(orderRepository.list).not.toHaveBeenCalled();
    expect(orderItemRepository.listByOrderIds).not.toHaveBeenCalled();
    expect(orderItemRepository.listByOrder).not.toHaveBeenCalled();
    expect(shopPublic.findByIds).toHaveBeenCalledWith([shopId]);
    expect(shopPublic.findById).not.toHaveBeenCalled();
    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledWith(['J2508']);
    expect(catalogPublic.getListingSummariesByIds).toHaveBeenCalledWith(['660000000000000000000801']);
    expect(catalogPublic.getListingsByIds).not.toHaveBeenCalled();
    expect(customizationPublic.listOrderItemCustomizationViews).toHaveBeenCalledWith(
      [itemId],
      expect.objectContaining({ system: true }),
      { includeSourceCustomizationUrl: false },
    );
    expect(mappingPublic.listFulfillmentPlansByOrderItemIds).toHaveBeenCalledWith([itemId], expect.objectContaining({ system: true }));
    expect(catalogPublic.getListingVariantsByIds).toHaveBeenCalledWith(['660000000000000000000901']);
    expect(catalogPublic.getListingVariantById).not.toHaveBeenCalled();
    expect(productionPublic.listWorkbenchTaskSummariesByOrderItemIds).toHaveBeenCalledWith([itemId], expect.objectContaining({ system: true }));
    expect(shipmentPublic.listSummariesByOrderItemIds).toHaveBeenCalledWith([itemId]);
    expect(orderCaseRepository.listLatestOpenByOrderIds).toHaveBeenCalledWith([orderId]);
    expect(result).toMatchObject({
      total: 1,
      page: 1,
      limit: 20,
      items: [{
        order: { _id: orderId, externalOrderId: '114-1' },
        shop: { _id: shopId, name: 'Acc1' },
        items: [{
          item: { _id: itemId, sku: 'J2508-TS1S-05032026-335', quantity: 1 },
          seller: {
            employeeCode: 'J2508',
            name: 'Nguyen Duc Son',
          },
          listing: {
            _id: '660000000000000000000801',
            asin: 'B000TEST01',
            psdStatus: 'PRESENT',
          },
          customization: {
            customerInputs: { texts: [{ label: 'Custom Name', value: 'NURSE' }] },
          },
          fulfillmentPlan: {
            costEstimate: { totalAmount: 1894 },
          },
          listingVariant: {
            id: '660000000000000000000901',
            psdReadiness: { status: 'PRESENT' },
          },
          production: {
            qcBy: '660000000000000000000702',
          },
          tracking: null,
        }],
      }],
    });
    expect(result).not.toHaveProperty('tabCounts');
  });

  test('loads direct and fulfillment-plan listings with one summary query', async () => {
    const directListingId = '660000000000000000000801';
    const planListingId = '660000000000000000000811';
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        items: [{ _id: itemId, orderId, shopId, listingId: directListingId, sku: 'SKU-1' }],
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValueOnce([{
      orderItemId: itemId,
      listingId: planListingId,
    }]);

    await service.listOrderWorkbench({ page: 1, limit: 20 }, { permissions: ['ORDERS:READ'] });

    expect(catalogPublic.getListingSummariesByIds).toHaveBeenCalledTimes(1);
    expect(catalogPublic.getListingSummariesByIds).toHaveBeenCalledWith([directListingId, planListingId]);
  });

  test('limits concurrent workbench enrichments without changing the result shape', async () => {
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        items: [{ _id: itemId, orderId, shopId, employeeCode: 'J2508' }],
      }],
      total: 1,
      page: 1,
      limit: 20,
    });

    let active = 0;
    let peak = 0;
    const delayed = (value) => new Promise((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      setImmediate(() => {
        active -= 1;
        resolve(value);
      });
    });

    hrPublic.listEmployeeProfilesByEmployeeCodes.mockImplementationOnce(() => delayed([]));
    productionPublic.listWorkbenchTaskSummariesByOrderItemIds.mockImplementationOnce(() => delayed([]));
    customizationPublic.listOrderItemCustomizationViews.mockImplementationOnce(() => delayed([]));
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockImplementationOnce(() => delayed([]));
    shipmentPublic.listSummariesByOrderItemIds.mockImplementationOnce(() => delayed([]));
    orderCaseRepository.listLatestOpenByOrderIds.mockImplementationOnce(() => delayed([]));
    shopPublic.findByIds.mockImplementationOnce(() => delayed([]));

    const result = await service.listOrderWorkbench({ page: 1, limit: 20 }, { permissions: ['ORDERS:READ'] });

    expect(peak).toBeLessThanOrEqual(3);
    expect(result).toMatchObject({ total: 1, page: 1, limit: 20 });
    expect(result.items[0].items[0]).toEqual(expect.objectContaining({
      item: expect.objectContaining({ _id: itemId }),
      customization: null,
      fulfillmentPlan: null,
      production: null,
      tracking: null,
    }));
  });

  test('logs stage timings for a slow workbench request', async () => {
    const previousThreshold = process.env.ORDER_WORKBENCH_SLOW_MS;
    process.env.ORDER_WORKBENCH_SLOW_MS = '0';

    try {
      await service.listOrderWorkbench({ page: 1, limit: 20 }, { permissions: ['ORDERS:READ'] });

      expect(logger.warn).toHaveBeenCalledWith('slow_order_workbench_request', expect.objectContaining({
        module: 'order',
        route: 'GET /api/orders/workbench',
        mongoConnection: {
          pingMs: 24,
          driverRoundTripMs: 31,
          errorCode: null,
        },
        stageDurations: expect.objectContaining({
          orders: expect.any(Number),
          enrichments: expect.any(Object),
          postEnrichments: expect.any(Object),
        }),
      }));
    } finally {
      if (previousThreshold === undefined) delete process.env.ORDER_WORKBENCH_SLOW_MS;
      else process.env.ORDER_WORKBENCH_SLOW_MS = previousThreshold;
    }
  });

  test('keeps a slow workbench response available when Mongo telemetry fails', async () => {
    const previousThreshold = process.env.ORDER_WORKBENCH_SLOW_MS;
    process.env.ORDER_WORKBENCH_SLOW_MS = '0';
    database.getMongoConnectionTelemetry.mockResolvedValue({
      pingMs: null,
      driverRoundTripMs: null,
      errorCode: 'MONGO_TELEMETRY_FAILED',
    });

    try {
      await expect(service.listOrderWorkbench({ page: 1, limit: 20 }, { permissions: ['ORDERS:READ'] }))
        .resolves.toMatchObject({ total: 1 });
      expect(logger.warn).toHaveBeenCalledWith('slow_order_workbench_request', expect.objectContaining({
        mongoConnection: expect.objectContaining({ errorCode: 'MONGO_TELEMETRY_FAILED' }),
      }));
    } finally {
      if (previousThreshold === undefined) delete process.env.ORDER_WORKBENCH_SLOW_MS;
      else process.env.ORDER_WORKBENCH_SLOW_MS = previousThreshold;
    }
  });

  test('loads plan listing and listing variant enrichment in parallel', async () => {
    const planListingId = '660000000000000000000811';
    const variantId = '660000000000000000000911';
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        items: [{ _id: itemId, orderId, shopId, sku: 'SKU-1', title: 'Custom Napkin', quantity: 1 }],
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValueOnce([{
      orderItemId: itemId,
      listingId: planListingId,
      listingVariantId: variantId,
    }]);
    let resolveListings;
    catalogPublic.getListingSummariesByIds.mockImplementationOnce(() => new Promise((resolve) => { resolveListings = resolve; }));

    const result = service.listOrderWorkbench({ page: 1, limit: 20 }, { permissions: ['ORDERS:READ'] });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    try {
      expect(catalogPublic.getListingSummariesByIds).toHaveBeenCalledWith([planListingId]);
      expect(catalogPublic.getListingVariantsByIds).toHaveBeenCalledWith([variantId]);
    } finally {
      while (!resolveListings) await new Promise((resolve) => setImmediate(resolve));
      resolveListings([{ _id: planListingId, sku: 'PLAN-LISTING' }]);
      await result;
    }
  });

  test('returns latest open case with workbench rows', async () => {
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        items: [{ _id: itemId, orderId, shopId, sku: 'SKU-1' }],
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    orderCaseRepository.listLatestOpenByOrderIds.mockResolvedValueOnce([{
      _id: '660000000000000000000901',
      orderId,
      title: 'Need buyer photo',
      status: 'OPEN',
    }]);

    const result = await service.listOrderWorkbench({}, { permissions: ['ORDERS:READ'] });

    expect(result.items[0].case).toMatchObject({
      orderId,
      title: 'Need buyer photo',
      status: 'OPEN',
    });
  });

  test('returns workbench tracking summary when shipment exists', async () => {
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{
        _id: orderId,
        shopId,
        externalOrderId: '114-1',
        items: [{
          _id: itemId,
          orderId,
          shopId,
          sku: 'J2508-TS1S-05032026-335',
          quantity: 1,
        }],
      }],
      total: 1,
      page: 1,
      limit: 20,
      tabCounts: { ALL: 1 },
    });
    shipmentPublic.listSummariesByOrderItemIds.mockResolvedValueOnce([{
      orderItemId: itemId,
      shipmentId: '660000000000000000000901',
      carrier: 'USPS',
      trackingNumber: '940011189922385',
      trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=940011189922385',
      status: 'SHIPPED',
    }]);

    const result = await service.listOrderWorkbench({}, { permissions: ['ORDERS:READ'] });

    expect(result.items[0].items[0].tracking).toMatchObject({
      shipmentId: '660000000000000000000901',
      carrier: 'USPS',
      trackingNumber: '940011189922385',
      status: 'SHIPPED',
    });
  });

  test('enriches order item timeline actor profiles', async () => {
    const actorId = '660000000000000000000901';
    orderTimelineService.listByOrderItem.mockResolvedValueOnce({
      items: [{
        _id: '660000000000000000000801',
        orderId,
        orderItemId: itemId,
        shopId,
        eventType: 'ORDER_ITEM_STATUS_CHANGED',
        source: 'USER',
        actorId,
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValueOnce([{
      accountId: actorId,
      fullName: 'Nguyen Mai Phuong',
      employeeCode: 'J2508',
    }]);

    const result = await service.listOrderItemTimeline(itemId, {}, { permissions: ['ORDERS:READ'] });

    expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([actorId]);
    expect(result.items[0].actor).toMatchObject({
      accountId: actorId,
      fullName: 'Nguyen Mai Phuong',
      employeeCode: 'J2508',
      displayName: 'Nguyen Mai Phuong',
    });
  });

  test('includes shipment facts in expanded order rows for shared workflow projection', async () => {
    shipmentPublic.listSummariesByOrderItemIds.mockResolvedValueOnce([{
      orderItemId: itemId,
      status: 'SHIPPED',
      trackingNumber: '940011189922385',
    }]);

    const result = await service.getExpandedOrder(orderId, { permissions: ['ORDERS:READ'] });

    expect(result.items[0].tracking).toMatchObject({
      status: 'SHIPPED',
      trackingNumber: '940011189922385',
    });
  });

  test('falls back to auth account profile when timeline profile lookup misses actor', async () => {
    const actorId = '660000000000000000000902';
    orderTimelineService.listByOrderItem.mockResolvedValueOnce({
      items: [{
        _id: '660000000000000000000802',
        orderId,
        orderItemId: itemId,
        shopId,
        eventType: 'MANUAL_VENDOR_MATCHED',
        source: 'MAPPING',
        actorId,
      }],
      total: 1,
      page: 1,
      limit: 20,
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValueOnce([]);
    authPublic.getCurrentAccount.mockResolvedValueOnce({
      account: { _id: actorId, email: 'actor@example.com' },
      profile: {
        accountId: actorId,
        fullName: 'Nguyen Van Hieu',
        employeeCode: 'J2501',
      },
    });

    const result = await service.listOrderItemTimeline(itemId, {}, { permissions: ['ORDERS:READ'] });

    expect(authPublic.getCurrentAccount).toHaveBeenCalledWith(actorId);
    expect(result.items[0].actor).toMatchObject({
      accountId: actorId,
      fullName: 'Nguyen Van Hieu',
      employeeCode: 'J2501',
      displayName: 'Nguyen Van Hieu',
    });
  });

  test('expanded order batches customization, mapping, and production for multiple items', async () => {
    const authContext = { permissions: ['ORDERS:READ'] };
    orderItemRepository.listAllByOrder.mockResolvedValueOnce([
      { _id: itemId, orderId, shopId, title: 'Custom Shirt' },
      { _id: secondItemId, orderId, shopId, title: 'Custom Mug' },
      { _id: thirdItemId, orderId, shopId, title: 'Custom Pillow' },
    ]);
    customizationPublic.listOrderItemCustomizationViews.mockResolvedValueOnce([
      { orderItemId: itemId, payloadId: '660000000000000000000501' },
      { orderItemId: secondItemId, payloadId: '660000000000000000000502' },
      { orderItemId: thirdItemId, payloadId: '660000000000000000000503' },
    ]);
    mappingPublic.listFulfillmentPlansByOrderItemIds.mockResolvedValueOnce([
      { orderItemId: itemId, status: 'READY' },
      { orderItemId: secondItemId, status: 'READY' },
      { orderItemId: thirdItemId, status: 'READY' },
    ]);
    productionPublic.listTaskSummariesByOrderItemIds.mockResolvedValueOnce([
      { orderItemId: itemId, productionStatus: 'NEED_SCALE' },
      { orderItemId: secondItemId, productionStatus: 'QC_PENDING' },
      { orderItemId: thirdItemId, productionStatus: 'READY_TO_SEND_VENDOR' },
    ]);

    const result = await service.getExpandedOrder(orderId, authContext);

    expect(customizationPublic.listOrderItemCustomizationViews).toHaveBeenCalledTimes(1);
    expect(mappingPublic.listFulfillmentPlansByOrderItemIds).toHaveBeenCalledTimes(1);
    expect(productionPublic.listTaskSummariesByOrderItemIds).toHaveBeenCalledTimes(1);
    expect(customizationPublic.listOrderItemCustomizationViews).toHaveBeenCalledWith(
      [itemId, secondItemId, thirdItemId],
      expect.objectContaining({ system: true }),
      undefined,
    );
    expect(mappingPublic.listFulfillmentPlansByOrderItemIds).toHaveBeenCalledWith(
      [itemId, secondItemId, thirdItemId],
      expect.objectContaining({ system: true }),
    );
    expect(productionPublic.listTaskSummariesByOrderItemIds).toHaveBeenCalledWith(
      [itemId, secondItemId, thirdItemId],
      expect.objectContaining({ system: true }),
    );
    expect(result.items).toHaveLength(3);
    expect(result.items[2]).toMatchObject({
      fulfillmentPlan: { status: 'READY' },
      production: { productionStatus: 'READY_TO_SEND_VENDOR' },
      customization: { payloadId: '660000000000000000000503' },
    });
  });

  test('returns all 101 items in the expanded order projection', async () => {
    const items = Array.from({ length: 101 }, (_, index) => ({
      _id: `item-${index + 1}`,
      orderId,
      shopId,
      title: `Custom item ${index + 1}`,
    }));
    orderItemRepository.listAllByOrder.mockResolvedValueOnce(items);

    const result = await service.getExpandedOrder(orderId, { permissions: ['ORDERS:READ'] });

    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledWith(orderId);
    expect(customizationPublic.listOrderItemCustomizationViews).toHaveBeenCalledWith(
      items.map((item) => item._id),
      expect.objectContaining({ system: true }),
      undefined,
    );
    expect(result.items).toHaveLength(101);
    expect(result.items[100].item).toMatchObject({ _id: 'item-101' });
  });

  test('reads compact rows from Projection only when the guarded flag is enabled', async () => {
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const designerId = '660000000000000000000903';
    const projectionDesignerId = { toString: () => designerId };
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    projectionRepository.findPage.mockResolvedValueOnce({
      items: [{
        order: { _id: orderId },
        items: [{
          orderItemId: itemId,
          item: { _id: itemId },
          production: { assignedDesignUserId: projectionDesignerId, scaleBy: designerId },
        }],
      }],
      total: 1, page: 1, limit: 20,
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValueOnce([{
      accountId: designerId,
      employeeCode: 'J2520',
      fullName: 'Nguyễn Văn Dũng',
    }]);

    const auth = { permissions: ['ORDERS:READ', 'FINANCE:READ'] };
    financePublic.listActualFulfillmentTotals.mockResolvedValueOnce([{ orderItemId: itemId, totalAmount: 2379, currency: 'USD' }]);
    try {
      const result = await service.listOrderWorkbench({ page: 1, limit: 20 }, auth, { includeActualCosts: true });

      expect(projectionRepository.findPage).toHaveBeenCalledWith({ page: 1, limit: 20 });
      expect(financePublic.listActualFulfillmentTotals).toHaveBeenCalledWith([itemId], auth);
      expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([designerId]);
      expect(result.items[0].order).toEqual({ _id: orderId });
      expect(result.items[0].items[0]).toMatchObject({
        item: { _id: itemId },
        actualFulfillmentCost: { totalAmount: 2379, currency: 'USD' },
        production: {
          scaleBy: { employeeCode: 'J2520', name: 'Nguyễn Văn Dũng' },
        },
      });
      expect(customizationPublic.listOrderItemCustomizationViews).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('loads original SKUs in one batch for legacy workbench details only', async () => {
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    const auth = { permissions: ['ORDERS:READ'] };
    const page = {
      items: [{
        order: { _id: orderId },
        items: [
          { orderItemId: itemId, item: { _id: itemId, sku: 'J2608-ACO-C3' } },
          { orderItemId: secondItemId, item: { _id: secondItemId, sku: 'J2608-ACO-C4' } },
          { orderItemId: thirdItemId, item: { _id: thirdItemId, sku: 'J2605-ACO-C5', originalSku: null } },
        ],
      }],
      total: 1,
    };
    projectionRepository.findPage.mockResolvedValue(page);
    orderItemRepository.findByIds.mockResolvedValueOnce([
      { _id: itemId, externalData: { originalSku: 'J2605-ACO-C3', payload: 'internal' } },
      { _id: secondItemId, externalData: { skuNormalization: { originalSku: 'J2605-ACO-C4' } } },
    ]);

    try {
      const result = await service.listOrderWorkbench({}, auth);
      expect(result.items[0].items.map(({ item }) => item.originalSku))
        .toEqual(['J2605-ACO-C3', 'J2605-ACO-C4', null]);
      expect(result.items[0].items[0].item).not.toHaveProperty('externalData');
      expect(orderItemRepository.findByIds).toHaveBeenCalledTimes(1);
      expect(orderItemRepository.findByIds).toHaveBeenCalledWith([itemId, secondItemId], {
        select: '_id externalData.originalSku externalData.skuNormalization.originalSku',
      });
      await service.listOrderWorkbench({ view: 'table' }, auth);
      expect(orderItemRepository.findByIds).toHaveBeenCalledTimes(1);
    } finally {
      projectionRepository.findPage.mockReset();
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('resolves actual scale workers from packed outputs without a task assignee', async () => {
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const workerId = '660000000000000000000905';
    const worker = { accountId: workerId, employeeCode: 'J2617', fullName: 'Scale contributor' };
    const outputs = ['FRONT', 'RIGHT_SLEEVE'].map(slotKey => ({
      slotKey, outputWorkerId: workerId, outputAssetId: '660000000000000000000808',
    }));
    const packed = packWorkbenchItem({
      orderItemId: itemId,
      item: { _id: itemId, originalSku: null },
      production: { assignedDesignUserId: null, qcPreviewFileChecks: outputs },
    });
    expect(packed.production._packedBson).toBeDefined();
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    projectionRepository.findPage.mockResolvedValueOnce({
      items: [{ order: { _id: orderId }, items: [packed] }],
      total: 1,
    });
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValueOnce([worker]);

    try {
      const result = await service.listOrderWorkbench({}, { permissions: ['ORDERS:READ'] });
      expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledTimes(1);
      expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([workerId]);
      expect(result.items[0].items[0].production.scaleWorkers)
        .toEqual([{ employeeCode: worker.employeeCode, name: worker.fullName }]);
      expect(packed.production).not.toHaveProperty('scaleWorkers');
    } finally {
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('resolves scale workers in source workbench rows', async () => {
    const previous = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const workerId = '660000000000000000000905';
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'false';
    orderRepository.listWorkbench.mockResolvedValueOnce({
      items: [{ _id: orderId, shopId, items: [{ _id: itemId, orderId }] }],
      total: 1,
    });
    productionPublic.listWorkbenchTaskSummariesByOrderItemIds.mockResolvedValueOnce([{
      orderItemId: itemId,
      assignedDesignUserId: null,
      scaledOutputs: [
        { outputWorkerId: workerId, outputAssetId: '660000000000000000000808' },
        { outputWorkerId: '660000000000000000000906', outputAssetId: null },
        { sourceType: 'PSD_TEMPLATE', outputWorkerId: '660000000000000000000907', outputAssetId: '660000000000000000000809' },
      ],
    }]);
    hrPublic.listEmployeeProfilesByAccountIds.mockResolvedValueOnce([
      { accountId: workerId, employeeCode: 'J2617', fullName: 'Scale contributor' },
    ]);

    try {
      const result = await service.listOrderWorkbench({}, { permissions: ['ORDERS:READ'] });
      expect(hrPublic.listEmployeeProfilesByAccountIds).toHaveBeenCalledWith([workerId]);
      expect(result.items[0].items[0].production.scaleWorkers)
        .toEqual([{ employeeCode: 'J2617', name: 'Scale contributor' }]);
    } finally {
      if (previous === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previous;
    }
  });

  test('logs slow projection workbench reads without delaying the response', async () => {
    const previousProjectionRead = process.env.ORDER_WORKBENCH_PROJECTION_READ;
    const previousThreshold = process.env.ORDER_WORKBENCH_SLOW_MS;
    process.env.ORDER_WORKBENCH_PROJECTION_READ = 'true';
    process.env.ORDER_WORKBENCH_SLOW_MS = '0';
    projectionRepository.findPage.mockResolvedValueOnce({
      items: [{ order: { _id: orderId }, items: [{ orderItemId: itemId, item: { _id: itemId } }] }],
      total: 1, page: 1, limit: 20,
    });
    let resolveTelemetry;
    database.getMongoConnectionTelemetry.mockReturnValue(new Promise((resolve) => { resolveTelemetry = resolve; }));

    try {
      await expect(Promise.race([
        service.listOrderWorkbench(
          { page: 1, limit: 20 },
          { permissions: ['ORDERS:READ'] },
          { rid: 'workbench-request', authTimings: { authAccount: 5420, employeeProfile: 17 } },
        ),
        new Promise((resolve) => setTimeout(() => resolve('telemetry-blocked'), 25)),
      ])).resolves.toMatchObject({ total: 1 });

      resolveTelemetry({ pingMs: 24, driverRoundTripMs: 31, errorCode: null });
      await new Promise((resolve) => setImmediate(resolve));

      expect(logger.warn).toHaveBeenCalledWith('slow_order_workbench_request', expect.objectContaining({
        projectionRead: true,
        rid: 'workbench-request',
        authTimings: { authAccount: 5420, employeeProfile: 17 },
        orderCount: 1,
        itemCount: 1,
        stageDurations: expect.objectContaining({
          projection: expect.any(Number),
          scaleAssignees: expect.any(Number),
        }),
        mongoConnection: { pingMs: 24, driverRoundTripMs: 31, errorCode: null },
      }));
    } finally {
      resolveTelemetry?.({ pingMs: 24, driverRoundTripMs: 31, errorCode: null });
      if (previousProjectionRead === undefined) delete process.env.ORDER_WORKBENCH_PROJECTION_READ;
      else process.env.ORDER_WORKBENCH_PROJECTION_READ = previousProjectionRead;
      if (previousThreshold === undefined) delete process.env.ORDER_WORKBENCH_SLOW_MS;
      else process.env.ORDER_WORKBENCH_SLOW_MS = previousThreshold;
    }
  });
});
