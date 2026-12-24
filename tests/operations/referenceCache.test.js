jest.mock('../../src/config/redis', () => ({ getRedisClient: jest.fn() }));
jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../src/modules/auth/public', () => ({ canAccessScope: () => false }));
jest.mock('../../src/modules/shop/public', () => ({ listActiveShopOptions: jest.fn() }));
jest.mock('../../src/modules/order/public', () => ({}));
jest.mock('../../src/modules/mapping/public', () => ({}));
jest.mock('../../src/modules/media/public', () => ({}));

const config = require('../../src/config');
const { getRedisClient } = require('../../src/config/redis');
config.redis.enabled = true;
const tracking = require('../../src/modules/shipment/services/trackingSyncConfig.service');
const schedules = require('../../src/modules/shipment/repositories/trackingSyncConfig.repository');
const vendor = require('../../src/modules/vendor/services/vendor.service');
const vendors = require('../../src/modules/vendor/repositories/vendor.repository');
const shop = require('../../src/modules/shop/public');
const catalog = require('../../src/modules/catalog/services/catalog.service');
const groups = require('../../src/modules/catalog/repositories/productTypeGroup.repository');
const templates = require('../../src/modules/catalog/repositories/internalTemplate.repository');
const listings = require('../../src/modules/catalog/repositories/listing.repository');
const variants = require('../../src/modules/catalog/repositories/listingVariant.repository');

const id = '660000000000000000000401';
const shopId = '660000000000000000000402';
const store = new Map();
const ttl = new Set();

beforeEach(() => {
  store.clear();
  ttl.clear();
  getRedisClient.mockReturnValue({
    status: 'ready',
    mget: async (...keys) => keys.map(key => store.get(key)),
    set: async (key, value, ex, seconds, nx) => {
      store.set(key, value);
      if (!nx) ttl.add(seconds);
      return 'OK';
    },
    del: async key => store.delete(key),
  });
});
afterEach(() => jest.restoreAllMocks());

test('tracking settings survive run updates, while monitoring stays live and a pause invalidates immediately', async () => {
  const active = { enabled: true, intervalMinutes: 15, batchSize: 25 };
  const read = jest.spyOn(schedules, 'get').mockResolvedValue({ ...active, lastRunSummary: { queued: 1 } });
  jest.spyOn(schedules, 'upsert').mockImplementation(async patch => ({ ...active, ...patch }));
  const settings = () => tracking.get({ scheduleOnly: true });
  expect(await settings()).toEqual(active);
  await tracking.recordRun({ queued: 8 });
  expect(await settings()).toEqual(active);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue({ ...active, lastRunSummary: { queued: 8 } });
  expect((await tracking.getWithMonitoring()).lastRunSummary.queued).toBe(8);
  expect([...store.values()].join()).not.toContain('lastRun');
  await tracking.update({ ...active, enabled: false });
  read.mockResolvedValue({ ...active, enabled: false });
  expect((await settings()).enabled).toBe(false);
  expect([...ttl]).toEqual([60]);
});

test('vendor edits invalidate lists and lookups, while arbitrary metadata and dispatch reads bypass cache', async () => {
  const row = { _id: id, code: 'POD', name: 'First', status: 'ACTIVE', metadata: { token: 'private' } };
  const list = jest.spyOn(vendors, 'list').mockResolvedValue({ items: [row], total: 1, page: 1, limit: 20 });
  const search = jest.spyOn(vendors, 'listActive').mockResolvedValue([row]);
  const find = jest.spyOn(vendors, 'findById').mockResolvedValue(row);
  jest.spyOn(vendors, 'update').mockResolvedValue(row);
  for (let i = 0; i < 2; i++) {
    await vendor.listVendors();
    await vendor.searchActiveVendors();
    await vendor.getVendor(id);
    await vendor.getVendorById(id);
  }
  expect(list).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(1);
  expect(find).toHaveBeenCalledTimes(4);
  expect([...store.values()].join()).not.toContain('private');
  await vendor.updateVendor(id, { name: 'Second' });
  await vendor.listVendors();
  await vendor.searchActiveVendors();
  expect(list).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledTimes(2);
  expect([...ttl]).toEqual([300]);
});

test('catalog options share only global DTOs and refresh after a product change', async () => {
  const read = jest.spyOn(groups, 'listActiveForOptions').mockResolvedValue([{ _id: id, name: 'Mug' }]);
  jest.spyOn(templates, 'listActiveForOptions').mockResolvedValue([]);
  jest.spyOn(groups, 'update').mockResolvedValue({ _id: id, name: 'New mug' });
  shop.listActiveShopOptions.mockResolvedValueOnce([{ _id: shopId, name: 'Private shop' }]).mockResolvedValue([]);
  const first = await catalog.getListingOptions({ permissions: ['CATALOG:READ'] });
  const second = await catalog.getListingOptions({ scopes: [] });
  expect(first.shops).toHaveLength(1);
  expect(second.shops).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
  expect([...store.values()].join()).not.toContain('Private shop');
  await catalog.updateProductTypeGroup(id, { name: 'New mug' });
  await catalog.getListingOptions();
  expect(read).toHaveBeenCalledTimes(2);
  expect([...ttl]).toEqual([600]);
});

test('cached variants still check access and follow PSD fallback, template and variant changes', async () => {
  const auth = { permissions: ['CATALOG:WRITE'] };
  const row = { _id: id, listingId: id, productTypeGroupId: id, status: 'ACTIVE' };
  const listing = { _id: id, shopId };
  jest.spyOn(listings, 'findById').mockResolvedValue(listing);
  const read = jest.spyOn(variants, 'listByListing').mockResolvedValue([row]);
  jest.spyOn(templates, 'findById').mockResolvedValue({ _id: id });
  jest.spyOn(templates, 'update').mockResolvedValue({ _id: id });
  jest.spyOn(groups, 'findById').mockResolvedValue({ status: 'ACTIVE' });
  jest.spyOn(variants, 'findById').mockResolvedValue(row);
  jest.spyOn(variants, 'update').mockResolvedValue(row);
  const list = () => catalog.listListingVariants(id, auth);
  await list();
  await list();
  await expect(catalog.listListingVariants(id, {})).rejects.toMatchObject({ code: 'AUTHORIZATION_ERROR' });
  expect(read).toHaveBeenCalledTimes(1);
  listing.defaultPsdTemplateAssetId = shopId;
  expect((await list())[0].psdReadiness.effectivePsdAssetId).toBe(shopId);
  await catalog.updateInternalTemplate(id, { name: 'Updated' });
  await list();
  await catalog.updateListingVariant(id, id, { status: 'INACTIVE' }, auth);
  await list();
  expect(read).toHaveBeenCalledTimes(4);
});
