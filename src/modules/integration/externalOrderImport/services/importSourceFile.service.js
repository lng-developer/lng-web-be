const { Readable } = require('node:stream');
const media = require('../../../media/public');
const logger = require('../../../../shared/utils/logger');
const sourceFiles = require('../repositories/externalOrderImportSourceFile.repository');
const rawRecords = require('../repositories/externalOrderRawRecord.repository');
const { calculateFileHash, calculateRecordHash } = require('../helpers/stableHash');
const { parseUploadedOrderReport } = require('../sources/manualExcel/manualExcel.parser');
const { externalOrderImportSources } = require('../constants/externalOrderImportSources');
const { externalOrderImportJobStatuses } = require('../constants/externalOrderImportStatuses');

function objectStorageEnabled() {
  return process.env.EXTERNAL_ORDER_IMPORT_SOURCE_STORAGE === 'wasabi';
}

async function storeSourceAsset({ buffer, originalFilename, mimeType, jobId, shopId }) {
  const asset = await media.storeAsset({
    stream: Readable.from(buffer),
    filename: originalFilename,
    mimeType,
    storageProvider: 'wasabi',
    maxBytes: buffer.length,
    shopId,
    ownerType: 'EXTERNAL_ORDER_IMPORT',
    ownerId: jobId,
    metadata: { importJobId: String(jobId) },
  });
  return asset._id;
}

async function readSourceBuffer(file) {
  let buffer;
  if (file?.assetId) ({ buffer } = await media.readAssetBuffer(file.assetId));
  else if (file?.contentBase64) buffer = Buffer.from(file.contentBase64, 'base64');
  if (buffer && file.fileHash && calculateFileHash(buffer) !== file.fileHash) {
    throw new Error('Import source file checksum mismatch');
  }
  return buffer;
}

async function discardUnattachedSourceAsset(assetId, jobId) {
  try {
    await media.discardUnattachedAsset(assetId, { importJobId: String(jobId) }, 'ORDER_IMPORT_SOURCE_UNATTACHED');
  } catch (error) {
    logger.warn('external_order_import_asset_cleanup_failed', { jobId: String(jobId), code: error.code });
  }
}

async function archiveLegacySourceForJob(job, { dryRun = false } = {}) {
  if (!job?.sourceFileId || ![externalOrderImportJobStatuses.COMPLETED, externalOrderImportJobStatuses.PARTIAL_FAILED,
    externalOrderImportJobStatuses.FAILED, externalOrderImportJobStatuses.CANCELLED].includes(job.status)) return false;
  const file = await sourceFiles.findByIdWithContent(job.sourceFileId);
  if (!file?.contentBase64 || !file.fileHash || String(file.importJobId) !== String(job._id)) return false;
  const buffer = await readSourceBuffer({ ...file, assetId: null });
  if (dryRun) return true;
  const assetId = file.assetId || await storeSourceAsset({ ...file, buffer, jobId: job._id, shopId: job.shopId });
  try {
    if (!await readSourceBuffer({ ...file, assetId })) throw new Error('Import source asset content is missing');
  } catch (error) {
    if (!file.assetId) await discardUnattachedSourceAsset(assetId, job._id);
    throw error;
  }
  const updated = await sourceFiles.replaceInlineContent(file, assetId);
  if (!updated && !file.assetId) await discardUnattachedSourceAsset(assetId, job._id);
  return updated;
}

async function readSourceRows(file) {
  const buffer = await readSourceBuffer(file);
  if (!buffer) throw new Error('Import source file content is missing');
  return parseUploadedOrderReport(buffer, file).rows;
}

function verifiedSourceRow(rows, { rowNumber, rawRecordHash }) {
  const row = rows[rowNumber - 1];
  return row && calculateRecordHash(row) === rawRecordHash ? row : null;
}

async function compactSkippedAmazonRows(job, { dryRun = false } = {}) {
  if (job?.source !== externalOrderImportSources.AMAZON_EXTENSION_REPORT
      || job.status !== externalOrderImportJobStatuses.COMPLETED || !job.sourceFileId) return 0;
  const candidates = await rawRecords.listSkippedAmazonPayloads(job._id);
  if (!candidates.length) return 0;
  const file = await sourceFiles.findByIdWithContent(job.sourceFileId);
  if (!file?.fileHash || (!file.assetId && !file.contentBase64)) return 0;
  const sourceRows = await readSourceRows(file);
  const matches = candidates.filter((record) => verifiedSourceRow(sourceRows, record));
  if (dryRun) return matches.length;
  let removed = 0;
  for (let offset = 0; offset < matches.length; offset += 500) {
    removed += await rawRecords.removeSkippedAmazonPayloads(job._id, matches.slice(offset, offset + 500));
  }
  return removed;
}

async function compactCompletedJob(job) {
  if (!objectStorageEnabled()) return;
  try {
    await compactSkippedAmazonRows(job);
  } catch (error) {
    logger.warn('external_order_import_compaction_failed', { jobId: String(job._id), code: error.code, message: error.message });
  }
}

async function restoreRawRows(job, records) {
  if (!records.some((record) => record.rawRecord == null)) return records;
  const file = await sourceFiles.findByIdWithContent(job.sourceFileId);
  const rows = await readSourceRows(file);
  return records.map((record) => {
    if (record.rawRecord != null) return record;
    const rawRecord = verifiedSourceRow(rows, record);
    if (!rawRecord) throw new Error(`Import source row ${record.rowNumber} checksum mismatch`);
    return { ...record, rawRecord };
  });
}

async function readArchivedSkippedRows(job) {
  const { BSON } = require('mongoose').mongo;
  const { gunzipSync } = require('node:zlib');
  const { createHash } = require('node:crypto');
  const body = await media.readSkippedImportArchive(String(job._id), job.skippedArchiveSha256);
  if (createHash('sha256').update(body).digest('hex') !== job.skippedArchiveSha256) {
    throw new Error('Skipped import archive checksum mismatch');
  }
  const bytes = gunzipSync(body, { maxOutputLength: 4 * 1024 * 1024 });
  const rows = [];
  const end = BSON.deserializeStream(bytes, 0, job.skippedCount, rows, 0, {});
  if (end !== bytes.length || rows.some(row => String(row.importJobId) !== String(job._id)
    || row.importStatus !== 'SKIPPED' || row.postImportStatus !== 'SKIPPED')) {
    throw new Error('Invalid skipped import archive');
  }
  return rows;
}

module.exports = {
  readArchivedSkippedRows,
  archiveLegacySourceForJob,
  compactCompletedJob,
  compactSkippedAmazonRows,
  discardUnattachedSourceAsset,
  objectStorageEnabled,
  readSourceBuffer,
  restoreRawRows,
  storeSourceAsset,
};
