const { isDeepStrictEqual } = require('node:util');
const financePublic = require('../../finance/public');
const vendorPublic = require('../../vendor/public');
const logger = require('../../../shared/utils/logger');
const repository = require('../repositories/vendorSubmission.repository');
const { vendorSubmissionStatuses } = require('../constants/vendorSubmission.constants');
const adapter = require('./submitAdapters/registry');

const provider = 'BURGERPRINTS';
const source = 'BURGERPRINTS_ORDER_DETAIL';
const retryDelayMs = 5 * 60 * 1000;

function submissionId(row) {
  return String(row._id || row.id);
}

function money(value) {
  const text = String(value ?? '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Incomplete BurgerPrints item price');
  const amount = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(amount)) throw new Error('Invalid BurgerPrints item price');
  return amount;
}

function lineKey(sku, quantity) {
  if (typeof sku !== 'string' || !sku.trim() || !Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error('Incomplete BurgerPrints item identity');
  }
  return JSON.stringify([sku.trim().toUpperCase(), quantity]);
}

function buildCosts(detail, members, externalId, reference, capturedAt) {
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
      additionalFeesAmount, totalAmount, currency, source, capturedAt };
    const key = lineKey(item.sku, Number(item.quantity));
    const matching = lines.get(key) || [];
    if (matching.length && !isDeepStrictEqual(matching[0], cost)) throw new Error('Ambiguous BurgerPrints item prices');
    matching.push(cost);
    lines.set(key, matching);
  }

  const orderItemIds = members.map((row) => String(row.orderItemId)).sort();
  if (new Set(orderItemIds).size !== members.length) throw new Error('Ambiguous BurgerPrints order membership');
  const allocation = { vendorOrderId: externalId, currency, basis: 'VENDOR_ITEM_DETAIL', orderItemIds };
  return members.map((row) => {
    const snapshot = row.payloadSnapshot;
    const item = snapshot.orderItemSnapshot || snapshot.orderItem;
    const expectedCurrency = item?.price?.currency || item?.currency || snapshot.vendorCostCenter?.currency;
    if (expectedCurrency && expectedCurrency !== currency) throw new Error('BurgerPrints order currency mismatch');
    const key = lineKey(snapshot.vendorCostCenter?.sku, Number(snapshot.fulfillQty ?? item?.quantity));
    const cost = lines.get(key)?.pop();
    if (!cost) throw new Error('BurgerPrints item does not match submission');
    return { row, cost: { ...cost, allocation } };
  });
}

async function syncSubmittedCosts(submission) {
  const { vendorExternalOrderId: externalId, payloadSnapshot: snapshot } = submission;
  const reference = snapshot.vendorClientOrderId;
  const vendor = snapshot.vendorProduct?.vendor || snapshot.vendorProductSnapshot?.vendor;
  const vendorId = String(vendor?.id || vendor?._id || '');
  const expectedIds = new Set([submissionId(submission), ...(snapshot.bundledSubmissionIds || []).map(String)]);
  const members = await repository.listCostBundle(submission) || [];
  if (!vendorId || members.length !== expectedIds.size || members.some((row) => (
    !expectedIds.has(submissionId(row)) || row.status !== vendorSubmissionStatuses.SUBMITTED
    || row.payloadSnapshot?.vendorClientOrderId !== reference
  ))) throw new Error('BurgerPrints cost bundle needs reconciliation');

  const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, provider);
  const detail = await adapter.getAdapter(provider).fetchOrderDetail(externalId, { credential });
  const costs = buildCosts(detail, members, externalId, reference, new Date());
  for (const { row, cost } of costs) {
    if (row.vendorCost?.totalAmount != null) continue;
    const updated = await financePublic.updateActualVendorCost(String(row.orderItemId), cost);
    if (!updated) throw new Error('BurgerPrints order item is unavailable in Finance');
    await repository.transitionStatus(submissionId(row), [vendorSubmissionStatuses.SUBMITTED], { vendorCost: cost });
  }
}

async function trySyncSubmittedCosts(submission) {
  if (submission.provider !== provider || submission.status !== vendorSubmissionStatuses.SUBMITTED
    || !submission.vendorExternalOrderId || /^ASAMPLE/i.test(submission.vendorExternalOrderId)
    || !submission.payloadSnapshot?.vendorClientOrderId || submission.vendorCost?.totalAmount != null) return false;
  try {
    const pending = await repository.transitionStatus(submissionId(submission), [vendorSubmissionStatuses.SUBMITTED], {
      vendorCostCheckedAt: new Date(),
    });
    if (!pending || pending.vendorCost?.totalAmount != null) return false;
    await syncSubmittedCosts(pending);
    return true;
  } catch (error) {
    logger.warn('burgerprints_order_cost_sync_failed', { submissionId: submissionId(submission), error: error.message });
    return false;
  }
}

async function retryPendingCosts() {
  const rows = await repository.listBurgerprintsPendingCosts(5, new Date(Date.now() - retryDelayMs));
  for (const row of rows) await trySyncSubmittedCosts(row);
}

module.exports = { trySyncSubmittedCosts, retryPendingCosts };
