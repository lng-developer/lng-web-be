const { isDeepStrictEqual } = require('node:util');
const { BSON } = require('mongoose').mongo;
const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');

const detailFields = {
  production: ['scaleContext', 'qcPreviewFileChecks'],
  fulfillmentPlan: ['costEstimate'],
  customization: ['customerInputs', 'imageAssets'],
};

// Mongo filters, sales aggregation and Workbench assignee enrichment read these before decoding.
const inlineFields = {
  production: ['productionStatus', 'scaleStatus', 'qcStatus', 'assignedDesignUserId', 'assignedDesigner', 'scaleBy'],
  fulfillmentPlan: ['vendor', 'vendorProduct', 'vendorCostCenter'],
  customization: [],
  tracking: ['status'],
};
const packedGroups = Object.keys(inlineFields);

const projectionFields = {
  production: [
    ...inlineFields.production, 'id', 'taskId', 'status', 'blockers', 'qcBy', 'qcByUser',
    'scaledOutputs', 'fileChecks', 'qcPreviewFileChecks', 'scaleContext', 'workflow',
  ],
  fulfillmentPlan: [...inlineFields.fulfillmentPlan, 'id', 'status', 'selectionMode', 'costEstimate', 'checks'],
  customization: [
    'payloadId', 'status', 'required', 'needsReview', 'customizationUrl', 'sourceCustomizationUrl',
    'downloadedZip', 'listingPreviewImageUrl', 'imageAssets', 'customerInputs',
  ],
};
const priceFields = [
  'itemPriceAmount', 'itemTaxAmount', 'shippingTaxAmount', 'giftWrapTaxAmount', 'shippingPriceAmount',
  'giftWrapPriceAmount', 'itemPromotionDiscountAmount', 'shipPromotionDiscountAmount', 'currency',
];

function transformWorkbenchItem(item, transform) {
  if (item == null) return item;
  let next = item;
  for (const group of packedGroups) {
    if (!Object.hasOwn(item, group)) continue;
    const payload = transform(item[group], detailFields[group] || []);
    if (payload !== item[group]) next = { ...next, [group]: payload };
  }
  return next;
}

const packWorkbenchItem = (item) => transformWorkbenchItem(item, packBsonFields);
const unpackWorkbenchItem = (item) => transformWorkbenchItem(item, unpackBsonFields);

function keepFields(value, fields) {
  return Object.fromEntries(fields.filter(field => Object.hasOwn(value, field)).map(field => [field, value[field]]));
}

function compactWorkbenchItem(item) {
  if (!item) return item;
  const next = { ...item };
  if (item.item?.price) next.item = { ...item.item, price: keepFields(item.item.price, priceFields) };
  for (const group of packedGroups) {
    if (!item[group]) continue;
    const original = unpackBsonFields(item[group]);
    const slim = projectionFields[group] ? keepFields(original, projectionFields[group]) : original;
    if (group === 'fulfillmentPlan' && slim.checks) {
      const template = slim.checks.internalTemplate;
      slim.checks = template ? { internalTemplate: keepFields(template, ['ok']) } : {};
    }
    const packed = packBsonFields(slim, Object.keys(slim).filter(field => !inlineFields[group].includes(field)));
    const keepExisting = isDeepStrictEqual(slim, original) && BSON.serialize(item[group]).length <= BSON.serialize(packed).length;
    next[group] = keepExisting ? item[group] : packed;
  }
  return isDeepStrictEqual(next, item) ? item : next;
}

function compactWritesEnabled() {
  return process.env.ORDER_WORKBENCH_COMPACT_WRITE === 'true';
}

module.exports = { detailFields, packedGroups, packWorkbenchItem, unpackWorkbenchItem, compactWorkbenchItem, compactWritesEnabled };
