const { BSON } = require('mongoose').mongo;
const repository = require('../repositories/financeImport.repository');
const { splitRefundKey } = require('./financeImport.parser');
const { ledgerSources, readVerifiedLedgerSource, hashRawLedgerRow, referenceLedgerRaw } = require('./ledgerSourceEvidence');

function matchesSource(line, batch, source, row) {
  return row && !row.isHeader && line.ledgerCategory === source.category && line.sourceRef === batch.sourceRef
    && String(line.shopId) === String(batch.shopId) && line.salesChannelCode === batch.salesChannelCode
    && line.marketplaceCode === batch.marketplaceCode
    && (!line.rawReference.dedupKey || line.rawReference.dedupKey === row.dedupKey
      || (source.category === 'TRANSACTION' && line.rawReference.dedupKey === splitRefundKey(row)))
    && (row.currency || 'USD').toUpperCase() === line.currency;
}

function rewriteReference(line, source, rawRow, restore) {
  const reference = line.rawReference;
  const hash = hashRawLedgerRow(rawRow.raw);
  if (restore) {
    const { sourceRowHash, postedDateOnly, ...keys } = reference;
    return hash === sourceRowHash ? { ...keys, raw: rawRow.raw } : null;
  }
  if (line.amount !== (rawRow[source.amountField] || 0) || hash !== hashRawLedgerRow(reference.raw)) return null;
  return referenceLedgerRaw(reference, true);
}

async function rewriteLedgerEvidence({ restore = false, dryRun = true, batchIds = [] } = {}) {
  const ids = batchIds.length ? batchIds : await repository.listLedgerEvidenceBatches(restore);
  const result = { batches: ids.length, verifiedBatches: 0, unavailableBatches: 0, rows: 0, eligible: 0,
    mismatch: 0, keptInline: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  for (const id of ids) {
    const batch = id && await repository.findImportBatchById(id);
    const source = Object.hasOwn(ledgerSources, batch?.sourceType) ? ledgerSources[batch.sourceType] : null;
    const report = source ? await readVerifiedLedgerSource(batch) : null;
    if (report === null) {
      result.unavailableBatches += 1;
      continue;
    }
    result.verifiedBatches += 1;
    const rowsByKey = new Map(source.parse(report).rows.map((row) => [row.importKey, row]));
    for await (const line of repository.streamLedgerEvidence(batch._id, restore)) {
      result.rows += 1;
      const row = rowsByKey.get(line.rawReference.sourceRowKey ?? line.rawReference.importKey);
      const rawReference = matchesSource(line, batch, source, row) ? rewriteReference(line, source, row, restore) : null;
      if (!rawReference) {
        result.mismatch += 1;
        continue;
      }
      if (rawReference === line.rawReference) {
        result.keptInline += 1;
        continue;
      }
      result.eligible += 1;
      result.beforeBytes += BSON.calculateObjectSize({ rawReference: line.rawReference });
      result.afterBytes += BSON.calculateObjectSize({ rawReference });
      if (!dryRun) {
        if (await repository.replaceLedgerEvidence(line, rawReference)) result.written += 1;
        else result.conflicts += 1;
      }
    }
  }
  return result;
}

module.exports = { rewriteLedgerEvidence };
