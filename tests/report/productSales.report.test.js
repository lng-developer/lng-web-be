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
  const mapped = await line(first, 3, { variantRaw: { Size: 'XL' } });
  await Projection.collection.insertOne({ orderId: first, items: [{ orderItemId: mapped,
    listingVariant: { productTypeGroup: { name: 'Tee' } },
    fulfillmentPlan: { vendorCostCenter: { standardSize: 'M', standardColor: 'Black' } },
  }] });
  await line(first, 2, { variantRaw: 'Type: Tee, Choose Your Size: M, Color: Black' });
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
  expect((await service.getProductSales(query, { permissions: ['REPORTS:READ'] })).reduce((n, row) => n + row.units, 0)).toBe(19);
  expect(await service.getProductSales(query, {})).toEqual([]);
  expect(productSalesQuerySchema.validate({ month: '2026-13' }).error).toBeDefined();
});
