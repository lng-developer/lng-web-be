jest.mock('../../../src/modules/customization/repositories/customizationPayload.repository', () => ({
  findById: jest.fn(),
  findByOrderItem: jest.fn(),
  updateAssets: jest.fn(),
  updateParsedData: jest.fn(),
  updateParsedDataIfUnchanged: jest.fn(),
}));

jest.mock('../../../src/modules/media/public', () => ({
  withAssetLocalReadFile: jest.fn(),
  storeAsset: jest.fn(),
  discardUnattachedAsset: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  updateOrderWorkbenchItem: jest.fn(),
  findItemById: jest.fn(),
  updateItemAsin: jest.fn(),
}));

jest.mock('../../../src/modules/production/public', () => ({
  syncCustomizationSnapshot: jest.fn(),
}));

jest.mock('../../../src/shared/network/safeRemoteFetchStream', () => ({
  safeRemoteFetchStream: jest.fn(),
  redactUrl: jest.fn(() => 'https://example.test/[REDACTED_PATH]'),
}));

jest.mock('yauzl', () => ({
  open: jest.fn(),
}));

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const repository = require('../../../src/modules/customization/repositories/customizationPayload.repository');
const mediaPublic = require('../../../src/modules/media/public');
const orderPublic = require('../../../src/modules/order/public');
const { safeRemoteFetchStream } = require('../../../src/shared/network/safeRemoteFetchStream');
const yauzl = require('yauzl');
const service = require('../../../src/modules/customization/services/customizationZipInspect.service');
const { customizationStatuses } = require('../../../src/modules/customization/constants/customizationStatuses');
const { customizationAssetTypes } = require('../../../src/modules/customization/constants/customizationAssetTypes');
const { customizationZipInspectionStatuses } = require('../../../src/modules/customization/constants/customizationZipInspectionStatuses');

describe('customizationZipInspect.service', () => {
  const payloadId = '660000000000000000000601';
  const orderItemId = '660000000000000000000401';
  const shopId = '660000000000000000000201';
  const assetId = '660000000000000000000901';

  beforeEach(() => {
    jest.clearAllMocks();
    repository.updateAssets.mockImplementation(async (id, assets) => ({
      _id: id,
      orderItemId,
      shopId,
      status: customizationStatuses.PARSED,
      assets,
      parsedData: { amazonCustomization: { customizedUrl: 'https://example.test/file.zip' } },
    }));
    repository.updateParsedData.mockImplementation(async (id, parsedData, patch = {}) => ({
      _id: id,
      orderId: '660000000000000000000301',
      orderItemId,
      shopId,
      status: customizationStatuses.PARSED,
      parsedData,
      assets: patch.assets || [],
    }));
    repository.updateParsedDataIfUnchanged.mockImplementation(async (id, updatedAt, parsedData, patch = {}) => ({
      _id: id, orderItemId, shopId, parsedData, assets: patch.assets || [],
    }));
    mediaPublic.withAssetLocalReadFile.mockImplementation(async (id, callback) => callback({
      localPath: 'C:\\media\\file.zip',
      mediaAsset: {
        _id: assetId,
        mimeType: 'application/zip',
        size: 100,
        sha256: 'a'.repeat(64),
      },
    }));
    safeRemoteFetchStream.mockResolvedValue({
      stream: Readable.from([Buffer.from('zip-bytes')]),
      metadata: {
        contentType: 'application/zip',
        classification: 'zip',
      },
    });
    mediaPublic.storeAsset.mockResolvedValue({
      _id: '660000000000000000000902',
      provider: 'cloudinary',
      providerAssetId: 'lng-system/media/front',
      resourceType: 'image',
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/front.png',
      mimeType: 'image/png',
      size: 5,
      sha256: 'b'.repeat(64),
    });
    orderPublic.findItemById.mockResolvedValue({ _id: orderItemId, externalItemId: '163223994462241', asin: null });
  });

  function payload(assetPatch = {}) {
    return {
      _id: payloadId,
      orderItemId,
      shopId,
      status: customizationStatuses.PARSED,
      parsedData: { amazonCustomization: { customizedUrl: 'https://example.test/file.zip' } },
      assets: [
        {
          type: customizationAssetTypes.CUSTOMIZED_URL,
          status: customizationStatuses.DOWNLOADED,
          sourceUrl: 'https://example.test/file.zip',
          assetId,
          metadata: { classification: 'zip', old: 'kept', zipManifest: { entries: [{ old: true }] } },
          ...assetPatch,
        },
        {
          type: customizationAssetTypes.CUSTOMIZED_PAGE,
          status: customizationStatuses.PENDING,
          sourceUrl: 'https://a.co/page',
          metadata: {},
        },
      ],
    };
  }

  function mockZip(entries) {
    yauzl.open.mockImplementation((localPath, options, callback) => {
      const zipfile = new EventEmitter();
      let index = 0;
      zipfile.readEntry = jest.fn(() => {
        process.nextTick(() => {
          if (index >= entries.length) {
            zipfile.emit('end');
            return;
          }
          zipfile.emit('entry', entries[index]);
          index += 1;
        });
      });
      zipfile.openReadStream = jest.fn((entry, done) => {
        done(null, Readable.from([Buffer.from(entry.content || `image:${entry.fileName}`)]));
      });
      zipfile.close = jest.fn();
      callback(null, zipfile);
    });
  }

  test('inspectDownloadedZipForOrderItem stores manifest and preserves payload and asset statuses', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    mockZip([
      {
        fileName: 'design/front.png',
        compressedSize: 10,
        uncompressedSize: 20,
        generalPurposeBitFlag: 0,
        externalFileAttributes: 0,
      },
    ]);

    const result = await service.inspectDownloadedZipForOrderItem(orderItemId);

    expect(mediaPublic.withAssetLocalReadFile).toHaveBeenCalledWith(assetId, expect.any(Function));
    expect(yauzl.open).toHaveBeenCalledWith('C:\\media\\file.zip', {
      lazyEntries: true,
      validateEntrySizes: true,
    }, expect.any(Function));
    expect(mediaPublic.storeAsset).not.toHaveBeenCalled();
    expect(repository.updateAssets).toHaveBeenCalledWith(payloadId, [
      expect.objectContaining({
        status: customizationStatuses.DOWNLOADED,
        metadata: expect.objectContaining({
          old: 'kept',
          zipInspectionStatus: customizationZipInspectionStatuses.INSPECTED,
          zipManifest: expect.objectContaining({
            fileCount: 1,
            entries: [expect.objectContaining({
              normalizedPath: 'design/front.png',
              safe: true,
            })],
          }),
        }),
      }),
      expect.objectContaining({ type: customizationAssetTypes.CUSTOMIZED_PAGE }),
    ]);
    expect(result).toMatchObject({
      payloadId,
      inspectedAssetId: assetId,
      zipInspectionStatus: customizationZipInspectionStatuses.INSPECTED,
      fileCount: 1,
      errors: [],
    });
    expect(result).not.toHaveProperty('localPath');
    expect(result.payload.status).toBe(customizationStatuses.PARSED);
  });

  test('unsafe readable zip stores needs review manifest', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    mockZip([
      {
        fileName: '../evil.ps1',
        compressedSize: 10,
        uncompressedSize: 20,
        generalPurposeBitFlag: 1,
        externalFileAttributes: 0,
      },
    ]);

    const result = await service.inspectDownloadedZipForOrderItem(orderItemId);

    expect(result.zipInspectionStatus).toBe(customizationZipInspectionStatuses.NEEDS_REVIEW);
    expect(result.entries[0].safe).toBe(false);
    expect(repository.updateAssets.mock.calls[0][1][0].status).toBe(customizationStatuses.DOWNLOADED);
  });

  test('zip open failure marks asset inspection failed', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    yauzl.open.mockImplementation((localPath, options, callback) => {
      callback(new Error('not a zip'));
    });

    const result = await service.inspectDownloadedZipForOrderItem(orderItemId);

    expect(result.zipInspectionStatus).toBe(customizationZipInspectionStatuses.FAILED);
    expect(result.errors).toContain('ZIP_OPEN_FAILED');
    expect(repository.updateAssets.mock.calls[0][1][0]).toEqual(expect.objectContaining({
      status: customizationStatuses.DOWNLOADED,
      metadata: expect.objectContaining({
        zipInspectionStatus: customizationZipInspectionStatuses.FAILED,
        zipInspectionErrorCode: 'ZIP_OPEN_FAILED',
        zipInspectionErrorMessage: 'not a zip',
      }),
    }));
  });

  test('missing downloaded zip asset returns controlled error', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({ status: customizationStatuses.PENDING, assetId: null }));

    await expect(service.inspectDownloadedZipForOrderItem(orderItemId))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });

  test('extracts from the stored ZIP when its source URL is no longer available', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    mockZip([{ fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 }]);
    await service.extractZipImagesForOrderItem(orderItemId);
    expect(mediaPublic.withAssetLocalReadFile).toHaveBeenCalledWith(assetId, expect.any(Function));
    expect(safeRemoteFetchStream).not.toHaveBeenCalled();
  });

  test('extractZipImagesForOrderItem uploads only jpg and png entries through media public', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({
      status: customizationStatuses.FAILED,
      assetId: null,
      metadata: {
        zipManifest: {
          entries: [
            { normalizedPath: 'front.png' },
            { normalizedPath: 'skip.svg' },
            { normalizedPath: 'back.jpg' },
          ],
        },
      },
    }));
    mediaPublic.storeAsset
      .mockResolvedValueOnce({
        _id: '660000000000000000000902',
        provider: 'cloudinary',
        providerAssetId: 'front',
        resourceType: 'image',
        secureUrl: 'https://res.cloudinary.com/demo/image/upload/front.png',
        mimeType: 'image/png',
        size: 5,
        sha256: 'c'.repeat(64),
      })
      .mockResolvedValueOnce({
        _id: '660000000000000000000903',
        provider: 'cloudinary',
        providerAssetId: 'back',
        resourceType: 'image',
        secureUrl: 'https://res.cloudinary.com/demo/image/upload/back.jpg',
        mimeType: 'image/jpeg',
        size: 6,
        sha256: 'd'.repeat(64),
      });
    mockZip([
      { fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 },
      { fileName: 'skip.svg', compressedSize: 4, uncompressedSize: 4, generalPurposeBitFlag: 0, externalFileAttributes: 0 },
      { fileName: 'back.jpg', compressedSize: 6, uncompressedSize: 6, generalPurposeBitFlag: 0, externalFileAttributes: 0 },
    ]);

    const result = await service.extractZipImagesForOrderItem(orderItemId);

    expect(safeRemoteFetchStream).toHaveBeenCalledWith('https://example.test/file.zip', expect.objectContaining({
      maxBytes: 52428800,
    }));
    expect(mediaPublic.storeAsset).toHaveBeenCalledTimes(2);
    expect(mediaPublic.storeAsset).toHaveBeenNthCalledWith(1, expect.objectContaining({
      filename: 'front.png',
      mimeType: 'image/png',
      metadata: expect.objectContaining({
        zipEntryPath: 'front.png',
        sourceZipUrlRedacted: 'https://example.test/[REDACTED_PATH]',
      }),
    }));
    expect(mediaPublic.storeAsset).toHaveBeenNthCalledWith(2, expect.objectContaining({
      filename: 'back.jpg',
      mimeType: 'image/jpeg',
    }));
    expect(repository.updateParsedData).toHaveBeenCalledWith(
      payloadId,
      expect.objectContaining({
        amazonCustomization: expect.objectContaining({
          zipJsonFiles: [],
          zipJsonParseErrors: [],
        }),
      }),
      {
        assets: [
          expect.objectContaining({
            status: customizationStatuses.FAILED,
            metadata: expect.objectContaining({
              zipImageExtractionStatus: 'EXTRACTED',
              extractedImages: [
                expect.objectContaining({ normalizedPath: 'front.png', assetId: '660000000000000000000902' }),
                expect.objectContaining({ normalizedPath: 'back.jpg', assetId: '660000000000000000000903' }),
              ],
              zipManifest: expect.objectContaining({
                entries: [
                  expect.objectContaining({ normalizedPath: 'front.png', extractedAssetId: '660000000000000000000902' }),
                  expect.objectContaining({ normalizedPath: 'skip.svg' }),
                  expect.objectContaining({ normalizedPath: 'back.jpg', extractedAssetId: '660000000000000000000903' }),
                ],
              }),
            }),
          }),
          expect.objectContaining({ type: customizationAssetTypes.CUSTOMIZED_PAGE }),
        ],
      },
    );
    expect(result).toMatchObject({
      payloadId,
      extractedCount: 2,
      skippedCount: 1,
      failedCount: 0,
    });
    expect(result).not.toHaveProperty('localPath');
  });

  test('preserves all sixteen Amazon fields without repeating the three text inputs', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    const textFields = [
      ['Custom Nickname', 'Mama'], ['Custom EST Year', '2014'], ['Custom Kid\'s Names', 'Alex Sam'],
    ];
    const optionFields = [
      ['Select Product Type', 'Crewneck Sweatshirt'], ['Select Color', 'Navy'],
      ['Choose Pattern', 'P05'], ['Select Thread Color (JOB TITLE)', 'Tusk/Sand (1055)'],
      ['Choose Icon on Sleeve', 'Icon 5'], ['Select number of kid names on sleeve', '1-2 Kid\'s Names'],
      ['Select Size', 'M'],
    ];
    const document = {
      orderItemId: '163223994462241',
      // The legacy structure can appear first in JSON; it must not duplicate modern text.
      'version3.0': { customizationInfo: { surfaces: [{ areas: textFields.map(([label, text]) => ({
        customizationType: 'TextPrinting', name: 'Text Input 1', label, text,
      })) }] } },
      customizationData: { children: [
        ...optionFields.map(([label, displayValue]) => ({ type: 'OptionCustomization', label, displayValue })),
        ...textFields.flatMap(([label, inputValue]) => [
          { type: 'FontCustomization', label, fontSelection: { family: 'Lato' } },
          { type: 'ColorCustomization', label, colorSelection: { name: 'Black', value: '#000000' } },
          { type: 'TextCustomization', label, inputValue },
        ]),
      ] },
    };
    mockZip([{ fileName: '163223994462241.json', compressedSize: 100, uncompressedSize: 5000,
      generalPurposeBitFlag: 0, externalFileAttributes: 0, content: JSON.stringify(document) }]);
    const result = await service.extractZipImagesForOrderItem(orderItemId);
    const inputs = result.payload.parsedData.amazonCustomization.customerInputs;
    expect(inputs.texts).toHaveLength(3);
    expect(inputs.options).toHaveLength(13);
    for (const [label, value] of textFields) {
      expect(inputs.texts).toContainEqual(expect.objectContaining({ label, value }));
      expect(inputs.options).toContainEqual(expect.objectContaining({ label, value: 'Lato' }));
      expect(inputs.options).toContainEqual(expect.objectContaining({ label, value: 'Black (#000000)' }));
    }
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      expect.anything(), orderItemId,
      { customization: expect.objectContaining({ customerInputs: expect.objectContaining({
        texts: expect.arrayContaining([expect.objectContaining({ value: 'Mama' })]),
        options: expect.arrayContaining([expect.objectContaining({ value: 'Lato' })]),
      }) }) }, { source: 'CUSTOMIZATION' },
    );
  });

  test('does not apply an ASIN from another order item before import identity validation', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    mockZip([{ fileName: 'another.json', compressedSize: 100, uncompressedSize: 500,
      generalPurposeBitFlag: 0, externalFileAttributes: 0,
      content: JSON.stringify({ orderItemId: '999999999999999', asin: 'B0TESTASIN' }) }]);
    const result = await service.extractZipImagesForOrderItem(orderItemId);
    expect(result.payload.parsedData.amazonCustomization.customerInputs.asin).toBe('B0TESTASIN');
    expect(orderPublic.updateItemAsin).not.toHaveBeenCalled();
  });

  test('extractZipImagesForOrderItem parses json customer inputs and links image uploads', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({
      metadata: {
        zipManifest: {
          entries: [
            { normalizedPath: '163223994462241.json' },
            { normalizedPath: 'accc2047.jpg' },
          ],
        },
      },
    }));
    mediaPublic.storeAsset.mockResolvedValueOnce({
      _id: '660000000000000000000902',
      provider: 'cloudinary',
      providerAssetId: 'image-asset',
      resourceType: 'image',
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/accc2047.jpg',
      mimeType: 'image/jpeg',
      size: 5,
      sha256: 'c'.repeat(64),
    });
    mockZip([
      {
        fileName: '163223994462241.json',
        compressedSize: 100,
        uncompressedSize: 500,
        generalPurposeBitFlag: 0,
        externalFileAttributes: 0,
        content: JSON.stringify({
          orderId: '111-9039002-8646662',
          orderItemId: '163223994462241',
          asin: 'B0TESTASIN',
          customizationData: {
            children: [
              {
                children: [
                  {
                    children: [
                      {
                        type: 'OptionCustomization',
                        label: 'Choose Size',
                        displayValue: '11.8 x 23.6 Inches',
                        baseImage: {
                          imageUrl: 'https://m.media-amazon.com/images/S/preview.png',
                        },
                      },
                      {
                        type: 'ColorCustomization',
                        label: 'Thread Color Tank Top',
                        colorSelection: {
                          name: 'Red',
                          value: '#ce1c2e',
                          colorModel: 'rgb',
                        },
                      },
                      {
                        type: 'MaterialCustomization',
                        label: 'Tank Top Material',
                        selection: {
                          label: 'Satin',
                        },
                      },
                      {
                        type: 'OptionCustomization',
                        label: 'Thread Style',
                        displayValue: '',
                        optionSelection: { label: 'Script' },
                      },
                      {
                        type: 'ImageCustomization',
                        label: 'Upload Photo',
                        position: 'Front',
                        image: {
                          imageName: 'accc2047.jpg',
                          buyerFilename: 'customer.jpeg',
                        },
                      },
                      {
                        type: 'TextCustomization',
                        label: 'Custom Text',
                        placement: { name: 'Front Text' },
                        inputValue: 'We love you!',
                      },
                      {
                        type: 'FontCustomization',
                        label: 'Custom Text',
                        fontSelection: { family: 'Lato', fontUrl: 'https://example.test/font.ttf' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          'version3.0': {
            customizationInfo: {
              surfaces: [
                {
                  name: 'Surface 1',
                  areas: [
                    {
                      customizationType: 'TextPrinting',
                      name: 'Text Input 1',
                      label: 'Custom Text',
                      placement: { name: 'Front Text' },
                      text: 'We love you!',
                    },
                    {
                      customizationType: 'Options',
                      label: 'Choose Color',
                      side: 'Back side',
                      optionValue: 'Ash Gray',
                    },
                  ],
                },
              ],
            },
          },
        }),
      },
      {
        fileName: 'accc2047.jpg',
        compressedSize: 5,
        uncompressedSize: 5,
        generalPurposeBitFlag: 0,
        externalFileAttributes: 0,
      },
    ]);

    const result = await service.extractZipImagesForOrderItem(orderItemId);

    expect(orderPublic.updateItemAsin).toHaveBeenCalledWith(orderItemId, 'B0TESTASIN');

    expect(result.extractedCount).toBe(1);
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      '660000000000000000000301', orderItemId,
      { customization: expect.objectContaining({ customerInputs: expect.objectContaining({ texts: expect.any(Array), options: expect.any(Array) }) }) },
      { source: 'CUSTOMIZATION' },
    );
    expect(repository.updateParsedData).toHaveBeenCalledWith(
      payloadId,
      expect.objectContaining({
        amazonCustomization: expect.objectContaining({
          customerInputs: expect.objectContaining({
            sourceJsonPath: '163223994462241.json',
            listingPreviewImageUrl: 'https://m.media-amazon.com/images/S/preview.png',
            texts: [
              expect.objectContaining({ label: 'Custom Text', value: 'We love you!', slotKey: 'FRONT_TEXT' }),
            ],
            options: expect.arrayContaining([
              expect.objectContaining({ label: 'Choose Size', value: '11.8 x 23.6 Inches' }),
              expect.objectContaining({ label: 'Thread Color Tank Top', value: 'Red (#ce1c2e)' }),
              expect.objectContaining({ label: 'Tank Top Material', value: 'Satin' }),
              expect.objectContaining({ label: 'Thread Style', value: 'Script' }),
              expect.objectContaining({ label: 'Custom Text', value: 'Lato' }),
              expect.objectContaining({ label: 'Choose Color', value: 'Ash Gray', slotKey: 'BACK_SIDE' }),
            ]),
            images: [
              expect.objectContaining({
                label: 'Upload Photo',
                slotKey: 'FRONT',
                positionRaw: expect.objectContaining({ position: 'Front' }),
                imageName: 'accc2047.jpg',
                buyerFilename: 'customer.jpeg',
                assetId: '660000000000000000000902',
                secureUrl: 'https://res.cloudinary.com/demo/image/upload/accc2047.jpg',
              }),
            ],
          }),
        }),
      }),
      expect.objectContaining({ assets: expect.any(Array) }),
    );
    expect(result.payload.parsedData.amazonCustomization.customerInputs.images[0].secureUrl)
      .toBe('https://res.cloudinary.com/demo/image/upload/accc2047.jpg');
    expect(result.payload.parsedData.amazonCustomization.customerInputs.listingPreviewImageUrl)
      .toBe('https://m.media-amazon.com/images/S/preview.png');
  });

  test('extractZipImagesForOrderItem records per-entry upload failures', async () => {
    repository.findByOrderItem.mockResolvedValue(payload());
    mediaPublic.storeAsset.mockRejectedValueOnce(Object.assign(new Error('Cloud upload failed'), {
      code: 'MEDIA_CLOUDINARY_UPLOAD_FAILED',
    }));
    mockZip([
      { fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 },
    ]);

    const result = await service.extractZipImagesForOrderItem(orderItemId);

    expect(result).toMatchObject({
      extractedCount: 0,
      skippedCount: 0,
      failedCount: 1,
      failedImages: [
        {
          normalizedPath: 'front.png',
          errorCode: 'MEDIA_CLOUDINARY_UPLOAD_FAILED',
          errorMessage: 'Cloud upload failed',
        },
      ],
    });
    expect(repository.updateParsedData.mock.calls[0][2].assets[0].metadata).toEqual(expect.objectContaining({
      zipImageExtractionStatus: 'PARTIAL_FAILED',
      failedImages: [
        expect.objectContaining({
          normalizedPath: 'front.png',
          errorCode: 'MEDIA_CLOUDINARY_UPLOAD_FAILED',
        }),
      ],
    }));
  });

  test('recovers an image from the old cloud only when the original bytes match', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({ assetId: null, metadata: { extractedImages: [{
      normalizedPath: 'front.png', filename: 'front.png', assetId: 'old-asset',
      provider: 'cloudinary', secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/front.png', sha256: 'b'.repeat(64),
    }] } }));
    mediaPublic.storeAsset.mockResolvedValue({ _id: 'new-asset', provider: 'wasabi', providerAssetId: 'new-key', size: 5, sha256: 'b'.repeat(64) });
    mockZip([{ fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 }]);
    const result = await service.extractZipImagesForOrderItem(orderItemId, { recoverCloudName: 'old-cloud' });
    expect(result.extractedImages).toEqual([expect.objectContaining({ assetId: 'new-asset', provider: 'wasabi' })]);
    expect(mediaPublic.storeAsset).toHaveBeenCalledTimes(1);
    expect(orderPublic.updateItemAsin).not.toHaveBeenCalled();
  });

  test('preserves existing images missing from the recovery ZIP', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({ assetId: null, metadata: { extractedImages: [{
      normalizedPath: 'missing.png', assetId: 'old-asset', provider: 'cloudinary',
      secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/missing.png', sha256: 'a'.repeat(64),
    }] } }));
    mockZip([]);
    const result = await service.extractZipImagesForOrderItem(orderItemId, { recoverCloudName: 'old-cloud' });
    expect(result.extractedImages).toEqual([expect.objectContaining({ assetId: 'old-asset' })]);
    expect(result.failedCount).toBe(1);
  });

  test('keeps manually edited customer inputs during image recovery', async () => {
    const original = payload({ assetId: null, metadata: { extractedImages: [] } });
    original.parsedData = { amazonCustomization: { customerInputs: { texts: [{ label: 'Name', value: 'Manual correction' }], images: [] } } };
    repository.findByOrderItem.mockResolvedValue(original);
    mockZip([{ fileName: 'data.json', compressedSize: 20, uncompressedSize: 200, generalPurposeBitFlag: 0, externalFileAttributes: 0,
      content: JSON.stringify({ customizationData: { children: [{ type: 'TextCustomization', label: 'Name', inputValue: 'Original' }] } }) }]);
    const result = await service.extractZipImagesForOrderItem(orderItemId, { recoverCloudName: 'old-cloud' });
    expect(result.payload.parsedData.amazonCustomization.customerInputs.texts).toEqual([{ label: 'Name', value: 'Manual correction' }]);
  });

  test('does not overwrite a concurrent customization update during recovery', async () => {
    const original = payload({ assetId: null, metadata: { extractedImages: [{
      normalizedPath: 'front.png', assetId: 'old-asset', provider: 'cloudinary',
      secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/front.png', sha256: 'b'.repeat(64),
    }] } });
    original.updatedAt = new Date('2026-12-01T00:00:00Z');
    repository.findByOrderItem.mockResolvedValue(original);
    repository.updateParsedDataIfUnchanged.mockResolvedValue(null);
    mediaPublic.storeAsset.mockResolvedValue({ _id: 'new-asset', provider: 'wasabi', sha256: 'b'.repeat(64) });
    mediaPublic.discardUnattachedAsset.mockResolvedValue({});
    mockZip([{ fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 }]);
    await expect(service.extractZipImagesForOrderItem(orderItemId, { recoverCloudName: 'old-cloud' })).rejects.toMatchObject({ code: 'CONFLICT_ERROR' });
    expect(repository.updateParsedData).not.toHaveBeenCalled();
    expect(mediaPublic.discardUnattachedAsset).toHaveBeenCalledWith('new-asset', expect.any(Object), 'RECOVERY_CONFLICT');
  });

  test('keeps the prior image reference when recovery bytes differ', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({ assetId: null, metadata: { extractedImages: [{
      normalizedPath: 'front.png', filename: 'front.png', assetId: 'old-asset',
      provider: 'cloudinary', secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/front.png', sha256: 'a'.repeat(64),
    }] } }));
    mediaPublic.storeAsset.mockResolvedValue({ _id: 'new-asset', provider: 'wasabi', sha256: 'b'.repeat(64) });
    mediaPublic.discardUnattachedAsset.mockResolvedValue({});
    mockZip([{ fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 }]);
    const result = await service.extractZipImagesForOrderItem(orderItemId, { recoverCloudName: 'old-cloud' });
    expect(result.extractedImages).toEqual([expect.objectContaining({ assetId: 'old-asset' })]);
    expect(result.failedCount).toBe(1);
    expect(mediaPublic.discardUnattachedAsset).toHaveBeenCalledWith('new-asset', expect.any(Object), expect.any(String));
  });

  test('extractZipImagesForOrderItem reuses already extracted images on rerun', async () => {
    repository.findByOrderItem.mockResolvedValue(payload({
      metadata: {
        extractedImages: [
          {
            normalizedPath: 'front.png',
            filename: 'front.png',
            assetId: '660000000000000000000902',
            secureUrl: 'https://res.cloudinary.com/demo/image/upload/front.png',
            mimeType: 'image/png',
          },
        ],
      },
    }));
    mockZip([
      { fileName: 'front.png', compressedSize: 5, uncompressedSize: 5, generalPurposeBitFlag: 0, externalFileAttributes: 0 },
    ]);

    const result = await service.extractZipImagesForOrderItem(orderItemId);

    expect(mediaPublic.storeAsset).not.toHaveBeenCalled();
    expect(result.extractedImages).toEqual([
      expect.objectContaining({
        normalizedPath: 'front.png',
        assetId: '660000000000000000000902',
      }),
    ]);
  });

  test('service imports only public ports across module boundaries', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/modules/customization/services/customizationZipInspect.service.js'), 'utf8');

    expect(source).toContain("require('../../media/public')");
    expect(source).toContain("require('../../order/public')");
    expect(source).not.toMatch(/media\/(models|repositories|services|controllers|routes)\//);
    expect(source).not.toMatch(/order\/(models|repositories|services|controllers|routes)\//);
    expect(source).not.toMatch(/catalog\/|mapping\/|production\/|vendorSubmission\/|shipment\//);
  });
});
