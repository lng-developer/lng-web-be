const createReferenceCache = require('../../../shared/utils/referenceCache');

const catalog = createReferenceCache('catalog', 600);
const variants = createReferenceCache('catalog-variants', 600);

// Variant rows include both product group and template summaries.
async function invalidateCatalog() {
  await Promise.all([catalog.invalidate(), variants.invalidate()]);
}

module.exports = { catalog, variants, invalidateCatalog };
