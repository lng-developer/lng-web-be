const { getPaginationOffset, toPaginatedResult } = require('../../../shared/utils/pagination');
const { BSON } = require('mongoose').mongo;
const { buildCaseInsensitivePrefixRegex, normalizeSearchTerm } = require('../../../shared/utils/search');
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');
const { recordStatuses } = require('../constants/vendor.constants');
const VendorCostCenter = require('../models/vendorCostCenter.model');
const VendorProduct = require('../models/vendorProduct.model');
const Vendor = require('../models/vendor.model');
const shippingRateTables = require('./vendorShippingRateTable.repository');

function hydrateCostCenters(rows) {
  return shippingRateTables.hydrate(rows.map(unpackBsonFields));
}

async function hydrateOne(row) {
  return row ? (await hydrateCostCenters([row]))[0] : row;
}

function packHistory(row) {
  return packBsonFields(row, ['costRateHistory']);
}

async function prepareWrites(rows) {
  const compacted = await shippingRateTables.compact(rows);
  if (process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE !== 'true') return compacted;
  return Promise.all(compacted.map(async (row) => {
    if (!row.costRateHistory?.length) return row;
    // Packed BSON bypasses update casting and validators on the array.
    const candidate = new VendorCostCenter({ costRateHistory: row.costRateHistory });
    await candidate.validate(['costRateHistory']);
    return packHistory({ ...row, costRateHistory: candidate.toObject({ minimize: false }).costRateHistory });
  }));
}

function versionFilter(version) {
  return version ?? { $exists: false };
}

function compactedUpdate(patch, { restoreShippingInline = false } = {}) {
  const unset = {};
  if (restoreShippingInline) unset.shippingRateTableId = 1;
  else if (patch.shippingRateTableId) unset.shippingRates = 1;
  else if (Object.hasOwn(patch, 'shippingRates')) unset.shippingRateTableId = 1;
  if (patch._packedBson) unset.costRateHistory = 1;
  else if (patch.costRateHistory !== undefined) unset._packedBson = 1;
  return {
    $set: patch,
    ...(Object.keys(unset).length ? { $unset: unset } : {}),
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
  const [stored] = await prepareWrites([payload]);
  const costCenter = await VendorCostCenter.create(stored);
  return hydrateOne(costCenter.toObject());
}

async function createMany(payloads = []) {
  if (!payloads.length) return [];
  const stored = await prepareWrites(payloads);
  const costCenters = await VendorCostCenter.insertMany(stored, { ordered: true });
  return hydrateCostCenters(costCenters.map((costCenter) => costCenter.toObject()));
}

async function bulkUpsertTwinklprint(vendorId, vendorProductId, rows, session) {
  const batch = await prepareWrites(rows);
  return VendorCostCenter.bulkWrite(batch.map(({ twinklprint, id, version, ...row }) => ({
    updateOne: {
      filter: { vendorId, vendorProductId, code: row.sku, ...(id && { _id: id, __v: versionFilter(version) }) },
      update: {
        ...compactedUpdate({ ...row, 'metadata.twinklprint': twinklprint }),
        ...(!id && { $setOnInsert: { standardSize: row.vendorSize, standardColor: row.vendorColor } }),
      },
      upsert: !id,
    },
  })), { ordered: false, session });
}

async function bulkUpsertBeeful(vendorId, vendorProductId, rows) {
  // Older BeeFul imports have generated internal codes. The vendor SKU stays stable.
  return VendorCostCenter.bulkWrite(rows.map(row => ({ updateOne: {
    filter: { vendorId, vendorProductId, sku: row.sku },
    update: {
      $set: { vendorSize: row.size, vendorColor: row.color, 'metadata.beeful': row.beeful },
      $setOnInsert: { code: row.sku, name: row.name, standardSize: row.size, standardColor: row.color,
        status: recordStatuses.ACTIVE, currency: 'USD', baseCostAmount: 0 },
      $inc: { __v: 1 },
    },
    upsert: true,
  } })), { ordered: false });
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
    const batch = await prepareWrites(rows.slice(i, i + 500));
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

  return toPaginatedResult({ items: await hydrateCostCenters(items), total, page, limit });
}

function cursorAllForExport(vendorProductIds) {
  return VendorCostCenter.find({ vendorProductId: { $in: vendorProductIds } })
    .select('-metadata -attributes -shippingRates -costRateHistory -_packedBson')
    .sort({ vendorProductId: 1, code: 1 }).lean().cursor();
}

async function listActiveByProduct(vendorProductId) {
  const rows = await VendorCostCenter.find({
    vendorProductId,
    status: recordStatuses.ACTIVE,
  }).sort({ code: 1, _id: 1 }).lean();
  return hydrateCostCenters(rows);
}

async function listByProduct(vendorProductId) {
  const rows = await VendorCostCenter.find({ vendorProductId }).sort({ code: 1, _id: 1 }).lean();
  return hydrateCostCenters(rows);
}

async function bulkSetMangoteeProductionLines(vendorProductId, rows) {
  const result = await VendorCostCenter.bulkWrite(rows.map(row => ({
    updateOne: {
      filter: {
        _id: row._id, vendorProductId, sku: row.sku, status: recordStatuses.ACTIVE,
        attributes: row.attributes ?? null,
      },
      update: {
        $set: { attributes: { ...row.attributes, production_line: row.productionLine } },
        $inc: { __v: 1 },
      },
    },
  })), { ordered: false });
  return result.modifiedCount;
}

async function listActiveByProducts(vendorProductIds = []) {
  if (!vendorProductIds.length) return [];
  const rows = await VendorCostCenter.find({
    vendorProductId: { $in: vendorProductIds },
    status: recordStatuses.ACTIVE,
  }).sort({ vendorProductId: 1, code: 1, _id: 1 }).lean();
  return hydrateCostCenters(rows);
}

async function listActiveMatchProbesByProducts(vendorProductIds = []) {
  if (!vendorProductIds.length) return [];
  return VendorCostCenter.find({
    vendorProductId: { $in: vendorProductIds },
    status: recordStatuses.ACTIVE,
  })
    .select('_id vendorProductId vendorId code sku baseCostAmount lngCode vendorSize vendorColor standardSize standardColor printMethod attributes metadata.burgerprints.printMethod')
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
  return hydrateCostCenters(rows);
}

const quoteOptionProjection = {
  code: 1, sku: 1, standardSize: 1, standardColor: 1, vendorSize: 1, vendorColor: 1,
  baseCostAmount: 1, currency: 1, printMethod: 1,
  'attributes.production_line': 1,
  'metadata.burgerprints.partnerName': 1,
  'metadata.burgerprints.printMethod': 1,
  'domesticShipping.economyAmount': 1,
  'domesticShipping.additionalAmount': 1,
};

function optionDimension(value, standardField, vendorField) {
  return { $or: [
    { [standardField]: value },
    { [standardField]: { $in: [null, ''] }, [vendorField]: value },
  ] };
}

function listOptionDimensionsByProduct(vendorProductId, { skus, requirePrice, includeSkus } = {}) {
  const dimension = (standard, fallback) => ({
    $cond: [{ $in: [{ $ifNull: [standard, null] }, [null, '']] }, { $ifNull: [fallback, null] }, standard],
  });
  return VendorCostCenter.aggregate([
    { $match: { vendorProductId: maybeObjectId(vendorProductId), status: recordStatuses.ACTIVE,
      ...(skus && { sku: { $in: skus } }), ...(requirePrice && { baseCostAmount: { $gt: 0 } }) } },
    { $group: {
      _id: {
        size: dimension('$standardSize', '$vendorSize'),
        color: dimension('$standardColor', '$vendorColor'),
      },
      ...(includeSkus && { skus: { $addToSet: '$sku' } }),
    } },
    { $project: { _id: 0, size: '$_id.size', color: '$_id.color', ...(includeSkus && { skus: 1 }) } },
    { $sort: { size: 1, color: 1 } },
  ]);
}

async function listOptionsByProduct(vendorProductId, { quoteOnly = false, withHistory = false, size, color } = {}) {
  const filter = { vendorProductId, status: recordStatuses.ACTIVE };
  const dimensionFilters = [
    ...(size ? [optionDimension(size, 'standardSize', 'vendorSize')] : []),
    ...(color ? [optionDimension(color, 'standardColor', 'vendorColor')] : []),
  ];
  if (dimensionFilters.length) filter.$and = dimensionFilters;
  const sort = { code: 1, _id: 1 };
  if (!quoteOnly) {
    const rows = await VendorCostCenter.find(filter)
      .select('code sku standardSize standardColor vendorSize vendorColor baseCostAmount currency printMethod attributes.production_line metadata.burgerprints domesticShipping shippingRates shippingRateTableId costRateHistory _packedBson')
      .sort(sort)
      .lean();
    return hydrateCostCenters(rows);
  }
  if (!withHistory) return VendorCostCenter.find(filter, quoteOptionProjection).sort(sort).lean();

  // Transfer each identical packed history once while keeping variants in their normal order.
  const isPacked = { $eq: [{ $type: '$_packedBson' }, 'binData'] };
  const rows = await VendorCostCenter.aggregate([
    { $match: { ...filter, vendorProductId: maybeObjectId(vendorProductId) } },
    { $project: { ...quoteOptionProjection, costRateHistory: 1, _packedBson: 1 } },
    { $setWindowFields: {
      partitionBy: '$_packedBson',
      sortBy: { _id: 1 },
      output: { packedSourceId: { $first: '$_id', window: { documents: ['unbounded', 'current'] } } },
    } },
    { $set: {
      packedSourceId: { $cond: [isPacked, '$packedSourceId', '$$REMOVE'] },
      _packedBson: { $cond: [
        { $and: [isPacked, { $ne: ['$_id', '$packedSourceId'] }] }, '$$REMOVE', '$_packedBson',
      ] },
    } },
    { $sort: sort },
  ]).option({ batchSize: 400 });
  const histories = new Map(rows.filter(row => row._packedBson).map(row => [
    String(row._id), unpackBsonFields({ _packedBson: row._packedBson }).costRateHistory,
  ]));
  return rows.map(({ _packedBson, packedSourceId, ...row }) => (
    packedSourceId ? { costRateHistory: histories.get(String(packedSourceId)), ...row } : row
  ));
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
  stockFilters,
} = {}) {
  const match = {};
  if (stockFilters?.length) {
    match.$or = [
      {
        vendorProductId: { $nin: stockFilters.filter(row => row.productId).map(row => maybeObjectId(row.productId)) },
        vendorId: { $nin: stockFilters.filter(row => row.vendorId).map(row => maybeObjectId(row.vendorId)) },
      },
      ...stockFilters.map(row => ({
        ...(row.productId ? { vendorProductId: maybeObjectId(row.productId) }
          : { vendorId: maybeObjectId(row.vendorId), baseCostAmount: { $gt: 0 } }),
        sku: { $in: row.skus },
      })),
    ];
  }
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
  const hydrated = await hydrateCostCenters(costCenters);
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
  stockFilters,
} = {}) {
  const scopedProductSearch = !q && (vendorId || vendorProductId || (productTypeGroupId && !includeDifferentProductType));
  if (scopedProductSearch) {
    return searchScopedProducts({
      stockFilters,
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

  const match = buildSearchMatch({ vendorProductId, sku, lngCode, size, color, status, stockFilters });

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
  const hydrated = await hydrateCostCenters(selected.map((item) => item.vendorCostCenter));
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
  const [stored] = await prepareWrites([patch]);
  return hydrateOne(await VendorCostCenter.findByIdAndUpdate(
    costCenterId,
    compactedUpdate(stored),
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

async function updateIfVersion(costCenterId, version, patch) {
  const [stored] = await prepareWrites([patch]);
  return hydrateOne(await VendorCostCenter.findOneAndUpdate(
    { _id: costCenterId, __v: versionFilter(version) },
    compactedUpdate(stored),
    { returnDocument: 'after', runValidators: true },
  ).lean());
}

async function migrateShippingRateTables(vendorIds, { apply = false, restoreInline = false } = {}) {
  const field = restoreInline ? 'shippingRateTableId' : 'shippingRates';
  const type = restoreInline ? 'string' : 'array';
  const scope = !restoreInline || vendorIds ? { vendorId: { $in: vendorIds || [] } } : {};
  if (await VendorCostCenter.exists({ ...scope, _packedBson: { $exists: true } })) {
    throw new Error('Restore inline cost rate history before migrating shipping rate tables');
  }
  const query = {
    ...scope,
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
      const update = compactedUpdate(patch, { restoreShippingInline: restoreInline });
      return {
        updateOne: { filter: { _id, __v: versionFilter(__v), _packedBson: { $exists: false } }, update, timestamps: false },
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

async function rewriteCostRateHistory({ apply = false, restoreInline = false } = {}) {
  if (apply && restoreInline && process.env.VENDOR_COST_RATE_HISTORY_PACKED_WRITE === 'true') {
    throw new Error('Disable packed cost rate history writes before restoring inline history');
  }
  const filter = restoreInline
    ? { _packedBson: { $type: 'binData' } }
    : { 'costRateHistory.0': { $exists: true }, _packedBson: { $exists: false } };
  const originalField = restoreInline ? '_packedBson' : 'costRateHistory';
  const storedField = restoreInline ? 'costRateHistory' : '_packedBson';
  const rows = VendorCostCenter.find(filter).sort({ _id: 1 }).lean().cursor({ batchSize: 250 });
  const totals = { scanned: 0, eligible: 0, written: 0, conflicts: 0, beforeBytes: 0, afterBytes: 0 };
  try {
    await rows.eachAsync(async (batch) => {
      const operations = [];
      for (const row of batch) {
        totals.scanned += 1;
        const stored = restoreInline ? unpackBsonFields(row) : packHistory(row);
        if (stored === row) continue;
        totals.eligible += 1;
        totals.beforeBytes += BSON.serialize(row).length;
        totals.afterBytes += BSON.serialize(stored).length;
        if (!apply) continue;
        operations.push({ updateOne: {
          filter: {
            ...filter, _id: row._id, __v: versionFilter(row.__v), updatedAt: row.updatedAt ?? null,
            [originalField]: { $eq: row[originalField] },
          },
          update: { $set: { [storedField]: stored[storedField] }, $unset: { [originalField]: 1 } },
        } });
      }
      if (!operations.length) return;
      const result = await VendorCostCenter.collection.bulkWrite(operations, {
        ordered: false, writeConcern: { w: 'majority' },
      });
      totals.written += result.modifiedCount;
      totals.conflicts += operations.length - result.matchedCount;
    }, { batchSize: 250 });
  } finally {
    await rows.close();
  }
  return totals;
}

async function deleteByProduct(vendorProductId) {
  return VendorCostCenter.deleteMany({ vendorProductId });
}

module.exports = {
  bulkUpsertTwinklprint,
  bulkUpsertBeeful,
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
  bulkSetMangoteeProductionLines,
  listActiveMatchProbesByProducts,
  listActiveByIds,
  listFacilitiesByIds,
  listOptionsByProduct,
  listOptionDimensionsByProduct,
  search,
  countByProduct,
  update,
  updateIfVersion,
  migrateShippingRateTables,
  rewriteCostRateHistory,
  deleteByProduct,
  buildFilter,
};
