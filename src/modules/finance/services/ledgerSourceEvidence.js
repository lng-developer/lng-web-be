const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { BSON } = require('mongoose').mongo;
const mediaPublic = require('../../media/public');
const { parseSettlementTxt, parseTransactionCsv } = require('./financeImport.parser');
const { isPostedDateOnly } = require('../importDates');
const REPORT_READ_TIMEOUT_MS = 15_000;

const ledgerSources = {
  TRANSACTIONS: { category: 'TRANSACTION', parse: parseTransactionCsv, amountField: 'totalAmount' },
  SETTLEMENTS: { category: 'SETTLEMENT_ACTIVITY', parse: parseSettlementTxt, amountField: 'amount' },
};

function isDurableReportAsset(asset) {
  return asset?.uploadStatus === 'READY' && ['wasabi', 'cloudinary'].includes(asset.provider)
    && !asset.discardedAt && !asset.metadata?.expiresAt;
}

async function readVerifiedLedgerSource(batch, localRead) {
  if (!batch?.sourceAssetId || !/^[a-f0-9]{64}$/i.test(batch.contentHash || '')) return null;
  async function verify({ mediaAsset, localPath }) {
    if (!isDurableReportAsset(mediaAsset)
        || String(mediaAsset._id || mediaAsset.id) !== String(batch.sourceAssetId)) return null;
    const bytes = await readFile(localPath);
    return createHash('sha256').update(bytes).digest('hex') === batch.contentHash.toLowerCase()
      ? bytes.toString('utf8') : null;
  }
  try {
    return localRead ? await verify(localRead) : await mediaPublic.withAssetLocalReadFile(batch.sourceAssetId, verify, {
      signal: AbortSignal.timeout(REPORT_READ_TIMEOUT_MS),
    });
  } catch (_error) {
    return null;
  }
}

function hashRawLedgerRow(raw) {
  const fields = Object.keys(raw).sort().map((key) => [key, raw[key]]);
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
}

function referenceLedgerRaw(reference, verifiedSource) {
  const { raw, ...keys } = reference;
  // The historical adjustment repair script still reads this source field.
  if (!verifiedSource || !(keys.sourceRowKey ?? keys.importKey) || !raw || String(raw['adjustment-id'] ?? '').trim()) return reference;
  const sourceRowHash = hashRawLedgerRow(raw);
  const evidence = { sourceRowHash, ...(isPostedDateOnly(reference) && { postedDateOnly: true }) };
  if (BSON.calculateObjectSize(evidence) >= BSON.calculateObjectSize({ raw })) return reference;
  return { ...keys, ...evidence };
}

module.exports = { isDurableReportAsset, ledgerSources, readVerifiedLedgerSource, hashRawLedgerRow, referenceLedgerRaw };
