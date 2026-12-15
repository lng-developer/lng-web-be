jest.mock('../../../../src/modules/order/public', () => ({
  findItemById: jest.fn(),
  transitionItemStatus: jest.fn(),
  updateItemExternalItemId: jest.fn(),
  updateItemAsin: jest.fn(),
  updateItemListingId: jest.fn(),
  syncOrderWorkbenchListingImage: jest.fn(),
}));

jest.mock('../../../../src/modules/catalog/public', () => ({
  findOrCreateDraftListingForOrderItem: jest.fn(),
  resolveListingDisplayImage: jest.requireActual('../../../../src/modules/catalog/services/listingImage.service').resolveListingDisplayImage,
}));

jest.mock('../../../../src/modules/integration/listingImageSync/public', () => ({
  enqueueSoldListingImage: jest.fn().mockResolvedValue(null),
}));

jest.mock('../../../../src/modules/customization/public', () => ({
  getByOrderItem: jest.fn(),
  parseForOrderItem: jest.fn(),
  downloadAssetsForOrderItem: jest.fn(),
  inspectDownloadedZipForOrderItem: jest.fn(),
  extractZipImagesForOrderItem: jest.fn(),
  markNeedsReview: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository', () => ({
  updatePostImportResult: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository', () => ({
  create: jest.fn(),
}));

jest.mock('../../../../src/modules/integration/externalOrderImport/services/postImportMappingQueue.service', () => ({
  enqueuePostImportMappingJob: jest.fn(),
}));

const orderPublic = require('../../../../src/modules/order/public');
const catalogPublic = require('../../../../src/modules/catalog/public');
const customizationPublic = require('../../../../src/modules/customization/public');
const listingImageSync = require('../../../../src/modules/integration/listingImageSync/public');
const issueRepository = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportIssue.repository');
const postImportMappingQueue = require('../../../../src/modules/integration/externalOrderImport/services/postImportMappingQueue.service');
const { processCustomizationAssets } = require('../../../../src/modules/integration/externalOrderImport/services/customizationAssetProcessor.service');

describe('customizationAssetProcessor.service', () => {
  const payload = {
    importJobId: 'job-1',
    rawRecordId: 'raw-1',
    rawRecordIds: ['raw-1'],
    orderId: 'order-1',
    orderItemId: 'item-1',
    externalOrderId: '113-1',
    externalItemId: 'ITEM-1',
    source: 'EXTERNAL_ORDER_IMPORT',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    customizationPublic.getByOrderItem.mockResolvedValue({ status: 'PENDING' });
    customizationPublic.parseForOrderItem.mockResolvedValue({ status: 'PARSED' });
    customizationPublic.downloadAssetsForOrderItem.mockResolvedValue({ downloadedCount: 1 });
    customizationPublic.inspectDownloadedZipForOrderItem.mockResolvedValue({ zipInspectionStatus: 'INSPECTED' });
    customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({
      payloadId: 'payload-1',
      payload: { parsedData: { amazonCustomization: { customerInputs: {} } } },
    });
    orderPublic.findItemById.mockResolvedValue({
      status: 'CUSTOMIZATION_PENDING',
      id: 'item-1',
      shopId: 'shop-1',
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'US',
      asin: 'B0TESTASIN',
      quantity: 1,
      sku: 'SKU-1',
      title: 'Test listing',
      price: { currency: 'USD' },
      listingId: 'listing-1',
    });
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({
      id: 'listing-1',
      productImageUrl: 'https://m.media-amazon.com/images/I/preview.png',
    });
    orderPublic.syncOrderWorkbenchListingImage.mockResolvedValue({ modifiedCount: 1 });
    postImportMappingQueue.enqueuePostImportMappingJob.mockResolvedValue({ queued: true });
  });

  test.each(['NEED_PRODUCTION', 'TRACKING_PENDING', 'SHIPPED', 'CANCELLED', 'CUSTOMIZATION_PARSED'])('does not rewind %s during asset retries', async (status) => {
    orderPublic.findItemById.mockResolvedValue({ id: 'item-1', status });
    await processCustomizationAssets(payload);
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(customizationPublic.downloadAssetsForOrderItem).toHaveBeenCalled();
    expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalled();
  });

  test('inline image failures do not block mapping after the listing is linked', async () => {
    listingImageSync.enqueueSoldListingImage.mockRejectedValueOnce(new Error('queue unavailable'));
    orderPublic.syncOrderWorkbenchListingImage.mockRejectedValueOnce(new Error('projection unavailable'));
    await processCustomizationAssets({ ...payload }, { inline: true });
    expect(listingImageSync.enqueueSoldListingImage).toHaveBeenCalled();
    expect(orderPublic.syncOrderWorkbenchListingImage).toHaveBeenCalledWith('listing-1', 'https://m.media-amazon.com/images/I/preview.png');
  });

  test('projects a manual preview even without a customization image', async () => {
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({ id: 'listing-1', previewImageUrl: 'https://example.com/manual.jpg' });
    await processCustomizationAssets({ ...payload }, { inline: true });
    expect(listingImageSync.enqueueSoldListingImage).not.toHaveBeenCalled();
    expect(orderPublic.syncOrderWorkbenchListingImage).toHaveBeenCalledWith('listing-1', 'https://example.com/manual.jpg');
  });

  test('processes assets before enqueueing post-import mapping', async () => {
    await processCustomizationAssets(payload);

    expect(customizationPublic.parseForOrderItem).toHaveBeenCalledWith('item-1');
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith('item-1', 'CUSTOMIZATION_PARSED', expect.any(Object));
    expect(customizationPublic.downloadAssetsForOrderItem).toHaveBeenCalledWith('item-1', expect.any(Object));
    expect(customizationPublic.inspectDownloadedZipForOrderItem).toHaveBeenCalledWith('item-1', expect.any(Object));
    expect(customizationPublic.extractZipImagesForOrderItem).toHaveBeenCalledWith('item-1', expect.any(Object));
    expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledWith(expect.objectContaining({
      orderItemId: 'item-1',
    }));
  });

  test.each(['image queue', 'Workbench projection'])(
    'retries Listing image sync from the persisted extraction after a temporary %s error',
    async (failure) => {
      const previewUrl = 'https://m.media-amazon.com/images/I/preview.png';
      const downloadedZip = {
        type: 'CUSTOMIZED_URL', status: 'DOWNLOADED', sourceUrl: 'https://example.com/customization.zip',
        metadata: { zipImageExtractionStatus: 'EXTRACTED' },
      };
      const extracted = {
        _id: 'payload-1', status: 'PARSED', assets: [downloadedZip],
        parsedData: { amazonCustomization: { customerInputs: {
          orderId: payload.externalOrderId, orderItemId: payload.externalItemId, listingPreviewImageUrl: previewUrl,
        } } },
      };
      customizationPublic.getByOrderItem.mockResolvedValueOnce({ status: 'PENDING' }).mockResolvedValueOnce(extracted);
      customizationPublic.downloadAssetsForOrderItem.mockResolvedValueOnce({ downloadedCount: 1 })
        .mockResolvedValueOnce({ downloadedCount: 0, assets: [downloadedZip], payload: extracted });
      customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({ payloadId: extracted._id, payload: extracted });
      orderPublic.findItemById.mockResolvedValue({
        status: 'CUSTOMIZATION_PARSED', shopId: 'shop-1', salesChannelCode: 'AMAZON', marketplaceCode: 'US',
        asin: 'B0TESTASIN', sku: 'SKU-1', title: 'Test listing', quantity: 1, listingId: 'old-listing',
      });
      orderPublic.updateItemListingId.mockReset().mockResolvedValue({ id: 'item-1' });
      listingImageSync.enqueueSoldListingImage.mockReset().mockResolvedValue(null);
      if (failure === 'image queue') listingImageSync.enqueueSoldListingImage.mockRejectedValueOnce(new Error(failure));
      else orderPublic.updateItemListingId.mockRejectedValueOnce(new Error(failure));

      await expect(processCustomizationAssets({ ...payload })).rejects.toThrow(failure);
      expect(postImportMappingQueue.enqueuePostImportMappingJob).not.toHaveBeenCalled();
      orderPublic.findItemById.mockResolvedValue({
        status: 'CUSTOMIZATION_PARSED', shopId: 'shop-1', salesChannelCode: 'AMAZON', marketplaceCode: 'US',
        asin: 'B0TESTASIN', sku: 'SKU-1', title: 'Test listing', quantity: 1, listingId: 'listing-1',
      });
      await expect(processCustomizationAssets({ ...payload })).resolves.toMatchObject({ downloadedCount: 0 });

      expect(listingImageSync.enqueueSoldListingImage).toHaveBeenCalledTimes(failure === 'image queue' ? 2 : 1);
      expect(listingImageSync.enqueueSoldListingImage).toHaveBeenLastCalledWith({
        shopId: 'shop-1', listingId: 'listing-1', asin: 'B0TESTASIN',
      });
      expect(orderPublic.updateItemListingId).toHaveBeenCalledTimes(2);
      expect(orderPublic.updateItemListingId).toHaveBeenLastCalledWith('item-1', 'listing-1');
      expect(customizationPublic.parseForOrderItem).toHaveBeenCalledTimes(1);
      expect(customizationPublic.inspectDownloadedZipForOrderItem).toHaveBeenCalledTimes(1);
      expect(customizationPublic.extractZipImagesForOrderItem).toHaveBeenCalledTimes(1);
      expect(orderPublic.syncOrderWorkbenchListingImage).toHaveBeenCalledWith('listing-1', previewUrl);
      expect(postImportMappingQueue.enqueuePostImportMappingJob).toHaveBeenCalledTimes(1);
    },
  );

  test('marks customization mismatch for review', async () => {
    customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({
      payloadId: 'payload-1',
      payload: {
        parsedData: {
          amazonCustomization: {
            customerInputs: {
              orderId: 'DIFFERENT', orderItemId: 'OTHER', asin: 'B0TESTASIN',
              listingPreviewImageUrl: 'https://m.media-amazon.com/images/I/preview.png',
            },
          },
        },
      },
    });

    await processCustomizationAssets(payload);

    expect(customizationPublic.markNeedsReview).toHaveBeenCalledWith('payload-1', expect.stringContaining('Customization JSON mismatch'));
    expect(orderPublic.updateItemAsin).not.toHaveBeenCalled();
    expect(catalogPublic.findOrCreateDraftListingForOrderItem).not.toHaveBeenCalled();
    expect(issueRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      issueType: 'CUSTOMIZATION_MISMATCH',
      externalOrderId: '113-1',
      externalItemId: 'ITEM-1',
    }));
  });

  test('backfills asin and canonical scientific item id', async () => {
    customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({
      payloadId: 'payload-1',
      payload: {
        parsedData: {
          amazonCustomization: {
            customerInputs: {
              orderId: '114-5128345-1267462',
              orderItemId: '163104263403801',
              asin: 'B0TESTASIN',
            },
          },
        },
      },
    });

    await processCustomizationAssets({
      ...payload,
      externalOrderId: '114-5128345-1267462',
      externalItemId: '1.63104E+14',
      asin: null,
    });

    expect(orderPublic.updateItemAsin).toHaveBeenCalledWith('item-1', 'B0TESTASIN');
    expect(orderPublic.updateItemExternalItemId).toHaveBeenCalledWith('item-1', '163104263403801');
    expect(issueRepository.create).not.toHaveBeenCalledWith(expect.objectContaining({
      issueType: 'CUSTOMIZATION_MISMATCH',
    }));
  });

  test('uses parsed listing preview as the fallback Listing image', async () => {
    customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({
      payload: {
        parsedData: {
          amazonCustomization: {
            customerInputs: { listingPreviewImageUrl: 'https://m.media-amazon.com/images/I/preview.png' },
          },
        },
      },
    });

    await processCustomizationAssets(payload);

    expect(catalogPublic.findOrCreateDraftListingForOrderItem).toHaveBeenCalledWith(expect.objectContaining({
      asin: 'B0TESTASIN',
      productImageUrl: 'https://m.media-amazon.com/images/I/preview.png',
    }), expect.objectContaining({ system: true }));
    expect(orderPublic.syncOrderWorkbenchListingImage).toHaveBeenCalledWith(
      'listing-1',
      'https://m.media-amazon.com/images/I/preview.png',
    );
  });

  test('keeps the configured main listing image when a new customization preview arrives', async () => {
    const previewImageUrl = 'https://m.media-amazon.com/images/I/manual-main.png';
    catalogPublic.findOrCreateDraftListingForOrderItem.mockResolvedValue({
      id: 'listing-1',
      previewImageUrl,
      productImageUrl: 'https://example.com/amazon-sync.png',
    });
    customizationPublic.extractZipImagesForOrderItem.mockResolvedValue({
      payload: { parsedData: { amazonCustomization: {
        customerInputs: { listingPreviewImageUrl: 'https://m.media-amazon.com/images/I/new-order.png' },
      } } },
    });

    await processCustomizationAssets(payload);

    expect(orderPublic.syncOrderWorkbenchListingImage).toHaveBeenCalledWith('listing-1', previewImageUrl);
  });
});
