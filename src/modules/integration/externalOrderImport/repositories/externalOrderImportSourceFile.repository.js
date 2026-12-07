const ExternalOrderImportSourceFile = require('../models/externalOrderImportSourceFile.model');

async function create(payload) {
  const document = await ExternalOrderImportSourceFile.create(payload);
  return document.toObject();
}

async function findById(sourceFileId) {
  return ExternalOrderImportSourceFile.findById(sourceFileId).lean();
}

async function findByIdWithContent(sourceFileId) {
  return ExternalOrderImportSourceFile.findById(sourceFileId).select('+contentBase64').lean();
}

async function findByHash(source, fileHash) {
  return ExternalOrderImportSourceFile.findOne({ source, fileHash }).lean();
}

async function linkToJob(sourceFileId, importJobId) {
  return ExternalOrderImportSourceFile.findByIdAndUpdate(
    sourceFileId,
    { $set: { importJobId } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
}

async function replaceInlineContent(file, assetId) {
  const result = await ExternalOrderImportSourceFile.updateOne({
    _id: file._id,
    importJobId: file.importJobId,
    fileHash: file.fileHash,
    assetId: file.assetId || null,
    contentBase64: { $type: 'string' },
  }, { $set: { assetId }, $unset: { contentBase64: 1 } });
  return result.modifiedCount === 1;
}

module.exports = {
  replaceInlineContent,
  create,
  findById,
  findByIdWithContent,
  findByHash,
  linkToJob,
};
