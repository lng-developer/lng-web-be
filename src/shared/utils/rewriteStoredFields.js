const { BSON } = require('mongoose').mongo;

async function rewriteStoredFields(collection, { mode, filter, fields, transform, dryRun = true, limit = 0 }) {
  if (mode !== 'pack' && mode !== 'inline') throw new Error('Storage rewrite mode must be pack or inline');
  const projection = Object.fromEntries(['updatedAt', ...fields].map((field) => [field, 1]));
  const cursor = collection.find(filter, { projection }).sort({ _id: 1 }).limit(limit).batchSize(50);
  const result = { scanned: 0, eligible: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  for await (const row of cursor) {
    result.scanned += 1;
    const next = transform(row);
    if (next === row) continue;
    result.eligible += 1;
    result.beforeBytes += BSON.calculateObjectSize(row);
    result.afterBytes += BSON.calculateObjectSize(next);
    if (dryRun) continue;

    const expected = { _id: row._id, updatedAt: row.updatedAt ?? null };
    const set = {};
    const unset = {};
    for (const field of fields) {
      expected[field] = Object.hasOwn(row, field) ? { $eq: row[field] } : { $exists: false };
      if (row[field] === next[field]) continue;
      if (Object.hasOwn(next, field)) set[field] = next[field];
      else unset[field] = 1;
    }
    const saved = await collection.updateOne(expected, {
      ...(Object.keys(set).length && { $set: set }),
      ...(Object.keys(unset).length && { $unset: unset }),
    });
    result.written += saved.modifiedCount;
    result.conflicts += 1 - saved.modifiedCount;
  }
  return result;
}

module.exports = { rewriteStoredFields };
