jest.mock('../../src/modules/shop/public', () => ({
  assertShopIsActive: jest.fn(),
}));
jest.mock('../../src/modules/order/services/etsyOrderStatus.service', () => ({ reconcile: jest.fn().mockResolvedValue(false) }));
jest.mock('../../src/modules/order/services/amazonOrderStatus.service', () => ({ reconcile: jest.fn().mockResolvedValue(false) }));

jest.mock('../../src/modules/hr/public', () => ({
  listEmployeeProfilesByEmployeeCodes: jest.fn(),
}));

jest.mock('../../src/modules/mapping/public', () => ({ normalizeSkuForContext: jest.fn() }));

jest.mock('../../src/modules/catalog/public', () => ({
  findOrCreateDraftListingForOrderItem: jest.fn(),
  getListingSummariesByIds: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../src/modules/order/repositories/order.repository', () => ({
  create: jest.fn(),
  findByExternalIdentity: jest.fn(),
  listImportIdentities: jest.fn(),
  updateFromExternalImport: jest.fn(),
  updateAssignedStaffIds: jest.fn(),
}));

jest.mock('../../src/modules/order/repositories/orderItem.repository', () => ({
  create: jest.fn(),
  findByExternalIdentity: jest.fn(),
  listAllByOrder: jest.fn(),
  listImportAsinsByOrderIds: jest.fn(),
  updateFromExternalImport: jest.fn(),
  updateListingId: jest.fn(),
}));

jest.mock('../../src/modules/order/services/orderTimeline.service', () => ({
  appendTimeline: jest.fn(),
}));

jest.mock('../../src/modules/order/services/orderCostCenterStatus.service', () => ({
  updateCostCenterStatusForOrder: jest.fn(),
  updatePsdStatusForOrder: jest.fn(),
}));

jest.mock('../../src/modules/order/services/orderItemStatusTransition.service', () => ({
  syncParentOrderStatus: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  upsertOrderWorkbenchBase: jest.fn(),
  rebuildOrderWorkbenchProjection: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

jest.mock('../../src/modules/finance/public', () => ({
  relinkFinanceRowsForOrderItem: jest.fn().mockResolvedValue({ linkedCount: 0 }),
  reconcileSkippedOrderItemFinance: jest.fn().mockResolvedValue({ linkedCount: 0 }),
  requestSnapshotRecalculation: jest.fn().mockResolvedValue({ queued: true }),
}));

jest.mock('../../src/modules/design/public', () => ({
  createPsdTemplateTask: jest.fn().mockResolvedValue({ created: true }),
}));

const shopPublic = require('../../src/modules/shop/public');
const hrPublic = require('../../src/modules/hr/public');
const catalogPublic = require('../../src/modules/catalog/public');
const designPublic = require('../../src/modules/design/public');
const orderRepository = require('../../src/modules/order/repositories/order.repository');
const orderItemRepository = require('../../src/modules/order/repositories/orderItem.repository');
const orderReadinessService = require('../../src/modules/order/services/orderCostCenterStatus.service');
const orderTimelineService = require('../../src/modules/order/services/orderTimeline.service');
const orderWorkbenchProjectionService = require('../../src/modules/order/services/orderWorkbenchProjection.service');
const orderItemStatusTransitionService = require('../../src/modules/order/services/orderItemStatusTransition.service');
const orderImportService = require('../../src/modules/order/services/orderImport.service');
const financePublic = require('../../src/modules/finance/public');

const twoItemDto = {
  shopId: 'shop-1',
  source: 'AMAZON_EXTENSION_REPORT',
  salesChannelCode: 'AMAZON',
  marketplaceCode: 'AMAZON_US',
  externalOrderId: '113-2',
  items: [
    { externalItemId: 'line-1', quantity: 1, sku: 'SKU-1' },
    { externalItemId: 'line-2', quantity: 1, sku: 'SKU-2' },
  ],
};

const oneItemDto = {
  ...twoItemDto,
  externalOrderId: '113-3',
  items: [twoItemDto.items[0]],
};

describe('orderImportService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    shopPublic.assertShopIsActive.mockResolvedValue(true);
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([]);
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue(null);
    orderRepository.updateAssignedStaffIds.mockResolvedValue({});
    orderItemRepository.listAllByOrder.mockResolvedValue([]);
    require('../../src/modules/order/services/etsyOrderStatus.service').reconcile.mockResolvedValue(false);
  });

  test('batch skip accepts only unchanged valid orders owned by the import shop', async () => {
    const dto = { ...oneItemDto, externalStatus: 'UNSHIPPED' };
    const candidates = [dto, ...['changed', 'other-shop', 'invalid', 'new'].map((externalOrderId) => ({
      ...dto, externalOrderId, items: externalOrderId === 'invalid' ? [] : dto.items,
    }))];
    orderRepository.listImportIdentities.mockResolvedValue([
      { _id: 'same', shopId: dto.shopId, externalOrderId: dto.externalOrderId, externalStatus: 'UNSHIPPED' },
      { _id: 'changed', shopId: dto.shopId, externalOrderId: 'changed', externalStatus: 'SHIPPED' },
      { _id: 'other', shopId: 'shop-2', externalOrderId: 'other-shop', externalStatus: 'UNSHIPPED' },
    ]);

    await expect(orderImportService.listUnchangedAmazonImportOrders(candidates)).resolves.toEqual([
      { externalOrderId: dto.externalOrderId, orderId: 'same' },
    ]);
    expect(orderRepository.listImportIdentities).toHaveBeenCalledTimes(1);
    expect(orderRepository.listImportIdentities).toHaveBeenCalledWith({
      salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US',
      externalOrderIds: [dto.externalOrderId, 'changed', 'other-shop', 'new'],
    });
    expect(orderItemRepository.listImportAsinsByOrderIds).not.toHaveBeenCalled();
    expect(catalogPublic.getListingSummariesByIds).not.toHaveBeenCalled();
  });

  test('batch skips cancelled orders with new line IDs but still checks active orders for ASIN changes', async () => {
    const dto = {
      ...oneItemDto, externalStatus: 'SHIPPED',
      items: [{ ...oneItemDto.items[0], externalItemId: 'new-line', asin: 'B0H7QZQX6H' }],
    };
    orderRepository.listImportIdentities.mockResolvedValueOnce([
      { _id: 'cancelled', externalOrderId: dto.externalOrderId, shopId: dto.shopId, status: 'CANCELLED', externalStatus: 'SHIPPED' },
      { _id: 'active', externalOrderId: 'active', shopId: dto.shopId, status: 'PROCESSING', externalStatus: 'SHIPPED' },
    ]);
    orderItemRepository.listImportAsinsByOrderIds.mockResolvedValueOnce([]);
    await expect(orderImportService.listUnchangedAmazonImportOrders([dto, { ...dto, externalOrderId: 'active' }]))
      .resolves.toEqual([{ externalOrderId: dto.externalOrderId, orderId: 'cancelled' }]);
    expect(orderItemRepository.listImportAsinsByOrderIds).toHaveBeenCalledWith(['active']);
  });

  test.each([false, true])('ignores a new extension line on a cancelled order (concurrent cancellation: %s)', async (concurrent) => {
    const order = { _id: 'order-1', shopId: oneItemDto.shopId, status: 'CANCELLED', externalStatus: 'UNSHIPPED' };
    if (concurrent) {
      orderRepository.findByExternalIdentity.mockResolvedValueOnce({ ...order, status: 'PROCESSING' });
      orderRepository.updateFromExternalImport.mockResolvedValueOnce(null);
    }
    orderRepository.findByExternalIdentity.mockResolvedValueOnce(order);
    orderRepository.updateFromExternalImport.mockResolvedValue(order);
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'unexpected', orderId: order._id });
    const result = await orderImportService.importExternalOrder({
      ...oneItemDto, externalStatus: 'SHIPPED', shippingAddress: { addressLine1: 'Updated street' },
      items: [{ ...oneItemDto.items[0], externalItemId: 'new-line', asin: 'B0H7QZQX6H' }],
    });
    expect(result).toMatchObject({ orderId: order._id, skipped: true, updated: false, itemResults: [] });
    expect(orderRepository.updateFromExternalImport).toHaveBeenCalledTimes(concurrent ? 1 : 0);
    expect(orderItemRepository.create).not.toHaveBeenCalled();
    expect(orderItemRepository.updateFromExternalImport).not.toHaveBeenCalled();
    expect(orderItemStatusTransitionService.syncParentOrderStatus).not.toHaveBeenCalled();
    expect(require('../../src/modules/order/services/amazonOrderStatus.service').reconcile).not.toHaveBeenCalled();
    expect(orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection).not.toHaveBeenCalled();
  });

  test('an unchanged Amazon status cannot hide a changed apartment in a batch', async () => {
    const shippingAddress = { addressLine1: '123 Main St', addressLine2: 'Apt 1', countryCode: 'US' };
    orderRepository.listImportIdentities.mockResolvedValueOnce([{
      _id: 'same', shopId: oneItemDto.shopId, externalOrderId: oneItemDto.externalOrderId, shippingAddress,
    }]);
    await expect(orderImportService.listUnchangedAmazonImportOrders([{
      ...oneItemDto, shippingAddress: { ...shippingAddress, addressLine2: 'Apt 2' },
    }])).resolves.toEqual([]);
  });

  test('Amazon batch compares the source address even after the operator changed the street', async () => {
    const { computeAddressKey } = require('../../src/modules/order/repositories/addressValidationCache.repository');
    const dto = { ...oneItemDto, shippingAddress: { addressLine1: 'Source St' } };
    const locked = {
      _id: 'same', shopId: dto.shopId, externalOrderId: dto.externalOrderId, addressValidationStatus: 'OVERRIDDEN',
      shippingAddress: { addressLine1: 'Manual St' }, lastImportedAddressKey: computeAddressKey(dto.shippingAddress),
    };
    orderRepository.listImportIdentities.mockResolvedValue([locked]);
    await expect(orderImportService.listUnchangedAmazonImportOrders([dto])).resolves.toEqual([
      { externalOrderId: dto.externalOrderId, orderId: 'same' },
    ]);
    await expect(orderImportService.listUnchangedAmazonImportOrders([{
      ...dto, shippingAddress: { addressLine1: 'Changed St' },
    }])).resolves.toEqual([]);
  });

  test('batch skip requires a matching saved and linked ASIN for each reported item with listing data', async () => {
    const dto = {
      ...oneItemDto,
      externalStatus: 'UNSHIPPED',
      items: [{ ...oneItemDto.items[0], externalItemId: ' line-1 ', asin: ' b0h7qzqx6h ', title: 'Test listing' }],
    };
    const externalOrderIds = ['same', 'changed-asin', 'missing-asin', 'different-line', 'wrong-listing', 'missing-listing'];
    const candidates = externalOrderIds.map((externalOrderId) => ({ ...dto, externalOrderId }));
    orderRepository.listImportIdentities.mockResolvedValue(externalOrderIds.map((externalOrderId) => ({
      _id: externalOrderId, shopId: dto.shopId, externalOrderId, externalStatus: dto.externalStatus,
    })));
    orderItemRepository.listImportAsinsByOrderIds.mockResolvedValue([
      { orderId: 'same', externalItemId: 'line-1', asin: 'B0H7QZQX6H', listingId: 'correct-listing' },
      { orderId: 'changed-asin', externalItemId: 'line-1', asin: 'B0H7QZQX6J' },
      { orderId: 'missing-asin', externalItemId: 'line-1', asin: null },
      { orderId: 'different-line', externalItemId: 'line-2', asin: 'B0H7QZQX6H' },
      { orderId: 'wrong-listing', externalItemId: 'line-1', asin: 'B0H7QZQX6H', listingId: 'wrong-listing' },
      { orderId: 'missing-listing', externalItemId: 'line-1', asin: 'B0H7QZQX6H' },
    ]);
    catalogPublic.getListingSummariesByIds.mockResolvedValueOnce([
      { _id: 'correct-listing', asin: 'B0H7QZQX6H' },
      { _id: 'wrong-listing', asin: 'B0H7QZQX6J' },
    ]);

    await expect(orderImportService.listUnchangedAmazonImportOrders(candidates)).resolves.toEqual([
      { externalOrderId: 'same', orderId: 'same' },
    ]);
    expect(orderItemRepository.listImportAsinsByOrderIds).toHaveBeenCalledTimes(1);
    expect(orderItemRepository.listImportAsinsByOrderIds).toHaveBeenCalledWith(externalOrderIds);
    expect(catalogPublic.getListingSummariesByIds).toHaveBeenCalledTimes(1);
  });

  test('reconciles Etsy state after rebuilding projection and returns terminal result to import pipeline', async () => {
    const etsyOrder = { _id: 'order-1', shopId: 'shop-1', salesChannelCode: 'ETSY', externalStatus: 'CANCELLED' };
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue(etsyOrder);
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', status: 'CUSTOMIZATION_PENDING' });
    const statusService = require('../../src/modules/order/services/etsyOrderStatus.service');
    statusService.reconcile.mockResolvedValue(true);
    const result = await orderImportService.importExternalOrder({
      ...oneItemDto, source: 'MANUAL_EXCEL', salesChannelCode: 'ETSY', marketplaceCode: 'ETSY_US', externalStatus: 'CANCELLED', paymentStatus: 'REFUNDED',
    });
    expect(result.terminal).toBe(true);
    expect(statusService.reconcile).toHaveBeenCalledWith(etsyOrder);
    expect(orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection.mock.invocationCallOrder[0])
      .toBeLessThan(statusService.reconcile.mock.invocationCallOrder[0]);
  });

  test('rechecks order readiness after importing order items', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({
      _id: 'order-1',
      shopId: 'shop-1',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      externalOrderId: '113-1',
    });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({
      _id: 'item-1',
      orderId: 'order-1',
      shopId: 'shop-1',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      externalOrderId: '113-1',
      externalItemId: 'item-ext-1',
      quantity: 1,
    });

    await orderImportService.importExternalOrder({
      shopId: 'shop-1',
      source: 'AMAZON_EXTENSION_REPORT',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      externalOrderId: '113-1',
      items: [{
        externalItemId: 'item-ext-1',
        quantity: 1,
        sku: 'SKU-1',
      }],
    });

    expect(orderReadinessService.updateCostCenterStatusForOrder).toHaveBeenCalledWith('order-1');
    expect(orderReadinessService.updatePsdStatusForOrder).toHaveBeenCalledWith('order-1');
  });

  test('relinks imported finance rows before recalculating each order item', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      items: [{ externalItemId: 'line-1', quantity: 1, sku: 'SKU-1' }],
    });

    expect(financePublic.relinkFinanceRowsForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      shopId: 'shop-1',
      externalOrderId: '113-3',
      externalItemId: 'line-1',
      sku: 'SKU-1',
      orderItemId: 'item-1',
    }));
    expect(financePublic.requestSnapshotRecalculation).toHaveBeenCalledWith({
      orderItemId: 'item-1', reason: 'ORDER_IMPORTED',
    });
  });

  test('creates the workbench projection after imported items are persisted', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1' });

    await orderImportService.importExternalOrder(oneItemDto);

    expect(orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection).toHaveBeenCalledWith(
      'order-1',
      { permissions: ['ORDERS:READ'], system: true },
      { source: 'ORDER_IMPORT' },
    );
  });

  test('assigns every distinct staff account resolved from item SKU prefixes', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create
      .mockResolvedValueOnce({ _id: 'item-1', orderId: 'order-1' })
      .mockResolvedValueOnce({ _id: 'item-2', orderId: 'order-1' })
      .mockResolvedValueOnce({ _id: 'item-3', orderId: 'order-1' });
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([
      { employeeCode: 'J2501', accountId: 'account-1' },
      { employeeCode: 'J2502', accountId: 'account-2' },
    ]);

    await orderImportService.importExternalOrder({
      ...twoItemDto,
      items: [
        { externalItemId: 'line-1', quantity: 1, sku: 'J2501-DM-2394-3' },
        { externalItemId: 'line-2', quantity: 1, sku: 'j2502-AB-1' },
        { externalItemId: 'line-3', quantity: 1, sku: 'J2501-OTHER' },
      ],
    });

    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledWith(['J2501', 'J2502']);
    expect(orderRepository.updateAssignedStaffIds).toHaveBeenCalledWith(
      'order-1',
      ['account-1', 'account-2'],
    );
  });

  test('creates and links a draft Listing for an imported Amazon ASIN that is not in Catalog', async () => {
    orderItemRepository.create.mockReset();
    orderItemRepository.updateListingId.mockReset();
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1', listingId: null });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({ _id: 'listing-1', qcStatus: 'DRAFT' });
    orderItemRepository.updateListingId.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1', listingId: 'listing-1' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      items: [{
        externalItemId: 'line-1', quantity: 1, sku: 'SKU-1', asin: 'B0H7QZQX6H', title: 'Imported Amazon shirt',
      }],
    });

    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalledWith({
      shopId: 'shop-1', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US',
      asin: 'B0H7QZQX6H', sku: 'SKU-1', title: 'Imported Amazon shirt', currency: null,
    }, { system: true, source: 'ORDER_IMPORT' });
    expect(orderItemRepository.updateListingId).toHaveBeenCalledWith('item-1', 'listing-1');
    expect(designPublic.createPsdTemplateTask).toHaveBeenCalledWith(
      expect.objectContaining({
        listingId: 'listing-1',
        orderId: 'order-1',
        orderItemId: 'item-1',
        priority: 'NORMAL',
      }),
      { system: true, source: 'AMAZON_ORDER_IMPORT' },
    );
    expect(orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection).toHaveBeenCalledWith(
      'order-1',
      { permissions: ['ORDERS:READ'], system: true },
      { source: 'ORDER_IMPORT' },
    );
  });

  test('uses marketplace SKU for catalog identity after seller normalization', async () => {
    orderItemRepository.create.mockReset();
    orderItemRepository.updateListingId.mockReset();
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1', listingId: null });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({ _id: 'listing-1', qcStatus: 'DRAFT' });
    orderItemRepository.updateListingId.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'SKU-1', listingId: 'listing-1' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      items: [{
        externalItemId: 'line-1', quantity: 1, sku: 'J2504-ACO-TEST', externalData: { originalSku: 'J2605-ACO-TEST' }, asin: 'B0H7QZQX6H', title: 'Imported Amazon shirt',
      }],
    });

    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalledWith({
      shopId: 'shop-1', salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US',
      asin: 'B0H7QZQX6H', sku: 'J2605-ACO-TEST', title: 'Imported Amazon shirt', currency: null,
    }, { system: true, source: 'ORDER_IMPORT' });
    expect(orderItemRepository.updateListingId).toHaveBeenCalledWith('item-1', 'listing-1');
    expect(designPublic.createPsdTemplateTask).toHaveBeenCalledWith(
      expect.objectContaining({
        listingId: 'listing-1',
        orderId: 'order-1',
        orderItemId: 'item-1',
        priority: 'NORMAL',
      }),
      { system: true, source: 'AMAZON_ORDER_IMPORT' },
    );
    expect(orderWorkbenchProjectionService.rebuildOrderWorkbenchProjection).toHaveBeenCalledWith(
      'order-1',
      { permissions: ['ORDERS:READ'], system: true },
      { source: 'ORDER_IMPORT' },
    );
  });

  test.each(['AMAZON', 'ETSY'])('skips auto PSD request when imported %s listing already has PSD', async (salesChannelCode) => {
    designPublic.createPsdTemplateTask.mockClear();
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-2', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-2', orderId: 'order-2', sku: 'SKU-2', listingId: null });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({
      _id: 'listing-2',
      defaultPsdTemplateAssetId: 'psd-asset-1',
    });
    orderItemRepository.updateListingId.mockResolvedValue({ _id: 'item-2', orderId: 'order-2', sku: 'SKU-2', listingId: 'listing-2' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      salesChannelCode,
      marketplaceCode: `${salesChannelCode}_US`,
      items: [{
        externalItemId: 'line-2', quantity: 1, sku: 'SKU-2', asin: 'B0H7QZQX6H', title: 'Amazon shirt with PSD',
      }],
    });

    expect(designPublic.createPsdTemplateTask).not.toHaveBeenCalled();
  });

  test.each([
    [{ externalListingId: '123456', sku: '' }, '123456'],
    [{ externalListingId: null, sku: 'ETSY-SKU' }, null],
  ])('creates an Etsy listing and requests PSD with identity %j', async (identity, etsyListingId) => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-etsy', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-etsy', orderId: 'order-etsy', ...identity });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({ _id: 'listing-etsy' });
    orderItemRepository.updateListingId.mockResolvedValue({ _id: 'item-etsy', orderId: 'order-etsy', listingId: 'listing-etsy' });
    await orderImportService.importExternalOrder({
      ...oneItemDto, source: 'MANUAL_EXCEL', salesChannelCode: 'ETSY', marketplaceCode: 'ETSY_US',
      items: [{ externalItemId: 'line-etsy', quantity: 1, title: 'Etsy ornament', ...identity }],
    });
    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalledWith(
      expect.objectContaining({ salesChannelCode: 'ETSY', etsyListingId, sku: identity.sku, title: 'Etsy ornament' }),
      { system: true, source: 'ORDER_IMPORT' },
    );
    expect(designPublic.createPsdTemplateTask).toHaveBeenCalledWith(
      expect.objectContaining({ listingId: 'listing-etsy', orderId: 'order-etsy', orderItemId: 'item-etsy' }),
      { system: true, source: 'ETSY_ORDER_IMPORT' },
    );
  });

  test('writes the resolved seller to each imported workbench item', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-1', orderId: 'order-1', sku: 'J2501-DM-2394-3' });
    hrPublic.listEmployeeProfilesByEmployeeCodes.mockResolvedValue([
      { employeeCode: 'J2501', accountId: 'account-1', fullName: 'Nguyen Van A' },
    ]);

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      items: [{ externalItemId: 'line-1', quantity: 1, sku: 'J2501-DM-2394-3' }],
    });

    expect(orderWorkbenchProjectionService.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      'order-1',
      'item-1',
      { seller: { employeeCode: 'J2501', name: 'Nguyen Van A' } },
      { source: 'ORDER_IMPORT' },
    );
  });

  test('clears stale assignments when no SKU prefix resolves on re-import', async () => {
    const existingOrder = { _id: 'order-1', shopId: 'shop-1', assignedStaffIds: ['old-account'] };
    orderRepository.findByExternalIdentity.mockResolvedValue(existingOrder);
    orderRepository.updateFromExternalImport.mockResolvedValue(existingOrder);
    orderItemRepository.findByExternalIdentity.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });
    orderItemRepository.updateFromExternalImport.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      source: 'MANUAL_EXCEL',
      items: [{ externalItemId: 'line-1', quantity: 1, sku: null }],
    });

    expect(orderRepository.updateAssignedStaffIds).toHaveBeenCalledWith('order-1', []);
  });

  test('absolutely skips an existing order from an Amazon extension report', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });

    const result = await orderImportService.importExternalOrder(oneItemDto);

    expect(result).toMatchObject({ orderId: 'order-1', created: false, updated: false, skipped: true, itemResults: [] });
    expect(orderRepository.updateFromExternalImport).not.toHaveBeenCalled();
    expect(orderItemRepository.findByExternalIdentity).not.toHaveBeenCalled();
    expect(orderItemRepository.listImportAsinsByOrderIds).not.toHaveBeenCalled();
    expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
    expect(orderReadinessService.updateCostCenterStatusForOrder).not.toHaveBeenCalled();
    expect(orderReadinessService.updatePsdStatusForOrder).not.toHaveBeenCalled();
  });

  test.each([null, 'B0H7QZQX6J'])('reimports an unchanged-status Amazon order when the saved ASIN is %s', async (previousAsin) => {
    const order = { _id: 'order-1', shopId: 'shop-1', externalStatus: 'UNSHIPPED' };
    const item = { _id: 'item-1', orderId: 'order-1', externalItemId: 'line-1', asin: previousAsin };
    orderRepository.findByExternalIdentity.mockResolvedValue(order);
    orderRepository.updateFromExternalImport.mockResolvedValue(order);
    orderItemRepository.findByExternalIdentity.mockResolvedValue(item);
    orderItemRepository.listImportAsinsByOrderIds.mockResolvedValue([item]);
    orderItemRepository.updateFromExternalImport.mockResolvedValue({ ...item, asin: 'B0H7QZQX6H' });

    const result = await orderImportService.importExternalOrder({
      ...oneItemDto,
      externalStatus: 'UNSHIPPED',
      items: [{ ...oneItemDto.items[0], asin: 'B0H7QZQX6H' }],
    });

    expect(result).toMatchObject({ updated: true, itemResults: [{ orderItemId: 'item-1', updated: true }] });
    expect(orderItemRepository.updateFromExternalImport).toHaveBeenCalledWith(
      'item-1', expect.objectContaining({ set: expect.objectContaining({ asin: 'B0H7QZQX6H' }) }),
    );
  });

  test('a status report without ASIN keeps the ASIN seller for assignments and finance', async () => {
    const order = { _id: 'order-1', shopId: 'shop-1', externalStatus: 'UNSHIPPED', orderedAt: new Date() };
    const originalSku = 'J2605-PMTS-123';
    const sku = 'J2508-PMTS-123';
    const item = { _id: 'item-1', orderId: order._id, asin: 'B0HBBN933R', sku };
    orderRepository.findByExternalIdentity.mockResolvedValueOnce(order);
    orderRepository.updateFromExternalImport.mockResolvedValueOnce(order);
    orderItemRepository.findByExternalIdentity.mockResolvedValueOnce(item);
    orderItemRepository.updateFromExternalImport.mockResolvedValueOnce(item);
    const mapping = require('../../src/modules/mapping/public');
    const normalized = { originalSku, canonicalSku: sku, appliedRuleIds: ['specific'] };
    mapping.normalizeSkuForContext.mockResolvedValueOnce(normalized);
    await orderImportService.importExternalOrder({
      ...oneItemDto, externalStatus: 'SHIPPED',
      items: [{ ...oneItemDto.items[0], asin: null, sku: 'J2504-PMTS-123', externalData: { originalSku } }],
    });
    expect(mapping.normalizeSkuForContext).toHaveBeenCalledWith(originalSku, expect.objectContaining({
      asin: item.asin, orderedAt: order.orderedAt, shopId: order.shopId,
    }));
    expect(orderItemRepository.updateFromExternalImport.mock.calls[0][1].set).toMatchObject({
      sku, externalData: { originalSku, skuNormalization: normalized },
    });
    expect(hrPublic.listEmployeeProfilesByEmployeeCodes).toHaveBeenCalledWith(['J2508']);
    expect(financePublic.relinkFinanceRowsForOrderItem).toHaveBeenCalledWith(expect.objectContaining({ sku }));
  });

  test('preserves the saved ASIN when a status update has a blank Amazon report ASIN', async () => {
    const order = { _id: 'order-1', shopId: 'shop-1', externalStatus: 'UNSHIPPED' };
    const item = { _id: 'item-1', orderId: 'order-1', externalItemId: 'line-1', asin: 'B0H7QZQX6H' };
    orderRepository.findByExternalIdentity.mockResolvedValue(order);
    orderRepository.updateFromExternalImport.mockResolvedValue({ ...order, externalStatus: 'SHIPPED' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(item);
    orderItemRepository.updateFromExternalImport.mockResolvedValue(item);

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      externalStatus: 'SHIPPED',
      items: [{ ...oneItemDto.items[0], asin: null }],
    });

    const [, update] = orderItemRepository.updateFromExternalImport.mock.calls[0];
    expect(update.set).not.toHaveProperty('asin');
    expect(orderItemRepository.listImportAsinsByOrderIds).not.toHaveBeenCalled();
  });

  test('relinks finance rows when an existing Amazon extension order is skipped', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue({ _id: 'order-1', shopId: 'shop-1' });
    orderItemRepository.listAllByOrder.mockResolvedValue([{
      _id: 'item-1',
      externalItemId: 'line-1',
      sku: 'SKU-1',
    }]);

    await orderImportService.importExternalOrder(oneItemDto);

    expect(orderItemRepository.listAllByOrder).toHaveBeenCalledWith('order-1', { select: 'externalItemId sku' });
    expect(financePublic.reconcileSkippedOrderItemFinance).toHaveBeenCalledWith(expect.objectContaining({
      orderId: 'order-1',
      orderItemId: 'item-1',
      externalItemId: 'line-1',
      sku: 'SKU-1',
    }), { requireSnapshotRequest: false });
    expect(financePublic.requestSnapshotRecalculation).not.toHaveBeenCalled();
  });

  test('retries a partial item import without recalculating readiness after the failed attempt', async () => {
    const existingOrder = { _id: 'order-1', shopId: 'shop-1' };
    const existingFirstItem = {
      _id: 'item-1', orderId: 'order-1', externalItemId: 'line-1',
    };
    const createdFirstItem = { ...existingFirstItem };
    const createdSecondItem = {
      _id: 'item-2', orderId: 'order-1', externalItemId: 'line-2',
    };

    orderRepository.findByExternalIdentity
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingOrder);
    orderRepository.create.mockResolvedValue(existingOrder);
    orderRepository.updateFromExternalImport.mockResolvedValue(existingOrder);
    orderItemRepository.findByExternalIdentity
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingFirstItem)
      .mockResolvedValueOnce(null);
    orderItemRepository.create
      .mockResolvedValueOnce(createdFirstItem)
      .mockRejectedValueOnce(new Error('second item write failed'));

    await expect(orderImportService.importExternalOrder({ ...twoItemDto, source: 'MANUAL_EXCEL' })).rejects.toThrow('second item write failed');
    expect(orderReadinessService.updateCostCenterStatusForOrder).not.toHaveBeenCalled();
    expect(orderReadinessService.updatePsdStatusForOrder).not.toHaveBeenCalled();

    orderItemRepository.create.mockResolvedValueOnce(createdSecondItem);

    const result = await orderImportService.importExternalOrder({ ...twoItemDto, source: 'MANUAL_EXCEL' });

    expect(result.itemResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalItemId: 'line-1', updated: true }),
      expect.objectContaining({ externalItemId: 'line-2', created: true }),
    ]));
  });

  test('does not overwrite an item status on re-import after production', async () => {
    const existingOrder = { _id: 'order-1', shopId: 'shop-1' };
    const existingItem = {
      _id: 'item-1', orderId: 'order-1', externalItemId: 'line-1', status: 'SENT_TO_VENDOR',
    };

    orderRepository.findByExternalIdentity.mockResolvedValue(existingOrder);
    orderRepository.updateFromExternalImport.mockResolvedValue(existingOrder);
    orderItemRepository.findByExternalIdentity.mockResolvedValue(existingItem);
    orderItemRepository.updateFromExternalImport.mockResolvedValue(existingItem);

    await orderImportService.importExternalOrder({ ...oneItemDto, source: 'MANUAL_EXCEL' });

    const [, updatePayload] = orderItemRepository.updateFromExternalImport.mock.calls[0];
    expect(updatePayload).not.toHaveProperty('set.status');
    expect(orderItemRepository.create).not.toHaveBeenCalled();
  });

  test('rejects a global order identity already owned by another shop', async () => {
    orderRepository.findByExternalIdentity.mockResolvedValue({
      _id: 'order-1',
      shopId: 'shop-1',
    });

    await expect(orderImportService.importExternalOrder({
      ...oneItemDto,
      shopId: 'shop-2',
    })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
      details: {
        requestedShopId: 'shop-2',
        identity: {
          salesChannelCode: 'AMAZON',
          marketplaceCode: 'AMAZON_US',
          externalOrderId: '113-3',
        },
      },
    });

    expect(orderRepository.updateFromExternalImport).not.toHaveBeenCalled();
    expect(orderItemRepository.create).not.toHaveBeenCalled();
    expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
    expect(orderReadinessService.updateCostCenterStatusForOrder).not.toHaveBeenCalled();
  });

  test('rejects a different shop after duplicate-key race recovery', async () => {
    orderRepository.findByExternalIdentity
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'order-1', shopId: 'shop-1' });
    orderRepository.create.mockRejectedValue(Object.assign(
      new Error('E11000 duplicate key'),
      { code: 11000 },
    ));

    await expect(orderImportService.importExternalOrder({
      ...oneItemDto,
      shopId: 'shop-2',
    })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });

    expect(orderRepository.updateFromExternalImport).not.toHaveBeenCalled();
    expect(orderItemRepository.create).not.toHaveBeenCalled();
    expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
  });

  test('continues same-shop import after duplicate-key race recovery', async () => {
    const recoveredOrder = { _id: 'order-1', shopId: 'shop-1' };
    const createdItem = { _id: 'item-1', orderId: 'order-1', externalItemId: 'line-1' };

    orderRepository.findByExternalIdentity
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(recoveredOrder);
    orderRepository.create.mockRejectedValue(Object.assign(
      new Error('E11000 duplicate key'),
      { code: 11000 },
    ));
    orderRepository.updateFromExternalImport.mockResolvedValue(recoveredOrder);
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue(createdItem);

    const result = await orderImportService.importExternalOrder({ ...oneItemDto, source: 'MANUAL_EXCEL' });

    expect(result).toMatchObject({ created: false, updated: true });
    expect(orderRepository.updateFromExternalImport).toHaveBeenCalledWith('order-1', expect.any(Object));
    expect(orderItemRepository.create).toHaveBeenCalledTimes(1);
  });

  test('rechecks a concurrent override and warns once when the report address differs', async () => {
    const original = {
      _id: 'order-1', shopId: 'shop-1', updatedAt: new Date(1), addressValidationStatus: 'WARNING',
      shippingAddress: { addressLine1: 'Manual St' },
    };
    const locked = { ...original, updatedAt: new Date(2), addressValidationStatus: 'OVERRIDDEN' };
    orderRepository.findByExternalIdentity.mockResolvedValueOnce(original).mockResolvedValue(locked);
    orderRepository.updateFromExternalImport.mockResolvedValueOnce(null).mockResolvedValue(locked);
    orderItemRepository.findByExternalIdentity.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });
    orderItemRepository.updateFromExternalImport.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });
    const dto = { ...oneItemDto, shippingAddress: { addressLine1: 'Imported St' } };
    const result = await orderImportService.importExternalOrder(dto);
    const [, retry] = orderRepository.updateFromExternalImport.mock.calls[1];
    expect(retry.set).not.toHaveProperty('shippingAddress');
    expect(retry.set).not.toHaveProperty('addressValidationStatus');
    expect(result.warnings).toEqual([expect.stringMatching(/manual override/i)]);
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'ORDER_REIMPORTED', message: result.warnings[0],
    }));
    orderRepository.findByExternalIdentity.mockResolvedValue({ ...locked, ...retry.set });
    await expect(orderImportService.importExternalOrder(dto)).resolves.toMatchObject({ skipped: true, warnings: [] });
    expect(orderRepository.updateFromExternalImport).toHaveBeenCalledTimes(2);
  });

  test('does not skip an existing Amazon extension order when externalStatus changes', async () => {
    const existingOrder = { _id: 'order-1', shopId: 'shop-1', salesChannelCode: 'AMAZON', externalStatus: 'UNSHIPPED' };
    const updatedOrder = { ...existingOrder, externalStatus: 'CANCELLED' };
    orderRepository.findByExternalIdentity.mockResolvedValue(existingOrder);
    orderRepository.updateFromExternalImport.mockResolvedValue(updatedOrder);
    orderItemRepository.findByExternalIdentity.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });
    orderItemRepository.updateFromExternalImport.mockResolvedValue({ _id: 'item-1', orderId: 'order-1' });

    const amazonOrderStatusService = require('../../src/modules/order/services/amazonOrderStatus.service');
    amazonOrderStatusService.reconcile.mockResolvedValue(true);

    const result = await orderImportService.importExternalOrder({
      ...oneItemDto,
      source: 'AMAZON_EXTENSION_REPORT',
      externalStatus: 'CANCELLED',
    });

    expect(result).toMatchObject({
      orderId: 'order-1',
      created: false,
      updated: true,
      terminal: true,
    });
    expect(orderRepository.updateFromExternalImport).toHaveBeenCalled();
    expect(amazonOrderStatusService.reconcile).toHaveBeenCalledWith(updatedOrder);
  });

  test('skips auto PSD request when imported order is already cancelled', async () => {
    designPublic.createPsdTemplateTask.mockClear();
    orderRepository.findByExternalIdentity.mockResolvedValue(null);
    orderRepository.create.mockResolvedValue({ _id: 'order-cancel', shopId: 'shop-1', salesChannelCode: 'AMAZON' });
    orderItemRepository.findByExternalIdentity.mockResolvedValue(null);
    orderItemRepository.create.mockResolvedValue({ _id: 'item-cancel', orderId: 'order-cancel', sku: 'SKU-CXL', listingId: null });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({
      _id: 'listing-cancel',
      defaultPsdTemplateAssetId: null,
    });
    orderItemRepository.updateListingId.mockResolvedValue({ _id: 'item-cancel', orderId: 'order-cancel', listingId: 'listing-cancel' });

    await orderImportService.importExternalOrder({
      ...oneItemDto,
      externalStatus: 'CANCELED',
      items: [{
        externalItemId: 'line-cancel',
        quantity: 1,
        sku: 'SKU-CXL',
        asin: 'B0H7QZQX6H',
        title: 'Cancelled Amazon shirt',
      }],
    });

    expect(designPublic.createPsdTemplateTask).not.toHaveBeenCalled();
  });
});
