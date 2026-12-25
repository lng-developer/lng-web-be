const repository = require('../repositories/orderSellerBackfill.repository');
const { refreshSkuAssignments } = require('./orderAssignment.service');
const { withOrderOperation } = require('./orderOperationAudit.service');
const projection = require('./orderWorkbenchProjection.service');

async function applySellerBackfillSku(input) {
  const item = await withOrderOperation(async (session) => {
    const updated = await repository.updateSellerBackfillSku(input, { session });
    if (updated) await refreshSkuAssignments(updated.orderId, session);
    return updated;
  });
  if (!item) return false;

  await projection.rebuildOrderWorkbenchProjection(item.orderId, {
    system: true,
    permissions: ['ORDERS:READ'],
  }, { source: 'SELLER_MAPPING_BACKFILL' });
  return true;
}

module.exports = { pageSellerBackfillItems: repository.pageSellerBackfillItems, applySellerBackfillSku };
