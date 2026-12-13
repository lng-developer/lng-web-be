const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const VendorShippingRateTable = require('../models/vendorShippingRateTable.model');

function mapHistory(row, map) {
  const result = map(row);
  if (Array.isArray(row.costRateHistory)) {
    return { ...result, costRateHistory: row.costRateHistory.map((entry) => entry ? map(entry) : entry) };
  }
  return result;
}

function prepare(rows) {
  const tables = new Map();
  function compact(entry) {
    if (!Array.isArray(entry.shippingRates)) return entry;
    const { shippingRates, ...rest } = entry;
    const rates = shippingRates.map(({ countryCode, method, economyAmount, additionalAmount }) => {
      if (typeof countryCode !== 'string' || !countryCode || typeof method !== 'string' || !method
        || !Number.isSafeInteger(economyAmount) || economyAmount < 0
        || !Number.isSafeInteger(additionalAmount) || additionalAmount < 0) {
        throw new Error('Invalid shipping rate table entry');
      }
      return { countryCode, method, economyAmount, additionalAmount };
    });
    if (!isDeepStrictEqual(rates, shippingRates)) throw new Error('Unsupported shipping rate table fields');
    const id = createHash('sha256').update(JSON.stringify(rates)).digest('hex');
    tables.set(id, rates);
    return { ...rest, shippingRateTableId: id };
  }
  return { rows: rows.map((row) => mapHistory(row, compact)), tables };
}

async function insert(tables) {
  if (!tables.size) return;
  const operations = [...tables].map(([_id, rates]) => ({
    updateOne: { filter: { _id }, update: { $setOnInsert: { rates } }, upsert: true },
  }));
  try {
    await VendorShippingRateTable.bulkWrite(operations, { ordered: false, writeConcern: { w: 'majority' } });
  } catch (error) {
    if (error.code !== 11000 || error.writeErrors?.some((item) => item.code !== 11000)) throw error;
    const stored = await VendorShippingRateTable.find({ _id: { $in: [...tables.keys()] } }).lean();
    if (stored.length !== tables.size || stored.some(({ _id, rates }) => !isDeepStrictEqual(rates, tables.get(_id)))) {
      throw error;
    }
  }
}

async function compact(rows) {
  if (process.env.VENDOR_SHARED_SHIPPING_RATE_WRITES !== 'true') return rows;
  const prepared = prepare(rows);
  await insert(prepared.tables);
  return prepared.rows;
}

async function hydrate(rows) {
  const ids = new Set();
  let hasReferences = false;
  for (const row of rows) {
    for (const entry of [row, ...(row.costRateHistory || [])]) {
      if (!entry?.shippingRateTableId) continue;
      hasReferences = true;
      if (!Array.isArray(entry.shippingRates)) ids.add(entry.shippingRateTableId);
    }
  }
  if (!hasReferences) return rows;
  const tables = ids.size
    ? await VendorShippingRateTable.find({ _id: { $in: [...ids] } }).lean()
    : [];
  const byId = new Map(tables.map(({ _id, rates }) => [_id, rates]));
  return rows.map((row) => mapHistory(row, (entry) => {
    if (!entry.shippingRateTableId) return entry;
    const { shippingRateTableId, ...rest } = entry;
    if (Array.isArray(rest.shippingRates)) return rest;
    if (!byId.has(shippingRateTableId)) throw new Error(`Shipping rate table ${shippingRateTableId} is missing`);
    return { ...rest, shippingRates: byId.get(shippingRateTableId) };
  }));
}

module.exports = { prepare, insert, compact, hydrate };
