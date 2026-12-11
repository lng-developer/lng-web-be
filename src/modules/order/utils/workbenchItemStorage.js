const { packBsonFields, unpackBsonFields } = require('../../../shared/utils/packedBson');

const detailFields = {
  production: ['scaleContext', 'qcPreviewFileChecks'],
  fulfillmentPlan: ['costEstimate'],
  customization: ['customerInputs', 'imageAssets'],
};

function transformWorkbenchItem(item, transform) {
  if (item == null) return item;
  let next = item;
  for (const [group, fields] of Object.entries(detailFields)) {
    if (!Object.hasOwn(item, group)) continue;
    const payload = transform(item[group], fields);
    if (payload !== item[group]) next = { ...next, [group]: payload };
  }
  return next;
}

const packWorkbenchItem = (item) => transformWorkbenchItem(item, packBsonFields);
const unpackWorkbenchItem = (item) => transformWorkbenchItem(item, unpackBsonFields);

module.exports = { detailFields, packWorkbenchItem, unpackWorkbenchItem };
