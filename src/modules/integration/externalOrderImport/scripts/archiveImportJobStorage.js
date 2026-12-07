require('../../../../config/loadEnv');
const mongoose = require('mongoose');
const logger = require('../../../../shared/utils/logger');
const jobs = require('../repositories/externalOrderImportJob.repository');
const { archiveLegacySourceForJob, compactSkippedAmazonRows, objectStorageEnabled } = require('../services/importSourceFile.service');

async function main(args = process.argv.slice(2)) {
  const jobIds = args.filter((arg) => arg.startsWith('--job=')).map((arg) => arg.slice(6));
  const apply = args.filter((arg) => arg.startsWith('--apply='));
  if (!jobIds.length || jobIds.some((id) => !mongoose.isObjectIdOrHexString(id)) || apply.length > 1
      || args.length !== jobIds.length + apply.length) {
    throw new Error('Usage: node archiveImportJobStorage.js --job=<jobId> [--job=<jobId>] [--apply=<databaseName>]');
  }
  const dryRun = !apply.length;
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    logger.info('import_job_storage_archive_target', { database, dryRun, jobs: jobIds.length });
    if (!dryRun && (!objectStorageEnabled() || apply[0] !== `--apply=${database}`)) {
      throw new Error('Apply requires Wasabi source storage enabled and --apply=<connected databaseName>');
    }
    for (const jobId of new Set(jobIds)) {
      const job = await jobs.findById(jobId);
      if (!job) throw new Error(`Import job ${jobId} not found`);
      const inlineFile = await archiveLegacySourceForJob(job, { dryRun });
      const skippedPayloads = await compactSkippedAmazonRows(job, { dryRun });
      logger.info('import_job_storage_archive_result', { database, dryRun, jobId, inlineFile, skippedPayloads });
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  logger.error('import_job_storage_archive_failed', { code: error.code, message: error.message });
  process.exitCode = 1;
});
