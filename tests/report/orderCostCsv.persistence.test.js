const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const service = require('../../src/modules/report/services/report.service');

jest.setTimeout(120000);
let db;
beforeAll(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri('order_cost_export_test'));
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

async function exportLines(query, auth) {
  let text = '';
  for await (const chunk of await service.exportOrderCostCsv(query, auth)) text += chunk;
  expect(text.startsWith('\uFEFF')).toBe(true);
  return text.slice(1).trimEnd().split('\r\n');
}

test('exports all filtered orders across batches with shop scope, local dates and spreadsheet-safe cells', async () => {
  const oid = () => new mongoose.Types.ObjectId();
  const shopId = oid();
  const auth = { scopes: [{ scopeType: 'shop', scopeId: String(shopId), permissions: ['REPORTS:READ'] }] };
  const query = { salesChannelCode: 'AMAZON', currency: 'USD', timeZone: 'Asia/Ho_Chi_Minh', dateBasis: 'ORDERED_AT' };
  const collection = name => mongoose.connection.db.collection(name);
  const snapshots = Array.from({ length: 254 }, (_, i) => ({
    orderId: oid(), orderItemId: oid(), orderedAt: new Date('2026-01-31T22:30:00Z'),
    shopId: i === 252 ? oid() : shopId, salesChannelCode: i === 253 ? 'ETSY' : 'AMAZON', marketplaceCode: 'US',
    currency: 'USD', calculationVersion: 2, customerPaidAmount: 1200, recognizedNetRevenueAmount: 1200,
    effectiveFulfillmentCostAmount: i === 251 ? null : 1125, actualVendorTotalAmount: i === 251 ? null : 1125,
    feeAmount: 200, profitBeforeAdsAmount: i === 251 ? null : -125,
  }));
  await collection('financesnapshots').insertMany(snapshots);
  await collection('orderitems').insertMany(snapshots.map(({ orderId, orderItemId, shopId: shop }, i) => ({
    _id: orderItemId, orderId, shopId: shop, externalOrderId: 'ORD-' + i, sku: '=SUM(12)', title: 'Áo, "A"', quantity: 1,
  })));
  await collection('shops').insertOne({ _id: shopId, name: 'Saigon' });
  const [header, ...lines] = await exportLines({ ...query, page: 2, limit: 1 }, auth);
  expect(header).toContain('Effective cost');
  expect(lines).toHaveLength(252);
  expect(lines.join('\n')).not.toMatch(/ORD-25[23]/);
  expect(lines[0]).toContain('2026-02-01 05:30');
  expect(lines[0]).toContain('Saigon');
  expect(lines[0]).toContain("'=SUM(12)");
  expect(lines[0]).toContain('Áo, ""A""');
  expect(lines[0]).toContain('11.25');
  expect(lines[0]).toContain(',-1.25,');
  const missing = await exportLines({ ...query, costCoverage: 'MISSING' }, auth);
  expect(missing).toHaveLength(2);
  expect(missing[1]).toContain('ORD-251');
  expect(missing[1]).not.toContain('11.25');
  expect(await exportLines(query, { permissions: [] })).toEqual([header]);
});
