const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const service = require('../../src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service');
const shipmentPublic = require('../../src/modules/shipment/public');

const id = () => new mongoose.Types.ObjectId();
const auth = { system: true, permissions: ['ORDERS:READ'] };
let mongo;
jest.setTimeout(30000);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('tracking_preview_test'));
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

test('returns zero counts and an empty TSV for a shop without shipments', async () => {
  const query = { shopId: String(id()), filter: 'PENDING', page: 1 };
  await expect(service.previewSubmission(query, auth)).resolves.toMatchObject({
    items: [], tsv: '', total: 0, counts: { all: 0, confirmed: 0, pending: 0 },
    summary: { totalShipments: 0, totalOrders: 0, confirmedOrders: 0 },
  });
});

test('Mongo counts pending preview orders and preserves overlapping replacements, filters and TSV', async () => {
  const db = mongoose.connection.db;
  const shopId = id();
  const shippingOrder = '113-0109098-4397052';
  const separateOrder = '113-0109098-4397053';
  const historyOrder = '113-0109098-4397054';
  const shippingOrderId = id();
  const separateOrderId = id();
  const originalItemId = id();
  const replacementItemId = id();
  const historyItemId = id();
  const separateItemId = id();
  const unresolvedItemId = id();
  await db.collection('orders').insertMany([
    { _id: shippingOrderId, shopId, shipByDate: new Date('2026-12-11T12:00:00Z') },
    { _id: separateOrderId, shopId, shipByDate: new Date('2026-12-10T12:00:00Z') },
  ]);
  await db.collection('orderitems').insertMany([
    { _id: originalItemId, shopId, externalOrderId: shippingOrder, externalItemId: '101', marketplaceQuantity: 2 },
    { _id: replacementItemId, shopId, replacementOfOrderItemId: String(originalItemId) },
    { _id: historyItemId, shopId, replacementOfOrderItemId: '' },
    { _id: separateItemId, shopId, externalOrderId: separateOrder, externalItemId: '102', marketplaceQuantity: 1 },
    { _id: unresolvedItemId, shopId, replacementOfOrderItemId: id() },
  ]);
  const shipment = (shippedAt, fields) => ({
    _id: id(), vendorSubmissionId: id(), shopId, status: 'SHIPPED',
    shippedAt: new Date(shippedAt), reportedShippedAt: new Date(shippedAt),
    carrier: 'USPS Ground Advantage', trackingNumber: '9214490374008505426627', ...fields,
  });
  await db.collection('shipments').insertMany([
    shipment('2026-12-03T12:00:00Z', { orderId: shippingOrderId, orderItemId: originalItemId, externalOrderId: shippingOrder, marketplaceConfirmationStatus: 'PENDING' }),
    shipment('2026-12-02T12:00:00Z', { orderId: separateOrderId, orderItemId: separateItemId, externalOrderId: separateOrder }),
    shipment('2026-12-04T12:00:00Z', { orderId: shippingOrderId, orderItemId: String(replacementItemId), externalOrderId: 'replacement', marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment('2026-12-02T12:00:00Z', { orderItemId: historyItemId, externalOrderId: historyOrder, marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment('2026-12-01T12:00:00Z', { externalOrderId: historyOrder, marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment('2026-12-01T12:00:00Z', { marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment('2026-12-01T12:00:00Z', { orderItemId: unresolvedItemId, externalOrderId: 'unresolved-replacement', marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment('2026-12-01T12:00:00Z', { shopId: id(), externalOrderId: 'another-shop', marketplaceConfirmationStatus: 'CONFIRMED' }),
  ]);
  const queries = [
    { page: 1, limit: 1 },
    { page: 2, limit: 1 },
    { page: 1, limit: 20, sort: 'shipByDate' },
    { page: 1, limit: 20, sort: '-shipByDate', rowStatus: 'statusReady', search: '5426627' },
  ].map(query => ({ ...query, shopId: String(shopId), filter: 'PENDING' }));

  const summarize = jest.spyOn(shipmentPublic, 'summarizeAmazonPendingPreview');
  const history = jest.spyOn(shipmentPublic, 'findShippedByShop');
  try {
    const optimized = await Promise.all(queries.map(query => service.previewSubmission(query, auth)));
    expect(summarize).toHaveBeenCalledTimes(queries.length);
    expect(history).not.toHaveBeenCalled();
    expect(optimized[2].counts).toEqual({ all: 5, confirmed: 4, pending: 2 });
    expect(optimized[2].summary).toMatchObject({ totalShipments: 7, totalOrders: 3, confirmedOrders: 2 });
    expect(optimized[2].tsv).toContain(shippingOrder + '\t101\t2\t');

    summarize.mockResolvedValue(null);
    const existing = await Promise.all(queries.map(query => service.previewSubmission(query, auth)));
    expect(optimized).toEqual(existing);
  } finally {
    history.mockRestore();
    summarize.mockRestore();
  }
});

test('uses the existing read if pending membership changes between Mongo reads', async () => {
  const shopId = id();
  const pendingId = id();
  const shipments = mongoose.connection.db.collection('shipments');
  await shipments.insertMany([
    { _id: pendingId, vendorSubmissionId: id(), status: 'SHIPPED', shopId, externalOrderId: 'pending' },
    { _id: id(), vendorSubmissionId: id(), status: 'SHIPPED', shopId, externalOrderId: 'history', marketplaceConfirmationStatus: 'CONFIRMED' },
  ]);
  const query = { shopId: String(shopId), filter: 'PENDING', page: 1 };
  const preflight = shipmentPublic.findAmazonPendingPreviewCandidates;
  const candidates = jest.spyOn(shipmentPublic, 'findAmazonPendingPreviewCandidates')
    .mockImplementationOnce(async (...args) => {
      const result = await preflight(...args);
      await shipments.updateOne({ _id: pendingId }, { $set: { marketplaceConfirmationStatus: 'CONFIRMED' } });
      return result;
    });
  const history = jest.spyOn(shipmentPublic, 'findShippedByShop');
  try {
    const result = await service.previewSubmission(query, auth);
    expect(history).toHaveBeenCalledWith(String(shopId), { limit: 0, confirmedIdentityOnly: true });
    expect(result).toMatchObject({ items: [], counts: { all: 2, confirmed: 2, pending: 0 }, summary: { totalShipments: 2 } });

    history.mockClear();
    expect(await service.previewSubmission(query, auth)).toEqual(result);
    expect(history).not.toHaveBeenCalled();
  } finally {
    candidates.mockRestore();
    history.mockRestore();
  }
});

test('keeps the complete pending count when the bounded Mongo preview falls back', async () => {
  const shopId = id();
  const backlog = 201;
  await mongoose.connection.db.collection('shipments').insertMany(Array.from({ length: backlog }, (_, index) => ({
    _id: id(), vendorSubmissionId: id(), shopId, status: 'SHIPPED', externalOrderId: 'pending-' + index,
  })));
  const history = jest.spyOn(shipmentPublic, 'findShippedByShop');
  try {
    const preview = await service.previewSubmission({ shopId: String(shopId), filter: 'PENDING', page: 1, limit: 20 }, auth);
    expect(history).toHaveBeenCalledWith(String(shopId), { limit: 0, confirmedIdentityOnly: true });
    expect(preview.total).toBe(backlog);
    expect(preview.counts).toEqual({ all: backlog, confirmed: 0, pending: backlog });
    expect(preview.items).toHaveLength(20);
  } finally {
    history.mockRestore();
  }
});

test('parallel history reads match direct Confirmed and All results for a large shop', async () => {
  const db = mongoose.connection.db;
  const shopId = id();
  const shippedAt = new Date('2026-12-03T12:00:00Z');
  const rows = Array.from({ length: 280 }, (_, i) => {
    const externalOrderId = `114-1234567-${String(Math.floor(i / 2)).padStart(7, '0')}`;
    const item = { _id: id(), shopId, externalOrderId, externalItemId: String(i + 1), marketplaceQuantity: 2 };
    return {
      item,
      shipment: {
        _id: id(), vendorSubmissionId: id(), shopId, orderItemId: item._id, externalOrderId,
        status: 'SHIPPED', marketplaceConfirmationStatus: i % 7 ? 'CONFIRMED' : 'PENDING',
        shippedAt, reportedShippedAt: shippedAt, updatedAt: shippedAt,
        carrier: 'USPS Ground Advantage', trackingNumber: '9214490374008505426627',
      },
    };
  });
  await db.collection('orderitems').insertMany(rows.map(row => row.item));
  await db.collection('shipments').insertMany(rows.map(row => row.shipment));

  const queries = [
    { filter: 'CONFIRMED', page: 1 },
    { filter: 'ALL', page: 2 },
    { filter: 'CONFIRMED', page: 1, search: '5426627', rowStatus: 'statusConfirmed' },
  ].map(query => ({ ...query, shopId: String(shopId), limit: 10 }));
  const previousStrategy = process.env.MONGO_PAGE_READ_STRATEGY;
  const order = require('../../src/modules/order/public');
  const findItems = jest.spyOn(order, 'findItemsForMarketplaceConfirmation');
  try {
    process.env.MONGO_PAGE_READ_STRATEGY = 'direct';
    const direct = await Promise.all(queries.map(query => service.previewSubmission(query, auth)));
    expect(findItems).toHaveBeenCalledTimes(queries.length);
    findItems.mockClear();

    delete process.env.MONGO_PAGE_READ_STRATEGY;
    const parallel = await Promise.all(queries.map(query => service.previewSubmission(query, auth)));
    expect(findItems).toHaveBeenCalledTimes(4 * queries.length);
    expect(parallel).toEqual(direct);
    expect(parallel[0].items).toHaveLength(10);
    expect(parallel[0].counts.all).toBe(140);
  } finally {
    findItems.mockRestore();
    if (previousStrategy === undefined) delete process.env.MONGO_PAGE_READ_STRATEGY;
    else process.env.MONGO_PAGE_READ_STRATEGY = previousStrategy;
  }
});

test('lists tracked orders with database pagination, grouped replacement shipments and exact tab counts', async () => {
  const db = mongoose.connection.db;
  const shopId = id();
  const otherShopId = id();
  const orderA = id();
  const replacement = id();
  const orderB = id();
  const orderC = id();
  const earlier = new Date('2026-12-10T12:00:00Z');
  const later = new Date('2026-12-11T12:00:00Z');
  const shipment = (orderId, externalOrderId, trackingNumber, fields = {}) => ({
    _id: id(), vendorSubmissionId: id(), shopId, orderId, status: 'SHIPPED', externalOrderId,
    trackingNumber, carrier: 'Carrier A', shippedAt: earlier, ...fields,
  });
  await db.collection('orders').insertMany([
    { _id: orderA, shopId, externalOrderId: 'ORDER-A', shipByDate: later },
    { _id: replacement, shopId, externalOrderId: 'ORDER-A-R1', shipByDate: later,
      externalData: { replacement: { rootExternalOrderId: 'ORDER-A' } } },
    { _id: orderB, shopId, externalOrderId: 'ORDER-B', shipByDate: earlier },
    { _id: orderC, shopId, externalOrderId: 'ORDER-C' },
  ]);
  await db.collection('shipments').insertMany([
    shipment(orderA, 'ORDER-A', 'TRACK-A', { marketplaceConfirmationStatus: 'CONFIRMED' }),
    shipment(replacement, 'ORDER-A-R1', 'TRACK-R1', { shippedAt: later }),
    shipment(orderB, 'ORDER-B', 'TRACK-PENDING', { marketplaceConfirmationStatus: 'SUBMITTED' }),
    shipment(orderC, 'ORDER-C', 'TRACK-NO-DATE', { marketplaceConfirmationStatus: 'FAILED' }),
    shipment(id(), 'EMPTY', '   '),
    shipment(id(), 'NOT-SHIPPED', 'TRACK-DRAFT', { status: 'TRACKING_PENDING' }),
    shipment(orderA, 'ORDER-A', 'TRACK-OTHER-SHOP', { shopId: otherShopId }),
  ]);
  const query = { shopId: String(shopId), page: 1, limit: 1, filter: 'PENDING', sort: 'shipByDate' };
  const validation = jest.spyOn(shipmentPublic, 'normalizeTrackingForAmazon');
  try {
    const first = await service.listTrackingOrders(query, auth);
    expect(first).toMatchObject({
      counts: { all: 3, pending: 3, confirmed: 1 }, total: 3,
      items: [{ externalOrderId: 'ORDER-B', shipments: [{ trackingNumber: 'TRACK-PENDING', status: 'SUBMITTED' }] }],
    });
    const second = await service.listTrackingOrders({ ...query, page: 2 }, auth);
    expect(second.items).toMatchObject([
      { externalOrderId: 'ORDER-A', shipByDate: later, shipments: [{ trackingNumber: 'TRACK-R1', status: 'PENDING' }] },
    ]);
    const third = await service.listTrackingOrders({ ...query, page: 3 }, auth);
    expect(third.items[0].externalOrderId).toBe('ORDER-C');
    const descending = await service.listTrackingOrders({ ...query, sort: '-shipByDate' }, auth);
    expect(descending.items[0].externalOrderId).toBe('ORDER-A');
    expect(await service.listTrackingOrders({ ...query, filter: 'CONFIRMED' }, auth)).toMatchObject({
      total: 1, items: [{ externalOrderId: 'ORDER-A', shipments: [{ trackingNumber: 'TRACK-A', status: 'CONFIRMED' }] }],
    });
    const match = await service.listTrackingOrders({ ...query, filter: 'ALL', search: 'TRACK-R1' }, auth);
    expect(match.total).toBe(1);
    expect(match.items[0].shipments.map(row => row.trackingNumber)).toEqual(['TRACK-R1', 'TRACK-A']);
    expect(match.counts).toEqual(first.counts);
    expect(await service.listTrackingOrders({ ...query, status: 'FAILED', search: '.*' }, auth))
      .toMatchObject({ total: 0, items: [] });
    expect(await service.listTrackingOrders({ ...query, status: 'FAILED' }, auth))
      .toMatchObject({ total: 1, items: [{ externalOrderId: 'ORDER-C' }] });
    expect(validation).not.toHaveBeenCalled();
  } finally {
    validation.mockRestore();
  }
});

test('denies tracking list access outside the authorized shop', async () => {
  const query = { shopId: String(id()), page: 1, limit: 10, filter: 'ALL' };
  await expect(service.listTrackingOrders(query, { tokenType: 'EXTENSION' })).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.listTrackingOrders(query, { permissions: [], scopes: [] })).rejects.toMatchObject({ statusCode: 403 });
});
