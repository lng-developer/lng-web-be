const { assertValidObjectId } = require('../../../shared/utils/objectId');
const {
  createVendorProductSchema, updateVendorProductSchema, createVendorCostCenterSchema, updateVendorCostCenterSchema,
} = require('../validators/vendor.validator');
const { validationError } = require('./vendorError.helpers');

const catalogCsvHeaders = [
  'vendorCode', 'productId', 'productTypeGroupId', 'productCode', 'productName', 'productExternalId',
  'productImageUrl', 'productUrl', 'designTemplateUrl', 'minProductionDays', 'maxProductionDays',
  'productBaseCostAmount', 'productCurrency', 'productStatus', 'costCenterId', 'costCenterCode',
  'costCenterName', 'sku', 'lngCode', 'vendorSize', 'vendorColor', 'standardSize', 'standardColor',
  'printMethod', 'weight', 'weightUnit', 'width', 'length', 'height', 'dimensionUnit', 'baseCostAmount',
  'currency', 'domesticEconomyAmount', 'domesticAdditionalAmount', 'internationalEconomyAmount',
  'internationalAdditionalAmount', 'priorityEconomyAmount', 'priorityAdditionalAmount', 'importTaxAmount',
  'embroideryAmount', 'twoSidedPrintAmount', 'twoPositionPrintAmount', 'costCenterStatus',
];
const allowedColumns = new Set([...catalogCsvHeaders, 'productTypeGroupCode']);

// Only exported columns are writable. Blank cells leave stored values unchanged.
function csvFields(row, columns) {
  const fields = {};
  for (const [key, column] of Object.entries(columns)) {
    if (typeof column === 'object') {
      const nested = csvFields(row, column);
      if (Object.keys(nested).length) fields[key] = nested;
    } else if (row[column] !== undefined) {
      fields[key] = key === 'status' ? row[column].toUpperCase() : row[column];
    }
  }
  return fields;
}

function shippingColumns(prefix) {
  return { economyAmount: `${prefix}EconomyAmount`, additionalAmount: `${prefix}AdditionalAmount` };
}

const productColumns = {
  name: 'productName', externalProductId: 'productExternalId', imageUrl: 'productImageUrl',
  productUrl: 'productUrl', designTemplateUrl: 'designTemplateUrl', minProductionDays: 'minProductionDays',
  maxProductionDays: 'maxProductionDays', baseCostAmount: 'productBaseCostAmount', currency: 'productCurrency',
  status: 'productStatus',
};
const centerColumns = {
  name: 'costCenterName', sku: 'sku', lngCode: 'lngCode', vendorSize: 'vendorSize', vendorColor: 'vendorColor',
  standardSize: 'standardSize', standardColor: 'standardColor', printMethod: 'printMethod', weight: 'weight',
  weightUnit: 'weightUnit', width: 'width', length: 'length', height: 'height', dimensionUnit: 'dimensionUnit',
  baseCostAmount: 'baseCostAmount', currency: 'currency', importTaxAmount: 'importTaxAmount', status: 'costCenterStatus',
  domesticShipping: shippingColumns('domestic'), internationalShipping: shippingColumns('international'),
  priorityShipping: shippingColumns('priority'),
  additionalCosts: {
    embroideryAmount: 'embroideryAmount', twoSidedPrintAmount: 'twoSidedPrintAmount', twoPositionPrintAmount: 'twoPositionPrintAmount',
  },
};

function validateCsvFields(schema, fields, label) {
  if (!Object.keys(fields).length) return fields;
  const { error, value } = schema.validate(fields);
  if (error) throw validationError(`${label}: ${error.message}`);
  return value;
}

function parseProductCsvRow(raw) {
  const row = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (!allowedColumns.has(key)) throw validationError('Unknown CSV column: ' + key);
    if (value == null || value === '') continue;
    if (!['number', 'string'].includes(typeof value)) throw validationError(`${key} must be a CSV cell`);
    const text = String(value).trim();
    if (!text) continue;
    // Reverse the spreadsheet formula escape added by exportVendorCatalog.
    row[key] = text.replace(/^'(?=['=+@-])/, '');
  }
  for (const key of ['productId', 'costCenterId', 'productTypeGroupId']) {
    if (!row[key]) continue;
    assertValidObjectId(row[key], key);
    row[key] = row[key].toLowerCase();
  }
  for (const key of ['vendorCode', 'productCode', 'costCenterCode', 'productTypeGroupCode']) {
    if (row[key]) row[key] = row[key].toUpperCase();
  }
  if (!row.productId && !row.productCode) throw validationError('productCode or productId is required');
  const center = csvFields(row, centerColumns);
  if (Object.keys(center).length && !row.costCenterCode && !row.costCenterId) {
    throw validationError('costCenterCode or costCenterId is required');
  }
  return {
    ...row,
    product: validateCsvFields(updateVendorProductSchema, csvFields(row, productColumns), 'Product'),
    center: validateCsvFields(updateVendorCostCenterSchema, center, 'Cost center'),
  };
}

function newProductCsvFields(vendorId, code, patch) {
  if (!patch.name) throw validationError('productName is required for new products');
  return validateCsvFields(createVendorProductSchema, { vendorId, code, ...patch }, 'Product');
}

function newCenterCsvFields(code, patch) {
  return validateCsvFields(createVendorCostCenterSchema, { code, name: code, ...patch }, 'Cost center');
}

module.exports = { catalogCsvHeaders, parseProductCsvRow, newProductCsvFields, newCenterCsvFields };
