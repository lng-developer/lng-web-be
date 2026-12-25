const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Vendor = require('../../../src/modules/vendor/models/vendor.model');
const VendorProduct = require('../../../src/modules/vendor/models/vendorProduct.model');
const VendorCostCenter = require('../../../src/modules/vendor/models/vendorCostCenter.model');
const { exportVendorCatalog } = require('../../../src/modules/vendor/services/vendor.service');

let mongo;
let vendor;
const group = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('lng_web_be_test'));
  vendor = await Vendor.create({ code: 'ACME', name: 'West Coast', fulfillmentType: 'POD' });
  const other = await Vendor.create({ code: 'OTHER', name: 'West Coast', fulfillmentType: 'POD' });
  const common = { vendorId: vendor._id, productTypeGroupId: group, name: 'Tee', externalProductId: 'A.12' };
  const [tee, excluded] = await VendorProduct.insertMany([
    { ...common, code: 'TEE', name: '=1+1, "Áo"\nTee', baseCostAmount: 1201 },
    { ...common, code: 'OTHER', vendorId: other._id },
    { ...common, code: 'OLD', status: 'INACTIVE' },
    { ...common, code: 'UNASSIGNED', productTypeGroupId: null },
    { ...common, code: 'DIFFERENT', externalProductId: 'AB12' },
  ]);
  const variant = { vendorId: vendor._id, vendorProductId: tee._id, name: 'Small' };
  await VendorCostCenter.insertMany([
    { ...variant, code: 'BLACK', baseCostAmount: 0, domesticShipping: { economyAmount: 550 } },
    { ...variant, code: 'WHITE', status: 'INACTIVE', sku: "'@SKU" },
    { ...variant, code: 'EXCLUDED', vendorId: other._id, vendorProductId: excluded._id },
  ]);
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function exportRows(filters) {
  const chunks = [];
  for await (const chunk of exportVendorCatalog(filters)) chunks.push(chunk);
  return chunks;
}

test('combines vendor, group, status and literal multi-token search across vendor and product fields', async () => {
  const [header, ...rows] = await exportRows({
    vendorId: String(vendor._id), productTypeGroupId: String(group), status: 'ACTIVE', q: 'west a.12',
  });

  expect(header).toMatch(/^\uFEFF"vendorCode","productId"/);
  expect(rows).toHaveLength(2);
  expect(rows.join('')).toContain('"BLACK"');
  expect(rows.join('')).toContain('"WHITE"');
  expect(rows.join('')).toContain('"1201","USD"');
  expect(rows.join('')).toContain('"0","USD","550"');
});

test('escapes formulas, quotes and newlines without confusing a literal leading apostrophe', async () => {
  const [, ...rows] = await exportRows();
  expect(rows.join('')).toContain('"\'=1+1, ""Áo""\nTee"');
  expect(rows.join('')).toContain('"\'\'@SKU"');
});

test('exports products without a group or variants and only the header for no matches', async () => {
  const [header, ...rows] = await exportRows({ missingProductTypeGroup: true });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain('"","UNASSIGNED"');
  expect(rows[0].split(',')).toHaveLength(header.split(',').length);
  await expect(exportRows({ q: 'no-match' })).resolves.toEqual([header]);
});

test('exports every match across batches, including variants after the first hundred products', async () => {
  const products = await VendorProduct.insertMany(Array.from({ length: 101 }, (_, i) => ({
    vendorId: vendor._id, productTypeGroupId: group, code: `BULK-${i}`, name: 'Bulk',
  })));
  await VendorCostCenter.create({
    vendorId: vendor._id, vendorProductId: products[100]._id, code: 'LAST', name: 'Last variant',
  });

  const [, ...rows] = await exportRows({ q: 'bulk', page: 2, limit: 20 });
  expect(rows).toHaveLength(101);
  expect(new Set(rows.map((row) => row.split(',')[1])).size).toBe(101);
  expect(rows.find((row) => row.includes('"BULK-100"'))).toContain('"LAST"');
});
