const { isDeepStrictEqual } = require('node:util');
const financePublic = require('../../finance/public');
const vendorPublic = require('../../vendor/public');
const logger = require('../../../shared/utils/logger');
const repository = require('../repositories/vendorSubmission.repository');
const { vendorSubmissionStatuses, twinklprintTerminalCostStatus } = require('../constants/vendorSubmission.constants');
const adapter = require('./submitAdapters/registry');
const { allocateSubmittedOrderCost } = require('./vendorCostAllocation.service');

const detailProviders = new Set(['BURGERPRINTS', 'MANGOTEE', 'MERCHIZE', 'TWINKLPRINT', 'BEEFUL']);
const legacyRetryDelayMs = 5 * 60 * 1000;
const retryDelaysMinutes = [15, 60, 360, 1440];

function submissionId(row) {
  return String(row._id || row.id);
}

function money(value) {
  const text = String(value ?? '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Incomplete vendor price');
  const amount = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(amount)) throw new Error('Invalid vendor price');
  return amount;
}

function lineKey(sku, quantity) {
  if (typeof sku !== 'string' || !sku.trim() || !Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error('Incomplete vendor item identity');
  }
  return JSON.stringify([sku.trim().toUpperCase(), quantity]);
}

function matchesVendorItems(members, items) {
  if (!Array.isArray(items) || items.length !== members.length) return false;
  const bundle = findBundle(members);
  const expected = members.map((row) => {
    const snap = row.payloadSnapshot;
    return lineKey(memberSku(row, bundle), Number(snap.fulfillQty ?? snap.orderItemSnapshot?.quantity ?? snap.orderItem?.quantity));
  }).sort();
  const actual = items.map(item => lineKey(item.sku, Number(item.quantity))).sort();
  return isDeepStrictEqual(actual, expected);
}

function findBundle(members) {
  const memberIds = new Set(members.map(submissionId));
  return members.map((row) => row.payloadSnapshot).find((snapshot) => {
    const ids = snapshot?.bundledSubmissionIds;
    return Array.isArray(ids) && Array.isArray(snapshot.bundledItems)
      && ids.length === members.length && snapshot.bundledItems.length === ids.length
      && new Set(ids.map(String)).size === members.length && ids.every((id) => memberIds.has(String(id)));
  });
}

function memberSku(row, bundle) {
  const snapshot = row.payloadSnapshot;
  const item = snapshot.orderItemSnapshot || snapshot.orderItem;
  let sku = snapshot.vendorCostCenter?.sku;
  if (!sku && bundle) {
    const bundled = bundle.bundledItems[bundle.bundledSubmissionIds.map(String).indexOf(submissionId(row))];
    const centerId = snapshot.vendorCostCenter?.id || snapshot.vendorCostCenter?._id;
    const bundledCenterId = bundled?.vendorCostCenter?.id || bundled?.vendorCostCenter?._id;
    const quantity = Number(snapshot.fulfillQty ?? item?.quantity);
    const bundledQuantity = Number(bundled?.fulfillQty ?? bundled?.orderItemSnapshot?.quantity ?? bundled?.orderItem?.quantity);
    if (centerId && bundledCenterId && String(centerId) === String(bundledCenterId) && quantity === bundledQuantity) {
      sku = bundled.vendorCostCenter.sku;
    }
  }
  return sku;
}

function buildBurgerprintsCosts(detail, members, externalId, reference, capturedAt, { lineIds, shareDuplicateShipping } = {}, substitution) {
  const currency = detail.currency;
  if (detail.id !== externalId || detail.reference_id !== reference || !/^[A-Z]{3}$/.test(currency ?? '')
    || !Array.isArray(detail.items) || detail.items.length !== members.length) {
    throw new Error('BurgerPrints order detail does not match submission');
  }

  if ([detail.state, detail.status, detail.fulfill_state].some((state) => /^(cancelled|canceled)$/i.test(state))) {
    throw new Error('BurgerPrints order is cancelled');
  }
  if (money(detail.extra_fee ?? 0) || money(detail.promotion_amount ?? 0)) {
    throw new Error('BurgerPrints order has unallocated price adjustments');
  }

  const lines = new Map();
  for (const item of detail.items) {
    if (item.currency !== currency) throw new Error('BurgerPrints item currency does not match order');
    const vendorBaseCostAmount = money(item.sub_amount);
    const shippingAmount = money(item.shipping_fee);
    const taxAmount = money(item.tax_amount);
    const additionalFeesAmount = money(item.add_service_fee ?? 0);
    const totalAmount = money(item.amount);
    if (vendorBaseCostAmount + shippingAmount + taxAmount + additionalFeesAmount !== totalAmount) {
      throw new Error('BurgerPrints item price components do not match total');
    }
    const cost = { vendorBaseCostAmount, baseCostAmount: vendorBaseCostAmount, shippingAmount, taxAmount,
      additionalFeesAmount, totalAmount, currency, source: 'BURGERPRINTS_ORDER_DETAIL', capturedAt };
    const skuKey = lineKey(item.sku, Number(item.quantity));
    if (lineIds && !item.id) throw new Error('Missing vendor line ID');
    const key = lineIds ? JSON.stringify([skuKey, item.id]) : skuKey;
    const matching = lines.get(key) || [];
    if (lineIds && matching.length) throw new Error('Duplicate vendor line ID');
    matching.push(cost);
    lines.set(key, matching);
  }

  const orderItemIds = members.map((row) => String(row.orderItemId)).sort();
  if (new Set(orderItemIds).size !== members.length) throw new Error('Ambiguous BurgerPrints order membership');
  const allocation = { vendorOrderId: externalId, currency, basis: 'VENDOR_ITEM_DETAIL', orderItemIds, ...substitution };
  const sharedShipping = new Map();
  for (const [key, group] of lines) {
    if (group.every(cost => isDeepStrictEqual(cost, group[0]))) continue;
    if (!shareDuplicateShipping || !group.every(cost => cost.vendorBaseCostAmount === group[0].vendorBaseCostAmount
      && cost.taxAmount === group[0].taxAmount && cost.additionalFeesAmount === group[0].additionalFeesAmount)) {
      throw new Error('Ambiguous BurgerPrints item prices');
    }
    sharedShipping.set(key, group.reduce((sum, cost) => sum + cost.shippingAmount, 0));
  }
  const bundle = findBundle(members);
  return [...members].sort((a, b) => submissionId(a).localeCompare(submissionId(b))).map((row) => {
    const snapshot = row.payloadSnapshot;
    const item = snapshot.orderItemSnapshot || snapshot.orderItem;
    const expectedCurrency = item?.price?.currency || item?.currency || snapshot.vendorCostCenter?.currency;
    if (expectedCurrency && expectedCurrency !== currency) throw new Error('BurgerPrints order currency mismatch');
    const sku = substitution?.billedSku || memberSku(row, bundle);
    const key = lineKey(sku, Number(snapshot.fulfillQty ?? item?.quantity));
    const vendorLineId = lineIds?.[submissionId(row)];
    const group = lines.get(lineIds ? JSON.stringify([key, vendorLineId]) : key);
    const cost = group?.pop();
    if (!cost) throw new Error('BurgerPrints item does not match submission');
    if (sharedShipping.has(key)) {
      const remaining = sharedShipping.get(key);
      const shippingAmount = Math.ceil(remaining / (group.length + 1));
      sharedShipping.set(key, remaining - shippingAmount);
      return { row, cost: { ...cost, shippingAmount, totalAmount: cost.totalAmount - cost.shippingAmount + shippingAmount,
        allocation: { ...allocation, basis: 'EQUAL_SHIPPING_WITHIN_SKU_QUANTITY', sku, quantity: Number(snapshot.fulfillQty ?? item?.quantity) } } };
    }
    return { row, cost: { ...cost, allocation: vendorLineId ? { ...allocation, vendorLineId } : allocation } };
  });
}

function buildBeefulCosts(detail, submission, members, capturedAt) {
  const vendorBaseCostAmount = money(detail.cost);
  const shippingAmount = money(detail.chargeShippingFee);
  if (!vendorBaseCostAmount || detail.items.length !== members.length) throw new Error('Incomplete BeeFul order costs');
  const lines = new Map();
  for (const item of detail.items) {
    const key = lineKey(item.sku, Number(item.quantity));
    const amount = item.cost == null ? null : money(item.cost);
    const group = lines.get(key) || [];
    if (group.length && group[0] !== amount) throw new Error('Ambiguous BeeFul item costs');
    group.push(amount);
    lines.set(key, group);
  }
  const bundle = findBundle(members);
  const baseCosts = members.map(row => {
    const snapshot = row.payloadSnapshot;
    const item = snapshot.orderItemSnapshot || snapshot.orderItem;
    const key = lineKey(memberSku(row, bundle), Number(snapshot.fulfillQty ?? item?.quantity));
    const amount = lines.get(key)?.pop();
    if (amount === undefined) throw new Error('BeeFul item does not match submission');
    return amount;
  });
  const hasLineCosts = baseCosts.some(amount => amount !== null);
  if (hasLineCosts && (baseCosts.includes(null) || baseCosts.reduce((sum, value) => sum + value, 0) !== vendorBaseCostAmount)) {
    throw new Error('BeeFul item costs do not match order cost');
  }
  // BeeFul reports production cost and shipping separately, both in USD.
  const shares = allocateSubmittedOrderCost(submission, members, {
    totalAmount: vendorBaseCostAmount + shippingAmount, vendorBaseCostAmount, shippingAmount, taxAmount: 0,
    additionalFeesAmount: 0, currency: 'USD', capturedAt, source: 'BEEFUL_ORDER_DETAIL',
  });
  return shares.map(({ vendorCost }, index) => {
    const base = baseCosts[index] ?? vendorCost.vendorBaseCostAmount;
    return { row: members[index], cost: { ...vendorCost, vendorBaseCostAmount: base, baseCostAmount: base,
      totalAmount: base + vendorCost.shippingAmount,
      allocation: { ...vendorCost.allocation, ...(hasLineCosts && { baseCostBasis: 'VENDOR_ITEM_DETAIL' }) },
    } };
  });
}

function buildOrderTotalCost(detail, submission, members, capturedAt) {
  const { provider, vendorExternalOrderId, payloadSnapshot } = submission;
  const merchize = provider === 'MERCHIZE';
  const reference = payloadSnapshot.vendorClientOrderId;
  let correctOrder = String(detail.order_id) === vendorExternalOrderId;
  if (merchize) {
    correctOrder = detail.matchedByCode
      ? detail._id === vendorExternalOrderId && detail.code && detail.code === submission.vendorOrderCode
        && (!detail.external_number || detail.external_number === reference) && matchesVendorItems(members, detail.items)
      : detail.external_number === reference && detail.code && (!submission.vendorOrderCode || detail.code === submission.vendorOrderCode);
  }
  if (!correctOrder || /^(cancelled|canceled|refunded)$/i.test(detail.order_status || detail.status)) {
    throw new Error('Vendor order detail does not match an active submission');
  }
  const cost = merchize ? detail.fulfillment_cost : detail;
  if (!cost) throw new Error('Vendor fulfillment cost is unavailable');

  const quantities = members.map(({ payloadSnapshot: snapshot }) =>
    Number(snapshot.fulfillQty ?? snapshot.orderItemSnapshot?.quantity ?? snapshot.orderItem?.quantity));
  const vendorQuantities = Array.isArray(detail.items) ? detail.items.map((item) => Number(item.quantity)) : [];
  const totalQuantity = (values) => values.reduce((sum, value) => sum + value, 0);
  const validQuantity = (value) => Number.isSafeInteger(value) && value > 0;
  if (!vendorQuantities.length || [...quantities, ...vendorQuantities].some((value) => !validQuantity(value))
    || totalQuantity(quantities) !== totalQuantity(vendorQuantities)) throw new Error('Vendor order quantity does not match submission');

  const currency = String(cost.currency || (merchize ? '' : 'USD')).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Vendor cost currency is unavailable');
  const totalAmount = money(cost.total);
  const vendorBaseCostAmount = money(merchize ? cost.fulfillment_cost : cost.subtotal);
  const shippingAmount = money(merchize ? cost.shipping_cost : cost.shipping_fee);
  const taxAmount = merchize ? money(cost.import_tax ?? 0) + money(cost.eu_vat ?? 0)
    : money(cost.ioss_fee ?? cost.tax ?? 0);
  return allocateSubmittedOrderCost(submission, members, { totalAmount, vendorBaseCostAmount, shippingAmount, taxAmount,
    additionalFeesAmount: totalAmount - vendorBaseCostAmount - shippingAmount - taxAmount,
    currency, capturedAt, source: `${provider}_ORDER_DETAIL` }).map((entry, index) => ({
    row: members[index], cost: entry.vendorCost,
  }));
}

function vendorIdFor(snapshot) {
  const vendor = snapshot?.vendorProduct?.vendor || snapshot?.vendorProductSnapshot?.vendor;
  return String(vendor?.id || vendor?._id || '');
}

// A reviewed facility change applies to one paid line, never to the catalog or a future order.
async function verifyBilledVariant(row, detail, billedCostCenterId) {
  const centers = await vendorPublic.listActiveVendorCostCentersByIds([row.vendorCostCenterId, billedCostCenterId]);
  const find = id => centers.find(center => String(center._id) === String(id));
  const original = find(row.vendorCostCenterId);
  const billed = find(billedCostCenterId);
  const submittedSku = row.payloadSnapshot.vendorCostCenter?.sku;
  if (!original || !billed || original === billed || !submittedSku || !billed.sku
    || !original.standardSize || !original.standardColor || !row.vendorProductId
    || original.sku !== submittedSku || original.sku === billed.sku
    || String(original.vendorId) !== vendorIdFor(row.payloadSnapshot)
    || String(original.vendorProductId) !== String(row.vendorProductId)
    || original.currency !== detail.currency
    || ['vendorId', 'vendorProductId', 'standardSize', 'standardColor', 'currency'].some(key =>
      String(original[key]) !== String(billed[key]))) {
    throw new Error('Unverified BurgerPrints billed variant');
  }
  return { submittedSku, billedSku: billed.sku, billedCostCenterId };
}

async function verifyRefundedOrder(row, previousId, credential) {
  const prior = await repository.listCostBundle({ ...row, vendorExternalOrderId: previousId });
  const old = prior[0];
  if (prior.length !== 1 || old.status !== vendorSubmissionStatuses.CANCELLED
    || previousId === row.vendorExternalOrderId || String(old.orderItemId) !== String(row.orderItemId)
    || !old.payloadSnapshot?.vendorClientOrderId || vendorIdFor(old.payloadSnapshot) !== vendorIdFor(row.payloadSnapshot)) {
    throw new Error('Unverified cancelled BurgerPrints order');
  }
  const receipt = await adapter.getAdapter(row.provider).fetchOrderDetail(previousId, { credential });
  if (receipt.id !== previousId || receipt.reference_id !== old.payloadSnapshot.vendorClientOrderId
    || !/^cancelled$/i.test(receipt.status) || !/^refunded$/i.test(receipt.payment_state)) {
    throw new Error('Original BurgerPrints charge is not confirmed refunded');
  }
}

async function syncSubmittedCosts(submission, members, options = {}) {
  const { provider, vendorExternalOrderId: externalId, payloadSnapshot: snapshot } = submission;
  const reference = snapshot?.vendorClientOrderId;
  const vendorId = vendorIdFor(snapshot);
  const memberIds = new Set(members.map(submissionId));
  const owner = members.find((row) => {
    const expectedIds = new Set([submissionId(row), ...(row.payloadSnapshot?.bundledSubmissionIds || []).map(String)]);
    return expectedIds.size === members.length && [...expectedIds].every((id) => memberIds.has(id));
  });
  const legacyMango = options.reconcileMango && provider === 'MANGOTEE' && !owner;
  if (!vendorId || (!owner && !legacyMango) || !memberIds.has(submissionId(submission)) || members.some((row) => (
    row.status !== vendorSubmissionStatuses.SUBMITTED || vendorIdFor(row.payloadSnapshot) !== vendorId
    || (provider !== 'MANGOTEE' && row.payloadSnapshot?.vendorClientOrderId !== reference)
  ))) throw new Error('Vendor cost bundle needs reconciliation');

  const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, provider, {
    refreshIfExpiring: !options.preview,
  });
  const detail = await adapter.getAdapter(provider).fetchOrderDetail(externalId, {
    credential, reference, vendorOrderCode: submission.vendorOrderCode || owner?.vendorOrderCode,
    ...(provider === 'MERCHIZE' && submission.vendorOrderCode && { allowCodeLookup: true }),
    ...(options.allowPendingCost && { allowPendingCost: true }),
  });
  if (detail.pendingCost) {
    if (provider === 'TWINKLPRINT' && !options.preview) {
      if (detail.status === 'New' && !matchesVendorItems(members, detail.items)) {
        throw new Error('Unverified vendor order membership');
      }
      await repository.recordTwinklprintReadback(members, detail.status, detail.awaitingPaymentAmount);
    }
    return [];
  }
  const now = new Date();
  if (legacyMango || provider === 'TWINKLPRINT') {
    if (!matchesVendorItems(members, detail.items) || (legacyMango && detail.payment_status !== 'paid')) {
      throw new Error('Unverified vendor order membership');
    }
  }
  let substitution;
  if (options.billedCostCenterId || (provider === 'BURGERPRINTS' && options.cancelledVendorOrderId)) {
    if (provider !== 'BURGERPRINTS' || members.length !== 1 || !/^paid$/i.test(detail.payment_state)) {
      throw new Error('Expected one paid BurgerPrints order item');
    }
    if (options.billedCostCenterId) substitution = await verifyBilledVariant(members[0], detail, options.billedCostCenterId);
    if (options.cancelledVendorOrderId) await verifyRefundedOrder(members[0], options.cancelledVendorOrderId, credential);
  }
  const costs = provider === 'BURGERPRINTS' ? buildBurgerprintsCosts(detail, members, externalId, reference, now, options, substitution)
    : provider === 'BEEFUL' ? buildBeefulCosts(detail, submission, members, now)
      : buildOrderTotalCost(detail, submission, members, now);
  const fields = ['totalAmount', 'vendorBaseCostAmount', 'shippingAmount', 'taxAmount', 'currency'];
  for (const entry of costs) {
    const { row, cost } = entry;
    if (provider === 'MERCHIZE' && detail.matchedByCode) cost.allocation.matchedByCode = true;
    if (options.cancelledVendorOrderId) cost.allocation = { ...cost.allocation, replacesVendorOrderId: options.cancelledVendorOrderId };
    if (row.vendorCost?.totalAmount == null || fields.every(key => (row.vendorCost[key] ?? null) === (cost[key] ?? null))) continue;
    const previous = row.submittedResponse?.data;
    if (!legacyMango || row.vendorCost.source !== 'MANGOTEE_ORDER_RESPONSE' || !previous?.order_id
      || previous.order_id === externalId || money(previous.total) !== row.vendorCost.totalAmount) {
      throw new Error('Vendor detail conflicts with a previously synced item cost');
    }
    const cancelled = await adapter.getAdapter(provider).fetchOrderDetail(previous.order_id, { credential });
    if (cancelled.order_id !== previous.order_id || cancelled.id !== previous.id
      || !/^cancelled$/i.test(cancelled.status) || cancelled.payment_status !== 'pending') {
      throw new Error('Original MangoTee charge is not confirmed cancelled and unpaid');
    }
    entry.previousCost = row.vendorCost;
    cost.allocation = { ...cost.allocation, replacesVendorOrderId: previous.order_id, previousTotalAmount: row.vendorCost.totalAmount };
  }
  if (options.preview) return costs;
  for (const { row, cost, previousCost } of costs) {
    if (row.vendorCost?.totalAmount != null && !previousCost) continue;
    const saved = await persistSubmittedVendorCost({
      submissionId: submissionId(row),
      orderItemId: String(row.orderItemId),
      provider,
      vendorExternalOrderId: externalId,
      vendorCost: cost,
      ...(previousCost && { previousCost }),
      ...(options.cancelledVendorOrderId && { cancelledVendorOrderId: options.cancelledVendorOrderId }),
    });
    if (saved === null) throw new Error('Submission changed during cost reconciliation');
  }
  return costs;
}

async function reconcileSubmittedCosts(id, options = {}) {
  const submission = await repository.findById(id);
  if (!submission || !canCheckCost(submission)) throw new Error('Submission is not eligible for vendor cost reconciliation');
  return syncSubmittedCosts(submission, await repository.listCostBundle(submission), { ...options, allowPendingCost: false });
}

function persistSubmittedVendorCost(source) {
  return financePublic.updateActualVendorCost(source.orderItemId, source.vendorCost, {
    ...(source.cancelledVendorOrderId && { replacesVendorOrderId: source.cancelledVendorOrderId }),
    ...(source.previousCost && { previousCost: source.previousCost }),
    ...(source.authContext && { authContext: source.authContext }),
    persistSource: (session) => repository.saveSubmittedVendorCost(source, session),
  });
}

function canCheckCost(row) {
  return detailProviders.has(row.provider) && row.status === vendorSubmissionStatuses.SUBMITTED
    && row.vendorExternalOrderId && !/^ASAMPLE/i.test(row.vendorExternalOrderId)
    && (row.provider !== 'TWINKLPRINT' || !twinklprintTerminalCostStatus.test(row.submittedResponse?.status))
    && (row.provider === 'MANGOTEE' || row.payloadSnapshot?.vendorClientOrderId);
}

async function trySyncSubmittedCosts(submission) {
  if (!canCheckCost(submission)) return false;
  try {
    const members = await repository.listCostBundle(submission) || [];
    if (!members.some(row => submissionId(row) === submissionId(submission))
      || !members.some(row => canCheckCost(row) && row.vendorCost?.totalAmount == null)) return false;
    // Keep the same retry anchor when one member's cost is saved before another's.
    const anchor = members.filter(canCheckCost).reduce((first, row) =>
      submissionId(row) < submissionId(first) ? row : first);
    const checkedAt = new Date();
    if (anchor.vendorCostNextCheckAt > checkedAt) return false;
    const retryIndex = Math.min(anchor.vendorCostAttempts || 0, retryDelaysMinutes.length - 1);
    const nextCheckAt = new Date(checkedAt.getTime() + retryDelaysMinutes[retryIndex] * 60000);
    const pending = await repository.recordVendorCostCheck(submissionId(anchor), {
      provider: anchor.provider, vendorExternalOrderId: anchor.vendorExternalOrderId,
      previousCheckedAt: anchor.vendorCostCheckedAt ?? null, checkedAt, nextCheckAt,
    });
    if (!pending) return false;
    await syncSubmittedCosts(pending, members, { allowPendingCost: true });
    return true;
  } catch (error) {
    logger.warn('vendor_order_cost_sync_failed', { provider: submission.provider, submissionId: submissionId(submission),
      error });
    return false;
  }
}

async function retryPendingCosts() {
  const now = new Date();
  const rows = await repository.listPendingVendorCosts(5, now, new Date(now.getTime() - legacyRetryDelayMs));
  for (const row of rows) await trySyncSubmittedCosts(row);
}

module.exports = { matchesVendorItems, persistSubmittedVendorCost, reconcileSubmittedCosts, trySyncSubmittedCosts, retryPendingCosts };
