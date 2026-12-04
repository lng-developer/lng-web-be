const repository = require('../repositories/orderSellerBackfill.repository');
const projection = require('./orderWorkbenchProjection.service');

async function applySellerBackfillSku(input) {
  const item = await repository.updateSellerBackfillSku(input);
  if (!item) return false;

  await projection.rebuildOrderWorkbenchProjection(item.orderId, {
    system: true,
    permissions: ['ORDERS:READ'],
  }, { source: 'SELLER_MAPPING_BACKFILL' });
  return true;
}

module.exports = { pageSellerBackfillItems: repository.pageSellerBackfillItems, applySellerBackfillSku };
