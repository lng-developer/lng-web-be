// Keep the database's page ordering while overlapping the transfer of large BSON rows.
async function readLargePage(limit, readPage, readBatch) {
  if (process.env.MONGO_PAGE_READ_STRATEGY === 'direct' || limit < 50 || limit > 100) return readPage();
  const keys = await readPage({ _id: 1, updatedAt: 1, bytes: { $bsonSize: '$$ROOT' } });
  if (!keys.length) return [];
  if (keys.some(key => !(key.updatedAt instanceof Date))) return readPage();
  const ordered = await hydratePage(keys, readBatch);
  return ordered || readPage();
}

async function hydratePage(keys, readBatch, { largeBatchCount = 6 } = {}) {
  const pageBytes = keys.reduce((total, key) => total + (key.bytes || 0), 0);
  const concurrency = pageBytes >= 384 * 1024 ? largeBatchCount : 4;
  const batches = Array.from({ length: Math.min(concurrency, keys.length) }, () => ({ bytes: 0, ids: [] }));
  for (const key of [...keys].sort((a, b) => b.bytes - a.bytes)) {
    const batch = batches.reduce((smallest, next) => next.bytes < smallest.bytes ? next : smallest);
    batch.ids.push(key._id);
    batch.bytes += key.bytes || 1;
  }
  const groups = await Promise.all(batches.map(batch => readBatch(batch.ids)));
  const byId = new Map(groups.flat().map(row => [String(row._id), row]));
  const ordered = keys.map(key => byId.get(String(key._id)));
  if (ordered.some((row, i) => !row || row.updatedAt?.getTime() !== keys[i].updatedAt?.getTime())) return null;
  return ordered;
}

const pageSignature = { $toString: { $toHashedIndexKey: '$$ROOT' } };
const versionedPageKeyFields = { _id: 1, updatedAt: 1, bytes: { $bsonSize: '$$ROOT' }, signature: pageSignature };

function hydrateVersionedPage(keys, readBatch, options) {
  if (keys.some(key => !(key.updatedAt instanceof Date))) return null;
  const signatureFilter = { $in: [pageSignature, keys.map(key => key.signature)] };
  return hydratePage(keys, ids => readBatch({ _id: { $in: ids }, $expr: signatureFilter }), options);
}

module.exports = readLargePage;
module.exports.hydratePage = hydratePage;
module.exports.hydrateVersionedPage = hydrateVersionedPage;
module.exports.versionedPageKeyFields = versionedPageKeyFields;
