const mongoose = require('mongoose');
const Order = require('../models/order.model');
const OrderItem = require('../models/orderItem.model');
const customization = require('../../customization/public');
const media = require('../../media/public');
const catalog = require('../../catalog/public');
const { safeRemoteFetchStream } = require('../../../shared/network/safeRemoteFetchStream');
const database = require('../../../config/database');

async function recoverItems(items, oldCloud, ports = { customization, media, catalog, safeRemoteFetchStream }) {
  const report = { items: items.length, originalsSaved: 0, imagesRecovered: 0, imageFailures: 0, noCustomization: 0, listingsRecovered: 0, listingFailures: 0, failures: [] };
  const listingItems = new Map();
  for (const item of items) {
    if (item.listingId && item.shopId && item.asin) listingItems.set(String(item.listingId), item);
    try {
      const payload = await ports.customization.getByOrderItem(item._id);
      const zip = (payload.assets || []).find((asset) => asset.type === 'CUSTOMIZED_URL' && asset.sourceUrl);
      if (!zip) { report.noCustomization += 1; continue; }
      const download = await ports.customization.downloadAssetsForOrderItem(item._id, { recoverMissingOriginal: true });
      if (download.failedCount) throw new Error('ORIGINAL_RECOVERY_FAILED');
      report.originalsSaved += download.downloadedCount;
      const savedZip = download.assets.find((asset) => asset.type === 'CUSTOMIZED_URL' && asset.assetId);
      if (!savedZip) throw new Error('ORIGINAL_NOT_STORED');
      const stored = await ports.media.getAsset(savedZip.assetId);
      if (stored.provider !== 'wasabi') throw new Error('ORIGINAL_NOT_IN_WASABI');
      const oldImages = (zip.metadata?.extractedImages || []).filter((image) => image.provider === 'cloudinary'
        && image.secureUrl?.startsWith(`https://res.cloudinary.com/${oldCloud}/`));
      if (!oldImages.length) continue;
      const result = await ports.customization.extractZipImagesForOrderItem(item._id, { recoverCloudName: oldCloud });
      const recoveredByPath = new Map((result.extractedImages || []).map((image) => [image.normalizedPath, image]));
      const restored = oldImages.filter((old) => {
        const recovered = recoveredByPath.get(old.normalizedPath);
        return recovered?.provider === 'wasabi' && String(recovered.assetId) !== String(old.assetId);
      }).length;
      report.imagesRecovered += restored;
      const failures = Math.max(result.failedCount || 0, oldImages.length - restored);
      report.imageFailures += failures;
      if (failures) report.failures.push({ orderItemId: String(item._id), code: 'IMAGE_RECOVERY_PARTIAL' });
    } catch (error) {
      if (error.code === 'RESOURCE_NOT_FOUND') report.noCustomization += 1;
      else report.failures.push({ orderItemId: String(item._id), code: error.code || (/^[A-Z_]+$/.test(error.message || '') ? error.message : 'RECOVERY_FAILED') });
    }
  }
  for (const item of listingItems.values()) {
    try {
      const params = { listingId: item.listingId, shopId: item.shopId, asin: item.asin };
      const listing = await ports.catalog.getImageSyncListing(params);
      if (!listing) continue;
      if (!listing.productImageUrl?.startsWith(`https://res.cloudinary.com/${oldCloud}/`)) {
        await ports.catalog.syncListingDisplayImage(listing);
        continue;
      }
      const sourceUrl = listing.imageSync?.sourceUrl;
      if (!listing.imageSync?.hash || !ports.catalog.isAmazonImageUrl(sourceUrl)) throw new Error('LISTING_SOURCE_MISSING');
      const validateUrl = (url) => { if (!ports.catalog.isAmazonImageUrl(url)) throw new Error('LISTING_SOURCE_UNTRUSTED'); };
      const { stream } = await ports.safeRemoteFetchStream(sourceUrl, { maxBytes: 10 * 1024 * 1024, validateUrl });
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      if (ports.media.validateListingImageBuffer(buffer).hash !== listing.imageSync.hash) throw new Error('LISTING_HASH_MISMATCH');
      const asset = await ports.media.storeListingImage({ buffer, shopId: item.shopId, listingId: item.listingId, sourceUrl });
      const updated = await ports.catalog.applySyncedListingImage(listing, { productImageUrl: asset.secureUrl, 'imageSync.mediaAssetId': asset._id, 'imageSync.lastCheckedAt': new Date() });
      if (!updated) throw new Error('LISTING_CHANGED');
      await ports.catalog.syncListingDisplayImage(updated);
      report.listingsRecovered += 1;
    } catch (error) {
      report.listingFailures += 1;
      report.failures.push({ listingId: String(item.listingId), code: error.code || (/^[A-Z_]+$/.test(error.message || '') ? error.message : 'LISTING_RECOVERY_FAILED') });
    }
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  const read = (flag) => { const index = args.indexOf(flag); return index < 0 ? null : args[index + 1]; };
  const since = new Date(read('--since') || '');
  const oldCloud = read('--old-cloud');
  const expectedDb = read('--database');
  const apply = args.includes('--apply');
  if (Number.isNaN(since.getTime()) || !oldCloud || !expectedDb) throw new Error('Provide --since ISO_DATE --old-cloud NAME --database NAME');
  await database.connectDatabase();
  try {
    const dbName = mongoose.connection.db.databaseName;
    if (dbName !== expectedDb) throw new Error('Database does not match --database');
    if (apply && (process.env.MEDIA_STORAGE_PROVIDER !== 'wasabi' || !process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME === oldCloud)) throw new Error('Storage configuration is not ready for recovery');
    const until = new Date();
    const orders = await Order.find({ orderedAt: { $gte: since, $lte: until } }).select('_id').lean();
    const items = await OrderItem.find({ orderId: { $in: orders.map((order) => order._id) } }).select('_id shopId asin listingId').lean();
    const report = { database: dbName, since: since.toISOString(), until: until.toISOString(), mode: apply ? 'apply' : 'dry-run', orders: orders.length, items: items.length };
    if (apply) report.recovery = await recoverItems(items, oldCloud);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally { await database.disconnectDatabase(); }
}

if (require.main === module) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
module.exports = { recoverItems };
