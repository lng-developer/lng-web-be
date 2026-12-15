const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Order = require('../../src/modules/order/models/order.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const Projection = require('../../src/modules/order/models/orderWorkbenchProjection.model');
const service = require('../../src/modules/report/services/report.service');
const { productSalesQuerySchema } = require('../../src/modules/report/validators/report.validator');

const id = () => new mongoose.Types.ObjectId();
const shop = id();
const otherShop = id();
const query = { month: '2026-12' };
let db;

beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  if (db) await db.stop();
});

async function order(shopId, orderedAt, fields = {}) {
  const _id = id();
  await Order.collection.insertOne({ _id, shopId, orderedAt: new Date(orderedAt), externalOrderId: String(_id), ...fields });
  return _id;
}

async function line(orderId, quantity, fields = {}) {
  const _id = id();
  await Item.collection.insertOne({ _id, orderId, quantity, externalItemId: String(_id), ...fields });
  return _id;
}

test('aggregates sold units by variant for the local month and authorized shops', async () => {
  const start = '2026-11-30T17:00:00Z';
  const first = await order(shop, start);
  const firstVendor = { id: String(id()), name: 'Vendor A' };
  const secondVendor = { id: String(id()), name: 'Vendor B' };
  const mapped = await line(first, 3, { variantRaw: { Size: 'XL' } });
  const imported = await line(first, 2, { variantRaw: 'Type: Tee, Choose Your Size: M, Color: Black' });
  await Projection.collection.insertOne({ orderId: first, items: [{ orderItemId: mapped,
    listingVariant: { productTypeGroup: { name: 'Tee' } },
    fulfillmentPlan: { vendor: firstVendor, vendorCostCenter: { standardSize: 'M', standardColor: 'Black' } },
  }, { orderItemId: imported, fulfillmentPlan: { vendorProduct: { vendor: secondVendor } } }] });
  await line(first, 23, { quantityOverride: 23, marketplaceQuantity: 2 });
  await line(first, 92, { quantityOverride: 92, marketplaceQuantity: null });
  const legacy = await line(first, 90, { quantityOverride: 90 });
  await mongoose.connection.collection('ordertimelines').insertOne({ orderItemId: legacy,
    eventType: 'ORDER_ITEM_QUANTITY_UPDATED', metadata: { previousQuantity: 1 }, createdAt: new Date(start) });
  await line(first, 99, { status: 'CANCELLED' });
  await line(first, 99, { replacementOfOrderItemId: mapped });
  await line(await order(shop, '2026-12-31T16:59:59.999Z'), 1);
  await line(await order(shop, '2026-12-31T17:00:00Z'), 99);
  await line(await order(shop, start, { status: 'CANCELLED' }), 99);
  await line(await order(shop, start, { status: 'REFUNDED' }), 99);
  await line(await order(otherShop, start), 10);
  const access = { scopes: [{ scopeType: 'shop', scopeId: String(shop), permissions: ['REPORTS:READ'] }] };
  expect(await service.getProductSales(query, access)).toEqual([
    { type: 'Tee', size: 'M', color: 'Black', units: 5, unknownQuantityLines: 0 },
    { type: null, size: null, color: null, units: 4, unknownQuantityLines: 1 },
  ]);
  const breakdown = await service.getProductSales({ ...query, includeVendorBreakdown: true }, access);
  expect(breakdown[0]).toMatchObject({
    type: 'Tee', size: 'M', color: 'Black', units: 5,
    vendorBreakdown: expect.arrayContaining([
      { vendorId: firstVendor.id, vendorName: firstVendor.name, units: 3, unknownQuantityLines: 0 },
      { vendorId: secondVendor.id, vendorName: secondVendor.name, units: 2, unknownQuantityLines: 0 },
    ]),
  });
  expect(breakdown[1].vendorBreakdown).toEqual([
    { vendorId: null, vendorName: null, units: 4, unknownQuantityLines: 1 },
  ]);
  expect((await service.getProductSales(query, { permissions: ['REPORTS:READ'] })).reduce((n, row) => n + row.units, 0)).toBe(19);
  expect(await service.getProductSales(query, {})).toEqual([]);
  expect(productSalesQuerySchema.validate({ month: '2026-13' }).error).toBeDefined();
});

test('uses Pacific month boundaries across the end of daylight saving', async () => {
  const pacificShop = id();
  await line(await order(pacificShop, '2026-11-01T06:59:59.999Z'), 20);
  await line(await order(pacificShop, '2026-11-01T07:00:00.000Z'), 2);
  await line(await order(pacificShop, '2026-12-01T07:59:59.999Z'), 3);
  await line(await order(pacificShop, '2026-12-01T08:00:00.000Z'), 30);
  const access = { scopes: [{ scopeType: 'shop', scopeId: String(pacificShop), permissions: ['REPORTS:READ'] }] };

  const rows = await service.getProductSales({ month: '2026-11', timeZone: 'America/Los_Angeles' }, access);

  expect(rows).toEqual([{ type: null, size: null, color: null, units: 5, unknownQuantityLines: 0 }]);

  const dateFrom = '2026-11-01T07:00:00.000Z';
  const dateTo = '2026-11-02T07:59:59.999Z';
  const range = productSalesQuerySchema.validate({ dateFrom, dateTo });
  expect(range.error).toBeUndefined();
  expect(await service.getProductSales(range.value, access)).toEqual([
    { type: null, size: null, color: null, units: 2, unknownQuantityLines: 0 },
  ]);
  expect(productSalesQuerySchema.validate({ dateFrom }).error).toBeDefined();
  expect(productSalesQuerySchema.validate({ dateFrom: dateTo, dateTo: dateFrom }).error).toBeDefined();
});
