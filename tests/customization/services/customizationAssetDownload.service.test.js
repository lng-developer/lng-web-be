jest.mock('../../../src/modules/customization/repositories/customizationPayload.repository', () => ({
  findByOrderItem: jest.fn(),
  updateAssets: jest.fn(),
  updateAssetsIfUnchanged: jest.fn(),
}));

jest.mock('../../../src/shared/network/safeRemoteFetchStream', () => ({
  safeRemoteFetchStream: jest.fn(),
  redactUrl: jest.fn((url) => {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/[REDACTED_PATH]${parsed.search ? '?[REDACTED]' : ''}`;
  }),
}));

jest.mock('../../../src/modules/media/public', () => ({
  storeAsset: jest.fn(),
  discardUnattachedAsset: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const repository = require('../../../src/modules/customization/repositories/customizationPayload.repository');
const mediaPublic = require('../../../src/modules/media/public');
const { safeRemoteFetchStream } = require('../../../src/shared/network/safeRemoteFetchStream');
const service = require('../../../src/modules/customization/services/customizationAssetDownload.service');
const { customizationStatuses } = require('../../../src/modules/customization/constants/customizationStatuses');
const { customizationAssetTypes } = require('../../../src/modules/customization/constants/customizationAssetTypes');

describe('customizationAssetDownload.service', () => {
  const payloadId = '660000000000000000000601';
  const orderItemId = '660000000000000000000401';
  const shopId = '660000000000000000000201';
  const sourceUrl = 'https://zme-caps.amazon.com/t/file.zip?token=secret';

  beforeEach(() => {
    jest.clearAllMocks();
    repository.updateAssets.mockImplementation(async (id, assets) => ({
      _id: id,
      orderItemId,
      shopId,
      status: customizationStatuses.PARSED,
      assets,
    }));
  });

  function mockPayload(assets) {
    repository.findByOrderItem.mockResolvedValue({
      _id: payloadId,
      orderItemId,
      shopId,
      status: customizationStatuses.PARSED,
      assets,
    });
  }

  test('stores the original customization ZIP as a media asset', async () => {
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.PENDING, metadata: {} },
      { type: customizationAssetTypes.CUSTOMIZED_PAGE, sourceUrl: 'https://a.co/page', status: customizationStatuses.PENDING, metadata: {} },
    ]);
    safeRemoteFetchStream.mockResolvedValue({
      stream: Readable.from([Buffer.from('zip')]),
      metadata: {
        contentType: 'application/zip',
        classification: null,
        finalUrlRedacted: 'https://zme-caps.amazon.com/t/file.zip?[REDACTED]',
      },
    });

    mediaPublic.storeAsset.mockResolvedValue({ _id: '660000000000000000000901', size: 3, mimeType: 'application/zip' });
    const result = await service.downloadAssetsForOrderItem(orderItemId, {}, { permissions: ['ORDERS:WRITE'] });

    expect(safeRemoteFetchStream).toHaveBeenCalledWith(sourceUrl, expect.objectContaining({
      timeoutMs: 30000,
      maxBytes: 52428800,
      maxRedirects: 3,
    }));
    expect(mediaPublic.storeAsset).toHaveBeenCalledWith(expect.objectContaining({ shopId, ownerType: 'CUSTOMIZATION_PAYLOAD', ownerId: payloadId, mimeType: 'application/zip' }));
    expect(repository.updateAssets).toHaveBeenCalledWith(payloadId, [
      expect.objectContaining({
        type: customizationAssetTypes.CUSTOMIZED_URL,
        status: customizationStatuses.DOWNLOADED,
        assetId: '660000000000000000000901',
        metadata: expect.objectContaining({
          mimeType: 'application/zip',
          classification: null,
          downloadedAt: expect.any(Date),
        }),
      }),
      expect.objectContaining({
        type: customizationAssetTypes.CUSTOMIZED_PAGE,
        status: customizationStatuses.PENDING,
      }),
    ]);
    expect(result).toMatchObject({
      payloadId,
      downloadedCount: 1,
      failedCount: 0,
      skippedCount: 1,
    });
    expect(result.payload.status).toBe(customizationStatuses.PARSED);
  });

  test('stores non-ZIP customized URL media using content type extension when URL has no filename', async () => {
    const amazonUrl = 'https://zme-caps.amazon.com/t/token/23';
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl: amazonUrl, status: customizationStatuses.PENDING, metadata: {} },
    ]);
    safeRemoteFetchStream.mockResolvedValue({
      stream: Readable.from([Buffer.from('png')]),
      metadata: {
        contentType: 'image/png',
        classification: 'png',
        finalUrlRedacted: 'https://zme-caps.amazon.com/[REDACTED_PATH]',
      },
    });
    mediaPublic.storeAsset.mockResolvedValue({
      _id: '660000000000000000000901',
      sha256: 'a'.repeat(64),
      size: 3,
      mimeType: 'image/png',
    });

    await service.downloadAssetsForOrderItem(orderItemId, {}, { permissions: ['ORDERS:WRITE'] });

    expect(mediaPublic.storeAsset).toHaveBeenCalledWith(expect.objectContaining({
      filename: 'customized-url-1.png',
      mimeType: 'image/png',
    }));
  });

  test('recovers a previously downloaded ZIP without replacing other payload changes', async () => {
    mockPayload([{ type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.DOWNLOADED, assetId: null, metadata: { mimeType: 'application/zip' } }]);
    const snapshot = await repository.findByOrderItem();
    snapshot.updatedAt = new Date('2026-12-01T00:00:00Z');
    repository.findByOrderItem.mockResolvedValue(snapshot);
    repository.updateAssetsIfUnchanged.mockImplementation(async (id, updatedAt, assets) => ({ ...snapshot, assets }));
    safeRemoteFetchStream.mockResolvedValue({ stream: Readable.from(['zip']), metadata: { contentType: 'application/zip' } });
    mediaPublic.storeAsset.mockResolvedValue({ _id: 'new-asset', size: 3, mimeType: 'application/zip' });
    const result = await service.downloadAssetsForOrderItem(orderItemId, { recoverMissingOriginal: true });
    expect(result.downloadedCount).toBe(1);
    expect(repository.updateAssetsIfUnchanged).toHaveBeenCalledWith(payloadId, snapshot.updatedAt, expect.arrayContaining([expect.objectContaining({ assetId: 'new-asset' })]));
    expect(repository.updateAssets).not.toHaveBeenCalled();
  });

  test('preserves the original ZIP reference when recovery conflicts with an edit', async () => {
    const oldAsset = { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.DOWNLOADED, assetId: null, metadata: { mimeType: 'application/zip' } };
    mockPayload([oldAsset]);
    repository.updateAssetsIfUnchanged.mockResolvedValue(null);
    safeRemoteFetchStream.mockResolvedValue({ stream: Readable.from(['zip']), metadata: { contentType: 'application/zip' } });
    mediaPublic.storeAsset.mockResolvedValue({ _id: 'new-asset', size: 3 });
    mediaPublic.discardUnattachedAsset.mockResolvedValue({});
    const result = await service.downloadAssetsForOrderItem(orderItemId, { recoverMissingOriginal: true });
    expect(result).toMatchObject({ downloadedCount: 0, failedCount: 1, assets: [oldAsset] });
    expect(repository.updateAssets).not.toHaveBeenCalled();
    expect(mediaPublic.discardUnattachedAsset).toHaveBeenCalledWith('new-asset', expect.any(Object), 'RECOVERY_CONFLICT');
  });

  test('skips DOWNLOADED and FAILED unless retryFailed is true', async () => {
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.DOWNLOADED, metadata: {} },
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl: 'https://example.test/failed.zip', status: customizationStatuses.FAILED, metadata: {} },
    ]);

    const result = await service.downloadAssetsForOrderItem(orderItemId);

    expect(safeRemoteFetchStream).not.toHaveBeenCalled();
    expect(repository.updateAssets).not.toHaveBeenCalled();
    expect(result).toMatchObject({ downloadedCount: 0, failedCount: 0, skippedCount: 2 });
  });

  test('retryFailed retries FAILED assets', async () => {
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.FAILED, metadata: {} },
    ]);
    safeRemoteFetchStream.mockResolvedValue({
      stream: Readable.from([Buffer.from('zip')]),
      metadata: { contentType: 'application/zip', classification: 'zip', finalUrlRedacted: 'https://example.test/file.zip' },
    });
    mediaPublic.storeAsset.mockResolvedValue({ _id: '660000000000000000000901', sha256: 'b'.repeat(64), size: 3, mimeType: 'application/zip' });

    const result = await service.downloadAssetsForOrderItem(orderItemId, { retryFailed: true });

    expect(safeRemoteFetchStream).toHaveBeenCalledTimes(1);
    expect(result.downloadedCount).toBe(1);
  });

  test('failed download marks only the asset failed and keeps payload parsed', async () => {
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.PENDING, metadata: {} },
    ]);
    safeRemoteFetchStream.mockRejectedValue(Object.assign(new Error('too large'), { code: 'REMOTE_STREAM_TOO_LARGE' }));

    const result = await service.downloadAssetsForOrderItem(orderItemId, { idleTimeoutMs: 25 });

    expect(safeRemoteFetchStream).toHaveBeenCalledWith(sourceUrl, expect.objectContaining({
      idleTimeoutMs: 25,
    }));
    expect(repository.updateAssets).toHaveBeenCalledWith(payloadId, [
      expect.objectContaining({
        status: customizationStatuses.FAILED,
        metadata: expect.objectContaining({
          errorCode: 'REMOTE_STREAM_TOO_LARGE',
          errorMessage: 'too large',
          failedAt: expect.any(Date),
        }),
      }),
    ]);
    expect(result.failedCount).toBe(1);
    expect(result.payload.status).toBe(customizationStatuses.PARSED);
  });

  test('idle timeout failure is recorded on the asset', async () => {
    mockPayload([
      { type: customizationAssetTypes.CUSTOMIZED_URL, sourceUrl, status: customizationStatuses.PENDING, metadata: {} },
    ]);
    safeRemoteFetchStream.mockRejectedValue(Object.assign(new Error('Remote stream idle timeout'), {
      code: 'REMOTE_STREAM_IDLE_TIMEOUT',
    }));

    const result = await service.downloadAssetsForOrderItem(orderItemId);

    expect(repository.updateAssets).toHaveBeenCalledWith(payloadId, [
      expect.objectContaining({
        status: customizationStatuses.FAILED,
        metadata: expect.objectContaining({
          errorCode: 'REMOTE_STREAM_IDLE_TIMEOUT',
          errorMessage: 'Remote stream idle timeout',
        }),
      }),
    ]);
    expect(result.failedCount).toBe(1);
  });

  test('service imports only media public port across module boundary', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/modules/customization/services/customizationAssetDownload.service.js'), 'utf8');

    expect(source).toContain("require('../../media/public')");
    expect(source).not.toMatch(/media\/(models|repositories|services|controllers|routes)\//);
    expect(source).not.toMatch(/order\/public|catalog\/|mapping\/|vendorSubmission\/|shipment\//);
  });
});
