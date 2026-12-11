const { gzipSync, gunzipSync } = require('node:zlib');
const { BSON } = require('mongoose').mongo;

const MAX_DETAILS_BYTES = 4 * 1024 * 1024;

function packBsonFields(document, fields) {
  if (document == null || document._packedBson) return document;
  const details = Object.fromEntries(fields.filter((field) => Object.hasOwn(document, field))
    .map((field) => [field, document[field]]));
  const size = BSON.calculateObjectSize(details);
  if (size < 128 || size > MAX_DETAILS_BYTES) return document;

  const packed = new BSON.Binary(gzipSync(BSON.serialize(details), { level: 1 }));
  if (BSON.calculateObjectSize({ _packedBson: packed }) >= size) return document;

  const result = { ...document, _packedBson: packed };
  for (const field of Object.keys(details)) delete result[field];
  return result;
}

function unpackBsonFields(document) {
  if (document == null || !Object.hasOwn(document, '_packedBson')) return document;
  const { _packedBson, ...inline } = document;
  const bytes = Buffer.isBuffer(_packedBson) ? _packedBson : _packedBson.value();
  const details = BSON.deserialize(gunzipSync(bytes, { maxOutputLength: MAX_DETAILS_BYTES }));
  return { ...details, ...inline };
}

function mapPackedRecords(records, transform) {
  if (!Array.isArray(records)) return records;
  const mapped = records.map(transform);
  return mapped.some((record, index) => record !== records[index]) ? mapped : records;
}

module.exports = { mapPackedRecords, packBsonFields, unpackBsonFields };
