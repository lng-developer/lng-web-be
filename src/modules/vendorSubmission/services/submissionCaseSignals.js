const reasons = ['VENDOR_SUBMIT_FAILED', 'VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED', 'VENDOR_NEEDS_REVIEW'];

function submissionReason({ status, outOfStock, selectionChanged }) {
  if (status === 'NEEDS_REVIEW') return 'VENDOR_NEEDS_REVIEW';
  if (status === 'READY' && selectionChanged) return 'VENDOR_SELECTION_CHANGED';
  if (status !== 'FAILED') return null;
  return outOfStock ? 'VENDOR_OUT_OF_STOCK' : 'VENDOR_SUBMIT_FAILED';
}

function vendorIdOf(row) {
  const vendor = row.payloadSnapshot?.vendorProduct?.vendor;
  return row.vendorId || vendor?._id || vendor?.id || null;
}

function isOutOfStock(row) {
  const errors = row.submittedResponse?.errors;
  return Array.isArray(errors) && errors.some(item => item?.error === 'Out of stock' || item?.code === 'OUT_OF_STOCK');
}

function verifiedRematch(prior, next) {
  if (!prior?.rematchRequested || prior.status !== 'CANCELLED' || prior.vendorExternalOrderId || prior.submittedAt) return false;
  if (['shopId', 'orderId', 'orderItemId', 'productionTaskId'].some(key => !prior[key] || String(prior[key]) !== String(next[key]))) return false;
  return ['vendorProductId', 'vendorCostCenterId'].some(key => prior[key] && next[key] && String(prior[key]) !== String(next[key]));
}

function getVendorCaseSignals(order, submissions, { items = [] } = {}) {
  if (order.status === 'CANCELLED') return [];
  const cancelled = new Set(items.filter(item => item.status === 'CANCELLED').map(item => String(item._id || item.id)));
  const signals = [];
  for (const row of submissions) {
    if (cancelled.has(String(row.orderItemId))) continue;
    const id = row._id || row.id;
    if (!id || !row.orderItemId || !row.shopId || !row.orderId || String(row.shopId) !== String(order.shopId)
      || String(row.orderId) !== String(order._id || order.id)) continue;
    const submitted = row.status === 'SUBMITTED';
    const active = submissionReason({ status: row.status, outOfStock: isOutOfStock(row), selectionChanged: row.selectionChangedAt });
    if (!active && !submitted) continue;
    const evidenceAt = submitted ? row.submittedAt : (row.status === 'READY' ? row.selectionChangedAt : row.failedAt || row.updatedAt);
    if (!evidenceAt || !Number.isFinite(+new Date(evidenceAt))) continue;
    if (submitted && row.replacesSubmissionId) {
      const prior = submissions.find(sub => String(sub._id) === String(row.replacesSubmissionId));
      if (verifiedRematch(prior, row)) {
        for (const reasonCode of ['VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED']) {
          signals.push({
            orderId: row.orderId, shopId: row.shopId, orderItemId: row.orderItemId, vendorId: vendorIdOf(prior),
            vendorSubmissionId: prior._id, scopeType: 'SUBMISSION', scopeId: prior._id, successorSubmissionId: id,
            reasonCode, state: 'CLEARED', evidenceAt, eventId: [prior._id, id, +new Date(evidenceAt)].join(':'),
          });
        }
      }
    }
    for (const reasonCode of reasons) {
      // A confirmed rejection supersedes an ambiguous receipt. READY alone never proves acceptance.
      if (!submitted && reasonCode !== active && !(row.status === 'FAILED' &&
        (reasonCode === 'VENDOR_NEEDS_REVIEW' || (reasonCode === 'VENDOR_SUBMIT_FAILED' && active === 'VENDOR_OUT_OF_STOCK')))) continue;
      signals.push({
        orderId: row.orderId, shopId: row.shopId, orderItemId: row.orderItemId,
        vendorId: vendorIdOf(row), vendorSubmissionId: id, scopeType: 'SUBMISSION', scopeId: id,
        reasonCode, state: reasonCode === active ? 'ACTIVE' : 'CLEARED', evidenceAt,
        eventId: [id, row.submitAttemptCount || 0, row.status, +new Date(evidenceAt)].join(':'),
      });
    }
  }
  return signals;
}

module.exports = { verifiedRematch, submissionReason, getVendorCaseSignals, vendorIdOf, isOutOfStock, reasons };
