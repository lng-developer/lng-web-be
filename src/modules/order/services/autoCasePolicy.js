const rules = require('../constants/autoCaseRules');
const humanOnly = new Set(['REFUND', 'MARKETPLACE_CANCELLED']);
const vendorErrors = new Set(['VENDOR_SUBMIT_FAILED', 'VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED']);

function getAutoCaseMode(reasonCode, shopId) {
  const shops = (process.env.AUTO_CASE_SHOP_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (shopId && shops.length && !shops.includes(String(shopId))) return 'off';
  const rule = rules[reasonCode];
  if (!rule) return 'off';
  const mode = process.env['AUTO_CASE_' + rule.group.toUpperCase() + '_MODE'] || process.env.AUTO_CASE_MODE;
  return ['shadow', 'live'].includes(mode) ? mode : 'off';
}

function summarizeCases(rows) {
  const open = rows.filter((row) => row.status === 'OPEN');
  const blockers = open.filter((row) => row.blocking !== false);
  return {
    caseStatus: open.length ? 'OPEN' : 'NONE',
    openCaseCount: open.length,
    blockingCaseCount: blockers.length,
    hasBlockingCase: blockers.length > 0,
    hasOrderLevelBlock: blockers.some((row) => !row.orderItemId),
    blockingOrderItemIds: [
      ...new Set(blockers.filter((row) => row.orderItemId).map((row) => String(row.orderItemId))),
    ],
  };
}

function blocksItem(order, itemId) {
  if (typeof order?.hasBlockingCase !== 'boolean') return String(order?.caseStatus).toUpperCase() === 'OPEN';
  if (!order.hasBlockingCase) return false;
  if (!itemId || order.hasOrderLevelBlock !== false || !order.blockingOrderItemIds?.length) return true;
  return order.blockingOrderItemIds.some((id) => String(id) === String(itemId));
}

function canRepair(row, { action, vendorSubmissionId, replacesSubmissionId }) {
  if (row.source !== 'SYSTEM' || !vendorErrors.has(row.reasonCode) || !row.vendorSubmissionId) return false;
  if (
    action === 'RETRY_VENDOR' &&
    vendorSubmissionId &&
    String(row.vendorSubmissionId) === String(vendorSubmissionId)
  )
    return true;
  return (
    ['REMAP', 'RETRY_VENDOR'].includes(action) &&
    Boolean(replacesSubmissionId) &&
    ['VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED'].includes(row.reasonCode) &&
    String(row.vendorSubmissionId) === String(replacesSubmissionId) &&
    String(vendorSubmissionId) !== String(replacesSubmissionId)
  );
}

function decide(last, signal) {
  const { state, reasonCode, evidenceAt, eventId } = signal;
  if (!rules[reasonCode] || !['ACTIVE', 'CLEARED', 'OBSOLETE'].includes(state)) return 'UNCHANGED';
  if (
    last &&
    (last.source !== 'SYSTEM' ||
      +new Date(evidenceAt) <= +new Date(last.evidenceAt || 0) ||
      (eventId && eventId === last.eventId))
  )
    return 'UNCHANGED';
  if (state !== 'ACTIVE') {
    if (humanOnly.has(reasonCode)) return 'UNCHANGED';
    if (last?.status === 'OPEN') return state === 'OBSOLETE' ? 'CANCELLED' : 'RESOLVED';
    return 'UNCHANGED';
  }
  if (last?.status === 'OPEN') return 'REFRESHED';
  if (last?.resolvedSource === 'MANUAL' && !last.recoveredAt) {
    if (
      !humanOnly.has(reasonCode) ||
      !signal.incidentId ||
      !last.incidentId ||
      signal.incidentId === last.incidentId
    )
      return 'UNCHANGED';
  }
  return 'OPENED';
}

module.exports = { rules, humanOnly, getAutoCaseMode, summarizeCases, blocksItem, canRepair, decide };
