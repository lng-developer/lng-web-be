const media = require('../../../../src/modules/media/public');
const sourceFiles = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportSourceFile.repository');
const rawRecords = require('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository');
const { calculateFileHash, calculateRecordHash } = require('../../../../src/modules/integration/externalOrderImport/helpers/stableHash');
const source = require('../../../../src/modules/integration/externalOrderImport/services/importSourceFile.service');

jest.mock('../../../../src/modules/media/public', () => ({
  storeAsset: jest.fn(), readAssetBuffer: jest.fn(), discardUnattachedAsset: jest.fn(),
  storeSkippedImportArchive: jest.fn(), readSkippedImportArchive: jest.fn(),
}));
jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderImportSourceFile.repository', () => ({ findByIdWithContent: jest.fn(), replaceInlineContent: jest.fn() }));
jest.mock('../../../../src/modules/integration/externalOrderImport/repositories/externalOrderRawRecord.repository', () => ({
  listSkippedAmazonPayloads: jest.fn(), removeSkippedAmazonPayloads: jest.fn(),
  streamSkippedAmazonRows: jest.fn(), publishSkippedAmazonArchive: jest.fn(),
}));

const buffer = Buffer.from('order-id,sku\n111-2222222-3333333,TEST-SKU\n');
const row = { 'order-id': '111-2222222-3333333', sku: 'TEST-SKU' };
const file = { _id: 'file', assetId: 'asset', fileHash: calculateFileHash(buffer), originalFilename: 'orders.csv' };
const job = { _id: 'job', sourceFileId: file._id, source: 'AMAZON_EXTENSION_REPORT', status: 'COMPLETED' };

beforeEach(() => {
  jest.resetAllMocks();
  sourceFiles.findByIdWithContent.mockResolvedValue(file);
  media.readAssetBuffer.mockResolvedValue({ buffer });
});

test('stores source files in private Wasabi storage and verifies downloaded bytes', async () => {
  media.storeAsset.mockResolvedValue({ _id: 'asset' });
  await expect(source.storeSourceAsset({ buffer, originalFilename: 'orders.csv', jobId: 'job', shopId: 'shop' })).resolves.toBe('asset');
  expect(media.storeAsset).toHaveBeenCalledWith(expect.objectContaining({ storageProvider: 'wasabi', ownerId: 'job', shopId: 'shop' }));
  await expect(source.readSourceBuffer(file)).resolves.toEqual(buffer);
  media.readAssetBuffer.mockResolvedValue({ buffer: Buffer.from('bad') });
  await expect(source.readSourceBuffer(file)).rejects.toThrow('checksum');
  await expect(source.readSourceBuffer({ ...file, assetId: null, contentBase64: buffer.toString('base64') })).resolves.toEqual(buffer);
});

test('compacts only completed Amazon rows that can be restored with the same hash', async () => {
  const record = { _id: 'good', importJobId: job._id, rowNumber: 1, rawRecordHash: calculateRecordHash(row) };
  rawRecords.listSkippedAmazonPayloads.mockResolvedValue([record, { ...record, _id: 'bad', rowNumber: 2 }]);
  rawRecords.removeSkippedAmazonPayloads.mockResolvedValue(1);
  await expect(source.compactSkippedAmazonRows({ ...job, status: 'PARTIAL_FAILED' })).resolves.toBe(0);
  await expect(source.compactSkippedAmazonRows(job)).resolves.toBe(1);
  expect(rawRecords.removeSkippedAmazonPayloads).toHaveBeenCalledTimes(1);
  expect(rawRecords.removeSkippedAmazonPayloads).toHaveBeenCalledWith(job._id, [record]);
  await expect(source.restoreRawRows(job, [record])).resolves.toEqual([{ ...record, rawRecord: row }]);
});

test('publishes a manifest for a completed mixed job only after a verified storage round trip', async () => {
  const completed = { ...job, skippedCount: 1, importedCount: 1, parsedCount: 2, totalRecords: 2, failedCount: 0 };
  const row = { _id: 'row', importJobId: job._id, rowNumber: 1, importStatus: 'SKIPPED', postImportStatus: 'SKIPPED' };
  rawRecords.streamSkippedAmazonRows.mockReturnValue([row]);
  media.readSkippedImportArchive.mockResolvedValue(Buffer.from('wrong bytes'));
  await expect(source.archiveSkippedAmazonRows(completed)).rejects.toThrow(/checksum/);
  expect(rawRecords.publishSkippedAmazonArchive).not.toHaveBeenCalled();

  media.readSkippedImportArchive.mockImplementation(async () => media.storeSkippedImportArchive.mock.lastCall[2]);
  rawRecords.publishSkippedAmazonArchive.mockResolvedValue(true);
  await expect(source.archiveSkippedAmazonRows(completed)).resolves.toBe(true);
  const [jobId, sha256] = media.storeSkippedImportArchive.mock.lastCall;
  expect(jobId).toBe(job._id);
  expect(rawRecords.publishSkippedAmazonArchive).toHaveBeenCalledWith(completed, [row], sha256);
  await expect(source.archiveSkippedAmazonRows({ ...completed, status: 'PARTIAL_FAILED' })).resolves.toBe(false);
  expect(rawRecords.publishSkippedAmazonArchive).toHaveBeenCalledTimes(1);
});


test('keeps legacy inline content until the new asset passes read-back verification', async () => {
  const legacy = { ...file, importJobId: job._id, assetId: null, contentBase64: buffer.toString('base64') };
  sourceFiles.findByIdWithContent.mockResolvedValue(legacy);
  media.storeAsset.mockResolvedValue({ _id: 'asset' });
  sourceFiles.replaceInlineContent.mockResolvedValue(true);
  await expect(source.archiveLegacySourceForJob(job, { dryRun: true })).resolves.toBe(true);
  expect(media.storeAsset).not.toHaveBeenCalled();
  media.readAssetBuffer.mockResolvedValueOnce({ buffer: Buffer.from('incorrect') });
  await expect(source.archiveLegacySourceForJob(job)).rejects.toThrow('checksum');
  expect(sourceFiles.replaceInlineContent).not.toHaveBeenCalled();
  await expect(source.archiveLegacySourceForJob(job)).resolves.toBe(true);
  expect(sourceFiles.replaceInlineContent).toHaveBeenCalledWith(legacy, 'asset');
});
