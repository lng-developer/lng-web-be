const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const { buildCaseInsensitivePrefixRegex, normalizeSearchTerm } = require('../../../shared/utils/search');
const { recordStatuses } = require('../constants/vendor.constants');
const VendorCostCenter = require('../models/vendorCostCenter.model');
const VendorProduct = require('../models/vendorProduct.model');
const Vendor = require('../models/vendor.model');
const shippingRateTables = require('./vendorShippingRateTable.repository');

async function hydrateOne(row) {
  return row ? (await shippingRateTables.hydrate([row]))[0] : row;
}

function versionFilter(version) {
  return version ?? { $exists: false };
}

function compactedUpdate(patch) {
  const unset = patch.shippingRateTableId
    ? { shippingRates: 1 }
    : Object.hasOwn(patch, 'shippingRates') ? { shippingRateTableId: 1 } : null;
  return {
    $set: patch,
    ...(unset ? { $unset: unset } : {}),
    $inc: { __v: 1 },
  };
}

function buildFilter({
  vendorProductId,
  code,
  sku,
  standardSize,
  standardColor,
  status,
  q,
} = {}) {
  const filter = {};
  if (vendorProductId) filter.vendorProductId = vendorProductId;
  if (status) filter.status = status;

  const codeRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(code));
  if (codeRegex) filter.code = codeRegex;

  const skuRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(sku));
  if (skuRegex) filter.sku = skuRegex;

  const standardSizeRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(standardSize));
  if (standardSizeRegex) filter.standardSize = standardSizeRegex;

  const standardColorRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(standardColor));
  if (standardColorRegex) filter.standardColor = standardColorRegex;

  const qRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(q));
  if (qRegex) {
    filter.$or = [
      { code: qRegex },
      { name: qRegex },
      { sku: qRegex },
      { lngCode: qRegex },
      { standardSize: qRegex },
      { standardColor: qRegex },
      { vendorSize: qRegex },
      { vendorColor: qRegex },
    ];
  }

  return filter;
}

async function create(payload) {
  const [stored] = await shippingRateTables.compact([payload]);
  const costCenter = await VendorCostCenter.create(stored);
  return hydrateOne(costCenter.toObject());
}

async function createMany(payloads = []) {
  if (!payloads.length) return [];
  const stored = await shippingRateTables.compact(payloads);
  const costCenters = await VendorCostCenter.insertMany(stored, { ordered: true });
  return shippingRateTables.hydrate(costCenters.map((costCenter) => costCenter.toObject()));
}

async function bulkUpsertBurgerprints(vendorId, vendorProductId, rows) {
  if (!rows.length) return { upsertedCount: 0, modifiedCount: 0 };
  const operations = rows.map((row) => ({ updateOne: {
    filter: { vendorProductId, code: row.code },
    update: { $set: { name: row.name, sku: row.sku, vendorSize: row.size || null, vendorColor: row.color || null,
      standardSize: row.size || null, standardColor: row.color || null, baseCostAmount: row.baseCostAmount, currency: 'USD' },
    $setOnInsert: { vendorId, status: recordStatuses.ACTIVE }, $inc: { __v: 1 } },
    upsert: true,
  } }));
  return VendorCostCenter.bulkWrite(operations, { ordered: false });
}

async function bulkAppendBurgerprintsShipping(rows) {
  let updated = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const batch = await shippingRateTables.compact(rows.slice(i, i + 500));
    const operations = batch.map(({ id, version, ...patch }) => ({
      updateOne: {
        filter: { _id: id, __v: versionFilter(version) },
        update: compactedUpdate(patch),
      },
    }));
    const result = await VendorCostCenter.bulkWrite(operations, { ordered: false });
    updated += result.modifiedCount;
  }
  return updated;
}

async function updateBurgerprintsFacilities(vendorId, vendorProductId, rows) {
  const operations = rows.filter((row) => row.partnerId && row.partnerName).map((row) => ({
    updateOne: {
      filter: { vendorId, vendorProductId, code: row.sku.trim().toUpperCase() },
      update: { $set: {
        'metadata.burgerprints.partnerId': row.partnerId,
        'metadata.burgerprints.partnerName': row.partnerName,
        ...(row.printMethod ? { 'metadata.burgerprints.printMethod': row.printMethod } : {}),
      } },
    },
  }));
  let modifiedCount = 0;
  for (let i = 0; i < operations.length; i += 500) {
    const result = await VendorCostCenter.bulkWrite(operations.slice(i, i + 500), { ordered: false });
    modifiedCount += result.modifiedCount;
  }
  return modifiedCount;
}

async function countAll() {
  return VendorCostCenter.countDocuments();
}

async function findById(costCenterId) {
  return hydrateOne(await VendorCostCenter.findById(costCenterId).lean());
}

async function findByProductAndCode({ vendorProductId, code } = {}) {
  return hydrateOne(await VendorCostCenter.findOne({ vendorProductId, code }).lean());
}

async function findByLegacyId(legacyId) {
  return hydrateOne(await VendorCostCenter.findOne({ 'metadata.legacyId': String(legacyId) }).lean());
}

async function list({ page = 1, limit = 20, ...filters } = {}) {
  const filter = buildFilter(filters);
  const [items, total] = await Promise.all([
    VendorCostCenter.find(filter)
      .sort({ code: 1, _id: 1 })
      .skip(getPaginationOffset({ page, limit }))
      .limit(limit)
      .lean(),
    VendorCostCenter.countDocuments(filter),
  ]);

  return toPaginatedResult({ items: await shippingRateTables.hydrate(items), total, page, limit });
}

function cursorAllForExport() {
  return VendorCostCenter.find({}).sort({ vendorProductId: 1, _id: 1 }).lean().cursor();
}

async function listActiveByProduct(vendorProductId) {
  const rows = await VendorCostCenter.find({
    vendorProductId,
    status: recordStatuses.ACTIVE,
  }).sort({ code: 1, _id: 1 }).lean();
  return shippingRateTables.hydrate(rows);
}

async function listByProduct(vendorProductId) {
  const rows = await VendorCostCenter.find({ vendorProductId }).sort({ code: 1, _id: 1 }).lean();
  return shippingRateTables.hydrate(rows);
}

async function listActiveByProducts(vendorProductIds = []) {
  if (!vendorProductIds.length) return [];
  const rows = await VendorCostCenter.find({
    vendorProductId: { $in: vendorProductIds },
    status: recordStatuses.ACTIVE,
  }).sort({ vendorProductId: 1, code: 1, _id: 1 }).lean();
  return shippingRateTables.hydrate(rows);
}

async function listActiveMatchProbesByProducts(vendorProductIds = []) {
  if (!vendorProductIds.length) return [];
  return VendorCostCenter.find({
    vendorProductId: { $in: vendorProductIds },
    status: recordStatuses.ACTIVE,
  })
    .select('_id vendorProductId vendorId sku lngCode vendorSize vendorColor standardSize standardColor printMethod attributes metadata.burgerprints.printMethod')
    .lean();
}

async function listFacilitiesByIds(costCenterIds = []) {
  return VendorCostCenter.find({ _id: { $in: costCenterIds } })
    .select('_id metadata.burgerprints.partnerName').lean();
}

async function listActiveByIds(costCenterIds = []) {
  if (!costCenterIds.length) return [];
  const rows = await VendorCostCenter.find({
    _id: { $in: costCenterIds },
    status: recordStatuses.ACTIVE,
  }).lean();
  return shippingRateTables.hydrate(rows);
}

async function listOptionsByProduct(vendorProductId) {
  const rows = await VendorCostCenter.find({
    vendorProductId,
    status: recordStatuses.ACTIVE,
  })
    .select('code sku standardSize standardColor vendorSize vendorColor baseCostAmount currency printMethod metadata.burgerprints domesticShipping shippingRates shippingRateTableId costRateHistory')
    .sort({ code: 1, _id: 1 })
    .lean();
  return shippingRateTables.hydrate(rows);
}

function maybeObjectId(value) {
  if (!value) return null;
  return VendorCostCenter.db.base.Types.ObjectId.createFromHexString(String(value));
}

function pushRegex(orFilters, path, value) {
  const regex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(value));
  if (regex) orFilters.push({ [path]: regex });
}

function setRegex(filter, path, value) {
  const regex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(value));
  if (regex) filter[path] = regex;
}

function buildSearchMatch({
  vendorProductId,
  sku,
  lngCode,
  size,
  color,
  status,
} = {}) {
  const match = {};
  if (status) match.status = status;
  if (vendorProductId) match.vendorProductId = maybeObjectId(vendorProductId);
  setRegex(match, 'sku', sku);
  setRegex(match, 'lngCode', lngCode);

  const sizeOr = [];
  pushRegex(sizeOr, 'standardSize', size);
  pushRegex(sizeOr, 'vendorSize', size);
  if (sizeOr.length) match.$and = [...(match.$and || []), { $or: sizeOr }];

  const colorOr = [];
  pushRegex(colorOr, 'standardColor', color);
  pushRegex(colorOr, 'vendorColor', color);
  if (colorOr.length) match.$and = [...(match.$and || []), { $or: colorOr }];
  return match;
}

async function searchScopedProducts({ vendorId, vendorProductId, productTypeGroupId, includeDifferentProductType, ...query }) {
  const productFilter = { status: recordStatuses.ACTIVE };
  if (vendorId) productFilter.vendorId = maybeObjectId(vendorId);
  if (vendorProductId) productFilter._id = maybeObjectId(vendorProductId);
  if (productTypeGroupId && !includeDifferentProductType) productFilter.productTypeGroupId = maybeObjectId(productTypeGroupId);

  const products = await VendorProduct.find(productFilter)
    .select('_id vendorId productTypeGroupId code name externalProductId imageUrl baseCostAmount currency status')
    .lean();
  const vendorIds = [...new Set(products.map((product) => String(product.vendorId)))];
  if (!vendorIds.length) return toPaginatedResult({ items: [], total: 0, page: query.page, limit: query.limit });

  const vendors = await Vendor.find({ _id: { $in: vendorIds }, status: recordStatuses.ACTIVE }).lean();
  const vendorById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));
  const activeProducts = products.filter((product) => vendorById.has(String(product.vendorId)));
  if (!activeProducts.length) return toPaginatedResult({ items: [], total: 0, page: query.page, limit: query.limit });

  const match = buildSearchMatch({ ...query, status: recordStatuses.ACTIVE });
  match.vendorProductId = { $in: activeProducts.map((product) => product._id) };
  const [costCenters, total] = await Promise.all([
    VendorCostCenter.find(match)
      .sort({ code: 1, _id: 1 })
      .skip(getPaginationOffset(query))
      .limit(query.limit)
      .lean(),
    VendorCostCenter.countDocuments(match),
  ]);
  const productById = new Map(activeProducts.map((product) => [String(product._id), product]));
  const hydrated = await shippingRateTables.hydrate(costCenters);
  return toPaginatedResult({
    items: hydrated.map((vendorCostCenter) => {
      const vendorProduct = productById.get(String(vendorCostCenter.vendorProductId));
      return {
        vendor: vendorById.get(String(vendorProduct.vendorId)),
        vendorProduct,
        vendorCostCenter,
      };
    }),
    total,
    page: query.page,
    limit: query.limit,
  });
}

async function search({
  page = 1,
  limit = 20,
  q,
  vendorId,
  vendorProductId,
  productTypeGroupId,
  sku,
  lngCode,
  size,
  color,
  status = recordStatuses.ACTIVE,
  includeDifferentProductType = false,
  includeTotal = true,
} = {}) {
  const scopedProductSearch = !q && (vendorId || vendorProductId || (productTypeGroupId && !includeDifferentProductType));
  if (scopedProductSearch) {
    return searchScopedProducts({
      page,
      limit,
      vendorId,
      vendorProductId,
      productTypeGroupId,
      sku,
      lngCode,
      size,
      color,
      status,
      includeDifferentProductType,
    });
  }

  const match = buildSearchMatch({ vendorProductId, sku, lngCode, size, color, status });

  const qOr = [];
  ['code', 'name', 'sku', 'lngCode', 'standardSize', 'standardColor', 'vendorSize', 'vendorColor'].forEach((path) => {
    pushRegex(qOr, path, q);
  });

  const afterLookupMatch = {
    'vendorProduct.status': recordStatuses.ACTIVE,
    'vendor.status': recordStatuses.ACTIVE,
  };
  if (vendorId) afterLookupMatch['vendorProduct.vendorId'] = maybeObjectId(vendorId);
  if (productTypeGroupId && !includeDifferentProductType) {
    afterLookupMatch['vendorProduct.productTypeGroupId'] = maybeObjectId(productTypeGroupId);
  }

  const qRegex = buildCaseInsensitivePrefixRegex(normalizeSearchTerm(q));
  if (qRegex) {
    afterLookupMatch.$or = [
      ...(qOr.length ? qOr : []),
      { 'vendorProduct.code': qRegex },
      { 'vendorProduct.name': qRegex },
      { 'vendorProduct.externalProductId': qRegex },
      { 'vendor.code': qRegex },
      { 'vendor.name': qRegex },
    ];
  }

  const itemStages = [
    { $sort: { code: 1, _id: 1 } },
    { $skip: getPaginationOffset({ page, limit }) },
    { $limit: limit },
    {
      $project: {
        vendor: {
          _id: '$vendor._id',
          code: '$vendor.code',
          name: '$vendor.name',
          providerKey: '$vendor.providerKey',
          fulfillmentType: '$vendor.fulfillmentType',
          status: '$vendor.status',
        },
        vendorProduct: {
          _id: '$vendorProduct._id',
          vendorId: '$vendorProduct.vendorId',
          productTypeGroupId: '$vendorProduct.productTypeGroupId',
          code: '$vendorProduct.code',
          name: '$vendorProduct.name',
          externalProductId: '$vendorProduct.externalProductId',
          imageUrl: '$vendorProduct.imageUrl',
          baseCostAmount: '$vendorProduct.baseCostAmount',
          currency: '$vendorProduct.currency',
          status: '$vendorProduct.status',
        },
        vendorCostCenter: '$$ROOT',
      },
    },
  ];
  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: VendorProduct.collection.name,
        localField: 'vendorProductId',
        foreignField: '_id',
        as: 'vendorProduct',
      },
    },
    { $unwind: '$vendorProduct' },
    {
      $lookup: {
        from: Vendor.collection.name,
        localField: 'vendorProduct.vendorId',
        foreignField: '_id',
        as: 'vendor',
      },
    },
    { $unwind: '$vendor' },
    { $match: afterLookupMatch },
    ...(includeTotal ? [{ $facet: { items: itemStages, total: [{ $count: 'count' }] } }] : itemStages),
  ];

  const result = await VendorCostCenter.aggregate(pipeline);
  const [{ items = [], total = [] } = {}] = result;
  const selected = includeTotal ? items : result;
  const hydrated = await shippingRateTables.hydrate(selected.map((item) => item.vendorCostCenter));
  return toPaginatedResult({
    items: selected.map((item, index) => ({ ...item, vendorCostCenter: hydrated[index] })),
    total: includeTotal ? total[0]?.count || 0 : null,
    page,
    limit,
  });
}

async function countByProduct(vendorProductId) {
  return VendorCostCenter.countDocuments({ vendorProductId });
}

async function update(costCenterId, patch) {
  const [stored] = await shippingRateTables.compact([patch]);
  return hydrateOne(await VendorCostCenter.findByIdAndUpdate(
    costCenterId,
    compactedUpdate(stored),
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

async function updateIfVersion(costCenterId, version, patch) {
  const [stored] = await shippingRateTables.compact([patch]);
  return hydrateOne(await VendorCostCenter.findOneAndUpdate(
    { _id: costCenterId, __v: versionFilter(version) },
    compactedUpdate(stored),
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

async function migrateShippingRateTables(vendorIds, { apply = false, restoreInline = false } = {}) {
  const field = restoreInline ? 'shippingRateTableId' : 'shippingRates';
  const type = restoreInline ? 'string' : 'array';
  const query = {
    ...(!restoreInline || vendorIds ? { vendorId: { $in: vendorIds || [] } } : {}),
    $or: [{ [field]: { $type: type } }, { [`costRateHistory.${field}`]: { $type: type } }],
  };
  const batchSize = 250;
  const cursor = VendorCostCenter.find(query)
    .select('shippingRates shippingRateTableId costRateHistory __v')
    .sort({ _id: 1 })
    .lean()
    .cursor({ batchSize });
  const totals = { candidates: 0, updated: 0, conflicts: 0 };
  const tableIds = new Set();

  async function migrateBatch(batch) {
    totals.candidates += batch.length;
    let rows;
    if (restoreInline) {
      rows = await shippingRateTables.hydrate(batch);
    } else {
      const prepared = shippingRateTables.prepare(batch);
      for (const id of prepared.tables.keys()) tableIds.add(id);
      if (apply) await shippingRateTables.insert(prepared.tables);
      rows = prepared.rows;
    }
    if (!apply) return;

    const operations = rows.map(({ _id, __v, shippingRates, shippingRateTableId, costRateHistory }) => {
      const patch = {
        ...(costRateHistory !== undefined ? { costRateHistory } : {}),
        ...(shippingRateTableId ? { shippingRateTableId } : {}),
        ...(shippingRates !== undefined && !shippingRateTableId ? { shippingRates } : {}),
      };
      const update = compactedUpdate(patch);
      if (restoreInline) update.$unset = { shippingRateTableId: 1 };
      return {
        updateOne: { filter: { _id, __v: versionFilter(__v) }, update, timestamps: false },
      };
    });
    const result = await VendorCostCenter.bulkWrite(operations, { ordered: false, writeConcern: { w: 'majority' } });
    totals.updated += result.modifiedCount;
    totals.conflicts += operations.length - result.matchedCount;
  }

  try {
    await cursor.eachAsync(migrateBatch, { batchSize });
  } finally {
    await cursor.close();
  }

  return { ...totals, ...(restoreInline ? {} : { uniqueTables: tableIds.size }) };
}

async function deleteByProduct(vendorProductId) {
  return VendorCostCenter.deleteMany({ vendorProductId });
}

module.exports = {
  bulkUpsertBurgerprints,
  bulkAppendBurgerprintsShipping,
  updateBurgerprintsFacilities,
  create,
  createMany,
  countAll,
  findById,
  findByProductAndCode,
  findByLegacyId,
  list,
  cursorAllForExport,
  listActiveByProduct,
  listByProduct,
  listActiveByProducts,
  listActiveMatchProbesByProducts,
  listActiveByIds,
  listFacilitiesByIds,
  listOptionsByProduct,
  search,
  countByProduct,
  update,
  updateIfVersion,
  migrateShippingRateTables,
  deleteByProduct,
  buildFilter,
};
