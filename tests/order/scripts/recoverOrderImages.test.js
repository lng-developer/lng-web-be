const { recoverItems } = require('../../../src/modules/order/scripts/recoverOrderImages');

test('archives the ZIP, counts only restored old images, without replacing unrelated images', async () => {
  const oldImage = { normalizedPath: 'front.png', assetId: 'old', provider: 'cloudinary', secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/front.png' };
  const ports = {
    customization: {
      getByOrderItem: jest.fn().mockResolvedValue({ assets: [{ type: 'CUSTOMIZED_URL', sourceUrl: 'https://example.test/source', metadata: { extractedImages: [oldImage] } }] }),
      downloadAssetsForOrderItem: jest.fn().mockResolvedValue({ downloadedCount: 1, failedCount: 0, assets: [{ type: 'CUSTOMIZED_URL', assetId: 'zip' }] }),
      extractZipImagesForOrderItem: jest.fn().mockResolvedValue({ failedCount: 0, extractedImages: [{ normalizedPath: 'front.png', assetId: 'new', provider: 'wasabi' }] }),
    },
    media: { getAsset: jest.fn().mockResolvedValue({ provider: 'wasabi' }) },
    catalog: {},
  };
  const result = await recoverItems([{ _id: 'item', shopId: 'shop', asin: 'B000000001' }], 'old-cloud', ports);
  expect(result).toMatchObject({ originalsSaved: 1, imagesRecovered: 1, imageFailures: 0, listingsRecovered: 0, failures: [] });
  expect(ports.customization.extractZipImagesForOrderItem).toHaveBeenCalledWith('item', { recoverCloudName: 'old-cloud' });
});

test('does not replace images when ZIP recovery fails', async () => {
  const ports = {
    customization: {
      getByOrderItem: jest.fn().mockResolvedValue({ assets: [{ type: 'CUSTOMIZED_URL', sourceUrl: 'https://example.test/source' }] }),
      downloadAssetsForOrderItem: jest.fn().mockResolvedValue({ failedCount: 1 }),
      extractZipImagesForOrderItem: jest.fn(),
    },
    media: { getAsset: jest.fn() },
    catalog: {},
  };
  const result = await recoverItems([{ _id: 'item', shopId: 'shop', asin: 'B000000001' }], 'old-cloud', ports);
  expect(result).toMatchObject({ originalsSaved: 0, imagesRecovered: 0, failures: [{ orderItemId: 'item', code: 'ORIGINAL_RECOVERY_FAILED' }] });
  expect(ports.customization.extractZipImagesForOrderItem).not.toHaveBeenCalled();
});


test('restores a listing only if source bytes match its previous hash', async () => {
  const { Readable } = require('stream');
  const listing = { _id: 'listing', productImageUrl: 'https://res.cloudinary.com/old-cloud/image/upload/a', imageSync: { sourceUrl: 'https://m.media-amazon.com/images/I/a', hash: 'hash' } };
  const ports = {
    customization: { getByOrderItem: jest.fn().mockRejectedValue({ code: 'RESOURCE_NOT_FOUND' }) },
    media: { validateListingImageBuffer: jest.fn().mockReturnValue({ hash: 'hash' }), storeListingImage: jest.fn().mockResolvedValue({ _id: 'asset', secureUrl: 'https://res.cloudinary.com/new/image/upload/a' }) },
    catalog: { getImageSyncListing: jest.fn().mockResolvedValue(listing), isAmazonImageUrl: jest.fn().mockReturnValue(true), applySyncedListingImage: jest.fn().mockResolvedValue(listing), syncListingDisplayImage: jest.fn().mockResolvedValue() },
    safeRemoteFetchStream: jest.fn().mockResolvedValue({ stream: Readable.from([Buffer.from('image')]) }),
  };
  const result = await recoverItems([{ _id: 'item', shopId: 'shop', listingId: 'listing', asin: 'B000000001' }], 'old-cloud', ports);
  expect(result).toMatchObject({ listingsRecovered: 1, listingFailures: 0 });
  expect(ports.catalog.applySyncedListingImage).toHaveBeenCalledWith(listing, expect.objectContaining({ productImageUrl: 'https://res.cloudinary.com/new/image/upload/a' }));
  expect(ports.catalog.syncListingDisplayImage).toHaveBeenCalled();
});

test('does not replace a listing whose source image has changed', async () => {
  const { Readable } = require('stream');
  const listing = { productImageUrl: 'https://res.cloudinary.com/old-cloud/image/upload/a', imageSync: { sourceUrl: 'https://m.media-amazon.com/images/I/a', hash: 'old' } };
  const ports = {
    customization: { getByOrderItem: jest.fn().mockRejectedValue({ code: 'RESOURCE_NOT_FOUND' }) },
    media: { validateListingImageBuffer: jest.fn().mockReturnValue({ hash: 'different' }), storeListingImage: jest.fn() },
    catalog: { getImageSyncListing: jest.fn().mockResolvedValue(listing), isAmazonImageUrl: jest.fn().mockReturnValue(true), applySyncedListingImage: jest.fn() },
    safeRemoteFetchStream: jest.fn().mockResolvedValue({ stream: Readable.from([Buffer.from('image')]) }),
  };
  const result = await recoverItems([{ _id: 'item', shopId: 'shop', listingId: 'listing', asin: 'B000000001' }], 'old-cloud', ports);
  expect(result).toMatchObject({ listingsRecovered: 0, listingFailures: 1, failures: [{ listingId: 'listing', code: 'LISTING_HASH_MISMATCH' }] });
  expect(ports.media.storeListingImage).not.toHaveBeenCalled();
  expect(ports.catalog.applySyncedListingImage).not.toHaveBeenCalled();
});
