const { isDeepStrictEqual } = require('node:util');
const financePublic = require('../../finance/public');
const vendorPublic = require('../../vendor/public');
const logger = require('../../../shared/utils/logger');
const repository = require('../repositories/vendorSubmission.repository');
const { vendorSubmissionStatuses } = require('../constants/vendorSubmission.constants');
const adapter = require('./submitAdapters/registry');
const { allocateSubmittedOrderCost } = require('./vendorCostAllocation.service');

const detailProviders = new Set(['BURGERPRINTS', 'MANGOTEE', 'MERCHIZE']);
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
    throw new Error('Incomplete BurgerPrints item identity');
  }
  return JSON.stringify([sku.trim().toUpperCase(), quantity]);
}

function buildBurgerprintsCosts(detail, members, externalId, reference, capturedAt) {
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
    const key = lineKey(item.sku, Number(item.quantity));
    const matching = lines.get(key) || [];
    if (matching.length && !isDeepStrictEqual(matching[0], cost)) throw new Error('Ambiguous BurgerPrints item prices');
    matching.push(cost);
    lines.set(key, matching);
  }

  const orderItemIds = members.map((row) => String(row.orderItemId)).sort();
  if (new Set(orderItemIds).size !== members.length) throw new Error('Ambiguous BurgerPrints order membership');
  const allocation = { vendorOrderId: externalId, currency, basis: 'VENDOR_ITEM_DETAIL', orderItemIds };
  const memberIds = new Set(members.map(submissionId));
  const bundle = members.map((row) => row.payloadSnapshot).find((snapshot) => {
    const ids = snapshot?.bundledSubmissionIds;
    return Array.isArray(ids) && Array.isArray(snapshot.bundledItems)
      && ids.length === members.length && snapshot.bundledItems.length === ids.length
      && new Set(ids.map(String)).size === members.length && ids.every((id) => memberIds.has(String(id)));
  });
  return members.map((row) => {
    const snapshot = row.payloadSnapshot;
    const item = snapshot.orderItemSnapshot || snapshot.orderItem;
    const expectedCurrency = item?.price?.currency || item?.currency || snapshot.vendorCostCenter?.currency;
    if (expectedCurrency && expectedCurrency !== currency) throw new Error('BurgerPrints order currency mismatch');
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
    const key = lineKey(sku, Number(snapshot.fulfillQty ?? item?.quantity));
    const cost = lines.get(key)?.pop();
    if (!cost) throw new Error('BurgerPrints item does not match submission');
    return { row, cost: { ...cost, allocation } };
  });
}

function buildOrderTotalCost(detail, submission, members, capturedAt) {
  const { provider, vendorExternalOrderId, payloadSnapshot } = submission;
  const merchize = provider === 'MERCHIZE';
  const correctOrder = merchize
    ? detail.external_number === payloadSnapshot.vendorClientOrderId && detail.code
      && (!submission.vendorOrderCode || detail.code === submission.vendorOrderCode)
    : String(detail.order_id) === vendorExternalOrderId;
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

async function syncSubmittedCosts(submission, members) {
  const { provider, vendorExternalOrderId: externalId, payloadSnapshot: snapshot } = submission;
  const reference = snapshot?.vendorClientOrderId;
  const vendorId = vendorIdFor(snapshot);
  const memberIds = new Set(members.map(submissionId));
  const owner = members.find((row) => {
    const expectedIds = new Set([submissionId(row), ...(row.payloadSnapshot?.bundledSubmissionIds || []).map(String)]);
    return expectedIds.size === members.length && [...expectedIds].every((id) => memberIds.has(id));
  });
  if (!vendorId || !owner || !memberIds.has(submissionId(submission)) || members.some((row) => (
    row.status !== vendorSubmissionStatuses.SUBMITTED || vendorIdFor(row.payloadSnapshot) !== vendorId
    || (provider !== 'MANGOTEE' && row.payloadSnapshot?.vendorClientOrderId !== reference)
  ))) throw new Error('Vendor cost bundle needs reconciliation');

  const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, provider);
  const detail = await adapter.getAdapter(provider).fetchOrderDetail(externalId, {
    credential, reference, vendorOrderCode: submission.vendorOrderCode || owner.vendorOrderCode,
  });
  const now = new Date();
  const costs = provider === 'BURGERPRINTS' ? buildBurgerprintsCosts(detail, members, externalId, reference, now)
    : buildOrderTotalCost(detail, submission, members, now);
  const fields = ['totalAmount', 'vendorBaseCostAmount', 'shippingAmount', 'taxAmount', 'currency'];
  if (costs.some(({ row, cost }) => row.vendorCost?.totalAmount != null
    && fields.some((key) => (row.vendorCost[key] ?? null) !== (cost[key] ?? null)))) {
    throw new Error('Vendor detail conflicts with a previously synced item cost');
  }
  for (const { row, cost } of costs) {
    if (row.vendorCost?.totalAmount != null) continue;
    await persistSubmittedVendorCost({
      submissionId: submissionId(row),
      orderItemId: String(row.orderItemId),
      provider,
      vendorExternalOrderId: externalId,
      vendorCost: cost,
    });
  }
}

function persistSubmittedVendorCost(source) {
  return financePublic.updateActualVendorCost(source.orderItemId, source.vendorCost, {
    persistSource: (session) => repository.saveSubmittedVendorCost(source, session),
  });
}

function canCheckCost(row) {
  return detailProviders.has(row.provider) && row.status === vendorSubmissionStatuses.SUBMITTED
    && row.vendorExternalOrderId && !/^ASAMPLE/i.test(row.vendorExternalOrderId)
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
    await syncSubmittedCosts(pending, members);
    return true;
  } catch (error) {
    logger.warn('vendor_order_cost_sync_failed', { provider: submission.provider, submissionId: submissionId(submission),
      error: error.message });
    return false;
  }
}

async function retryPendingCosts() {
  const now = new Date();
  const rows = await repository.listPendingVendorCosts(5, now, new Date(now.getTime() - legacyRetryDelayMs));
  for (const row of rows) await trySyncSubmittedCosts(row);
}

module.exports = { persistSubmittedVendorCost, trySyncSubmittedCosts, retryPendingCosts };
