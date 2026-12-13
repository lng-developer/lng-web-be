const { normalizePagination, getPaginationOffset } = require('../../../shared/utils/pagination');

const normalize = value => String(value || '').trim().toUpperCase().replace(/\s+/g, '');
const orderKey = row => JSON.stringify([row.externalOrderId, row.currency]);
const refundComponents = new Set(['PRINCIPAL', 'SHIPPING', 'GIFTWRAP']);
const taxComponents = new Set(['TAX', 'SHIPPINGTAX', 'GIFTWRAPTAX']);

function activityType(row) {
  const type = normalize(row.transactionType);
  return type === 'ORDERPAYMENT' ? 'ORDER' : type;
}

function groupOrders(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.externalOrderId === '---') continue;
    const key = orderKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function settlementAmounts(activities) {
  let fee = 0;
  let refund = 0;
  let unsupported = false;
  for (const row of activities) {
    if (!row.amount) continue;
    const type = normalize(row.transactionType);
    const category = normalize(row.amountType);
    const component = normalize(row.amountDescription);
    if (type !== 'ORDER' && type !== 'REFUND') {
      unsupported = true;
    } else if (category === 'ITEMFEES') {
      fee -= row.amount;
    } else if (type === 'REFUND' && ['ITEMPRICE', 'PROMOTION'].includes(category) && refundComponents.has(component)) {
      refund -= row.amount;
    } else if (category !== 'ITEMWITHHELDTAX'
      && !(category === 'ITEMPRICE' && taxComponents.has(component))
      && !(type === 'ORDER' && ['ITEMPRICE', 'PROMOTION'].includes(category))) {
      unsupported = true;
    }
  }
  return { fee, refund, unsupported };
}

function pendingOrReview(order, status, reason) {
  return { ...order, status, reasons: [reason], transactionFee: null, transactionRefund: null, feeDelta: null, refundDelta: null };
}

function reconcileOrder(activities, transactions, memberships, fees, refunds, settlement) {
  const { externalOrderId, currency } = activities[0];
  const amounts = settlementAmounts(activities);
  const order = { externalOrderId, currency, settlementFee: amounts.fee, settlementRefund: amounts.refund };
  if (amounts.unsupported) return pendingOrReview(order, 'NEEDS_REVIEW', 'UNSUPPORTED_ACTIVITY');

  const requiredTypes = new Set(activities.map(activityType));
  const released = transactions.filter(row => normalize(row.transactionStatus) === 'RELEASED');
  const currentId = String(settlement.settlementId);
  const periodEnd = settlement.periodEndAt || settlement.depositAt;
  const unassigned = released.filter(row => (!row.settlementId || row.settlementId === '---')
    && requiredTypes.has(activityType(row))
    && (!periodEnd || !row.postedAt || new Date(row.postedAt) <= new Date(periodEnd)));
  const assigned = released.filter(row => row.settlementId && row.settlementId !== '---');
  const ambiguousTypes = new Set([...memberships, ...assigned]
    .filter(row => row.settlementId !== currentId).map(activityType));
  if (unassigned.some(row => ambiguousTypes.has(activityType(row)))) {
    return pendingOrReview(order, 'NEEDS_REVIEW', 'AMBIGUOUS_SETTLEMENT');
  }
  const matched = [...assigned.filter(row => row.settlementId === currentId), ...unassigned];
  const matchedTypes = new Set(matched.map(activityType));
  if ([...requiredTypes].some(type => !matchedTypes.has(type))) {
    return pendingOrReview(order, 'WAITING_TRANSACTION', 'MISSING_RELEASED_TRANSACTION');
  }
  if (matched.some(row => !requiredTypes.has(activityType(row)))) {
    return pendingOrReview(order, 'NEEDS_REVIEW', 'UNSUPPORTED_ACTIVITY');
  }
  if (matched.some(row => !row.rawReference?.dedupKey)) {
    return pendingOrReview(order, 'NEEDS_REVIEW', 'UNIDENTIFIED_TRANSACTION');
  }

  const keys = new Set(matched.map(row => row.rawReference.dedupKey));
  const transactionFee = fees.reduce((total, row) => {
    const key = row.rawReference.dedupKey.slice(0, -row.feeType.length - 1);
    return total + (keys.has(key) ? row.totalFeeAmount : 0);
  }, 0);
  const refundKeys = new Set(matched.map(row => `${row.rawReference.dedupKey}:REFUND`));
  const transactionRefund = refunds.reduce((total, row) => total + (refundKeys.has(row.externalRefundId) ? row.totalRefundAmount : 0), 0);
  const feeDelta = transactionFee - amounts.fee;
  const refundDelta = transactionRefund - amounts.refund;
  const reasons = [];
  if (feeDelta) reasons.push('FEE_MISMATCH');
  if (refundDelta) reasons.push('REFUND_MISMATCH');
  return { ...order, transactionFee, transactionRefund, feeDelta, refundDelta, status: reasons.length ? 'NEEDS_REVIEW' : 'MATCHED', reasons };
}

function summarizeSettlementOrders(evidence, settlement, query = {}) {
  const groups = groupOrders(evidence.activities);
  const transactions = groupOrders(evidence.transactions);
  const fees = groupOrders(evidence.fees);
  const refunds = groupOrders(evidence.refunds);
  const memberships = new Map(evidence.memberships.map(row => [orderKey(row._id), row.activities]));
  const counts = { MATCHED: 0, NEEDS_REVIEW: 0, WAITING_TRANSACTION: 0 };
  const items = [];
  for (const [key, rows] of groups) {
    const result = reconcileOrder(rows, transactions.get(key) || [], memberships.get(key) || [], fees.get(key) || [], refunds.get(key) || [], settlement);
    counts[result.status] += 1;
    if (!query.status || result.status === query.status) items.push(result);
  }
  const { page, limit } = normalizePagination(query);
  const offset = getPaginationOffset({ page, limit });
  const priority = { NEEDS_REVIEW: 0, WAITING_TRANSACTION: 1, MATCHED: 2 };
  items.sort((a, b) => priority[a.status] - priority[b.status]
    || a.externalOrderId.localeCompare(b.externalOrderId) || a.currency.localeCompare(b.currency));
  return { items: items.slice(offset, offset + limit), pagination: { page, limit, total: items.length }, counts };
}

module.exports = { summarizeSettlementOrders };
