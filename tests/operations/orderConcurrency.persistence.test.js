const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../src/modules/vendorSubmission/public', () => ({ getByOrderItemId: jest.fn() }));
jest.mock('../../src/modules/shipment/public', () => ({ getShipmentByOrderItem: jest.fn() }));
jest.mock('../../src/modules/finance/public', () => ({
  requestSnapshotRecalculation: async () => ({ queued: true }),
  reconcileSkippedOrderItemFinance: jest.fn(),
}));
jest.mock('../../src/modules/shop/public', () => ({ assertShopIsActive: jest.fn() }));
jest.mock('../../src/modules/order/services/orderNotification.service', () => ({ notifyAssignedStaff: jest.fn() }));
jest.mock('../../src/modules/auth/public', () => ({ canAccessScope: jest.fn(() => true) }));
jest.mock('../../src/modules/production/public', () => ({ syncOrderAddressSnapshot: jest.fn() }));
jest.mock('../../src/shared/clients/smartyClient', () => ({ validateUsStreetAddress: jest.fn() }));

const auditPublic = require('../../src/modules/audit/public');
const smartyClient = require('../../src/shared/clients/smartyClient');
const productionPublic = require('../../src/modules/production/public');
const Order = require('../../src/modules/order/models/order.model');
const OrderCase = require('../../src/modules/order/models/orderCase.model');
const OrderItem = require('../../src/modules/order/models/orderItem.model');
const Workbench = require('../../src/modules/order/models/orderWorkbenchProjection.model');
const { cancelOrderItem } = require('../../src/modules/order/services/orderItemCancel.service');
const orderImport = require('../../src/modules/order/services/orderImport.service');
const OrderTimeline = require('../../src/modules/order/models/orderTimeline.model');
const orderRepository = require('../../src/modules/order/repositories/order.repository');
const orderCaseRepository = require('../../src/modules/order/repositories/orderCase.repository');
const addressService = require('../../src/modules/order/services/orderAddressValidation.service');
const caseService = require('../../src/modules/order/services/orderCase.service');

function releaseAfterTwoReads(repository, method) {
  const original = repository[method].bind(repository);
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return jest.spyOn(repository, method).mockImplementation(async (...args) => {
    const result = await original(...args);
    reads += 1;
    if (reads === 2) release();
    await gate;
    return result;
  });
}

describe('Order address and case concurrency persistence', () => {
  let database;
  let orderId;
  let caseId;
  let shopId;
  let actorId;

  beforeAll(async () => {
    database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(database.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await database.stop();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    await Promise.all([Order, OrderItem, Workbench, OrderCase, OrderTimeline].map(model => model.deleteMany({})));
    orderId = new mongoose.Types.ObjectId();
    caseId = new mongoose.Types.ObjectId();
    shopId = new mongoose.Types.ObjectId();
    actorId = new mongoose.Types.ObjectId();
    await Order.collection.insertOne({
      _id: orderId,
      shopId,
      caseStatus: 'OPEN',
      shippingAddress: {
        addressLine1: '1 Main St', city: 'Dallas', postalCode: '75001', countryCode: 'US',
      },
      addressValidationStatus: 'NOT_CHECKED',
      externalData: {},
      createdAt: new Date('2026-07-29T00:00:00.000Z'),
      updatedAt: new Date('2026-07-29T00:00:00.000Z'),
    });
    auditPublic.record.mockResolvedValue({ id: 'audit-1' });
    productionPublic.syncOrderAddressSnapshot.mockResolvedValue(null);
  });

  test('manual address update rolls back its Order row and timeline when audit fails', async () => {
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(addressService.updateShippingAddress(String(orderId), { city: 'Austin' }, {
      accountId: String(actorId), permissions: ['ORDERS:WRITE'], auditContext: {},
    })).rejects.toThrow('audit unavailable');

    expect((await Order.findById(orderId).lean()).shippingAddress.city).toBe('Dallas');
    expect(await OrderTimeline.countDocuments({ orderId })).toBe(0);
    expect(productionPublic.syncOrderAddressSnapshot).not.toHaveBeenCalled();
  });

  test('normalized validation rolls back its Order row and timeline when audit fails', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValue([{
      delivery_line_1: '1 Main Street',
      components: { city_name: 'Dallas', state_abbreviation: 'TX', zipcode: '75001' },
      analysis: { enhanced_match: 'postal-match' },
    }]);
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(addressService.validateAddress(String(orderId))).rejects.toThrow('audit unavailable');

    const persisted = await Order.findById(orderId).lean();
    expect(persisted.addressValidationStatus).toBe('NOT_CHECKED');
    expect(persisted.shippingAddress.addressLine1).toBe('1 Main St');
    expect(await OrderTimeline.countDocuments({ orderId })).toBe(0);
    expect(productionPublic.syncOrderAddressSnapshot).not.toHaveBeenCalled();
  });

  test('concurrent partial address merges allow one writer without overwriting it', async () => {
    const readBarrier = releaseAfterTwoReads(orderRepository, 'findById');

    const results = await Promise.allSettled([
      addressService.updateShippingAddress(String(orderId), { city: 'Austin' }),
      addressService.updateShippingAddress(String(orderId), { postalCode: '78701' }),
    ]);
    readBarrier.mockRestore();

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')[0].reason).toMatchObject({ statusCode: 409 });
    const persisted = await Order.findById(orderId).lean();
    expect([
      persisted.shippingAddress.city === 'Austin',
      persisted.shippingAddress.postalCode === '78701',
    ].filter(Boolean)).toHaveLength(1);
    expect(await OrderTimeline.countDocuments({ orderId })).toBe(1);
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
  });

  test('item cancellation preserves unrelated cases until the whole order is cancelled', async () => {
    const auth = { accountId: String(actorId), permissions: ['ORDERS:WRITE'] };
    const first = new mongoose.Types.ObjectId();
    const last = new mongoose.Types.ObjectId();
    await OrderItem.collection.insertMany([first, last].map(_id => ({
      _id, orderId, shopId, externalItemId: String(_id), status: 'NEED_PRODUCTION',
    })));
    await Workbench.collection.insertOne({
      orderId, caseStatus: 'OPEN', order: { caseStatus: 'OPEN' }, items: [first, last].map(orderItemId => ({ orderItemId, item: {} })),
    });
    await OrderCase.collection.insertMany([first, last, null].map(orderItemId => ({
      orderId, shopId, orderItemId, status: 'OPEN', caseType: 'VENDOR_SUBMISSION', title: 'Vendor error',
    })));
    await OrderCase.collection.insertOne({ orderId, shopId, status: 'RESOLVED', title: 'History' });

    await cancelOrderItem(String(first), {}, auth);
    expect(await OrderCase.countDocuments({ orderId, status: 'OPEN' })).toBe(2);
    expect(await OrderCase.findOne({ orderItemId: first }).lean()).toMatchObject({ status: 'CANCELLED', cancelledBy: actorId });
    expect(await Workbench.findOne({ orderId }).lean()).toMatchObject({ caseStatus: 'OPEN', case: { status: 'OPEN' } });

    await cancelOrderItem(String(last), {}, auth);
    await cancelOrderItem(String(last), {}, auth);
    expect(await Order.findById(orderId).lean()).toMatchObject({ status: 'CANCELLED', caseStatus: 'NONE' });
    expect(await Workbench.findOne({ orderId }).lean()).toMatchObject({ caseStatus: 'NONE', order: { caseStatus: 'NONE' }, case: null });
    expect(await OrderCase.countDocuments({ orderId, status: 'CANCELLED' })).toBe(3);
    expect(await OrderCase.countDocuments({ orderId, status: 'RESOLVED' })).toBe(1);
    expect(await OrderTimeline.countDocuments({ orderId, eventType: 'ORDER_CASE_CANCELLED' })).toBe(3);
    expect(auditPublic.record.mock.calls.filter(([event]) => event.action === 'ORDER_CASE_CANCELLED')).toHaveLength(3);
  });

  test('an extension reimport with a new line ID leaves a cancelled order and its cases untouched', async () => {
    const identity = { salesChannelCode: 'AMAZON', marketplaceCode: 'AMAZON_US', externalOrderId: '113-3' };
    const orderItemId = new mongoose.Types.ObjectId();
    await Order.collection.updateOne({ _id: orderId }, { $set: { ...identity, status: 'PROCESSING' } });
    await OrderItem.collection.insertOne({ _id: orderItemId, orderId, shopId, externalItemId: 'original', status: 'NEED_PRODUCTION' });
    await OrderCase.collection.insertOne({ _id: caseId, orderId, shopId, status: 'OPEN', title: 'Vendor issue' });
    await cancelOrderItem(String(orderItemId), {}, { permissions: ['ORDERS:WRITE'] });
    const dto = {
      ...identity, shopId: String(shopId), source: 'AMAZON_EXTENSION_REPORT', externalStatus: 'UNSHIPPED',
      items: [{ externalItemId: 'different', asin: 'B0H7QZQX6H', quantity: 1 }],
    };
    const skipped = await orderImport.listUnchangedAmazonImportOrders([dto]);
    expect(skipped.map(entry => String(entry.orderId))).toEqual([String(orderId)]);
    await expect(orderImport.importExternalOrder(dto)).resolves.toMatchObject({ skipped: true, itemResults: [] });
    await expect(orderImport.importExternalOrder({ ...dto, source: undefined, importSources: [dto.source] }))
      .resolves.toMatchObject({ skipped: true, itemResults: [] });
    expect(await Order.findById(orderId).lean()).toMatchObject({ status: 'CANCELLED', caseStatus: 'NONE' });
    expect(await OrderItem.find({ orderId }).lean()).toEqual([
      expect.objectContaining({ externalItemId: 'original', status: 'CANCELLED' }),
    ]);
    expect(await OrderCase.countDocuments({ orderId, status: 'OPEN' })).toBe(0);
    expect(await OrderCase.findById(caseId).lean()).toMatchObject({ status: 'CANCELLED' });
  });

  test('case audit failure rolls back cancellation of the item and order', async () => {
    const orderItemId = new mongoose.Types.ObjectId();
    await OrderItem.collection.insertOne({ _id: orderItemId, orderId, shopId, status: 'NEED_PRODUCTION' });
    await OrderCase.collection.insertOne({ _id: caseId, orderId, shopId, status: 'OPEN', title: 'Review' });
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(cancelOrderItem(String(orderItemId), {}, { permissions: ['ORDERS:WRITE'] }))
      .rejects.toThrow('audit unavailable');
    expect(await OrderItem.findById(orderItemId).lean()).toMatchObject({ status: 'NEED_PRODUCTION' });
    expect(await OrderCase.findById(caseId).lean()).toMatchObject({ status: 'OPEN' });
    expect(await Order.findById(orderId).lean()).toMatchObject({ caseStatus: 'OPEN' });
    expect(await OrderTimeline.countDocuments({ orderId })).toBe(0);
  });

  test('concurrent resolve and cancel allow one OPEN transition and one evidence set', async () => {
    await OrderCase.collection.insertOne({
      _id: caseId,
      orderId,
      shopId,
      status: 'OPEN',
      caseType: 'OTHER',
      severity: 'MEDIUM',
      title: 'Concurrent case',
      comments: [],
      createdAt: new Date('2026-07-29T00:00:00.000Z'),
      updatedAt: new Date('2026-07-29T00:00:00.000Z'),
    });
    const readBarrier = releaseAfterTwoReads(orderCaseRepository, 'findById');
    const auth = { accountId: String(actorId), permissions: ['ORDERS:WRITE'], auditContext: {} };

    const results = await Promise.allSettled([
      caseService.resolveOrderCase(String(caseId), { resolutionNote: 'Done' }, auth),
      caseService.cancelOrderCase(String(caseId), { cancelReason: 'Duplicate' }, auth),
    ]);
    readBarrier.mockRestore();

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')[0].reason).toMatchObject({ statusCode: 409 });
    expect(['RESOLVED', 'CANCELLED']).toContain((await OrderCase.findById(caseId).lean()).status);
    expect(await OrderTimeline.countDocuments({ orderId })).toBe(1);
    expect(auditPublic.record).toHaveBeenCalledTimes(1);
  });
});
