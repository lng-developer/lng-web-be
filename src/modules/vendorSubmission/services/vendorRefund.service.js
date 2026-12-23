const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const repository = require('../repositories/vendorSubmission.repository');
const { persistSubmittedVendorCost } = require('./vendorOrderCost.service');

const conflict = message => new AppError(message, httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
function normalizeVendorOrderStatus(value) {
  const status = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (['CANCEL', 'CANCELLED', 'CANCELED', 'CANCELLED_PRODUCTION', 'CANCELED_PRODUCTION', 'CANCEL_ORDER'].includes(status)) {
    return 'CANCELLED';
  }
  return status;
}

async function reviewVendorRefund(submissionId, tracking, adjustment, auth) {
  const row = await repository.findById(submissionId);
  if (!row || row.status !== 'SUBMITTED' || !row.vendorExternalOrderId) {
    throw conflict('No submitted vendor order for this item');
  }
  if (tracking.provider !== row.provider || tracking.vendorExternalOrderId !== row.vendorExternalOrderId) {
    throw conflict('Vendor identity changed');
  }
  const cost = row.vendorCost;
  const orderItemId = String(row.orderItemId);
  const history = cost?.allocation?.cancellationRefundHistory || [];
  const prior = history.at(-1);
  const originalAmount = prior?.originalAmount ?? cost?.totalAmount;
  const revision = cost?.capturedAt?.toISOString?.() || null;
  const vendorStatus = normalizeVendorOrderStatus(tracking.vendorOrderStatus);
  const hasSingleItemCost = !!revision && Number.isSafeInteger(originalAmount) && originalAmount >= 0 && !!cost?.currency &&
    cost.allocation?.vendorOrderId === row.vendorExternalOrderId &&
    cost.allocation?.orderItemIds?.length === 1 &&
    String(cost.allocation.orderItemIds[0]) === orderItemId;
  const canAdjust = ['CANCELLED', 'REFUNDED'].includes(vendorStatus) && hasSingleItemCost &&
    (await repository.listCostBundle(row)).length === 1;
  const result = {
    provider: row.provider,
    vendorStatus,
    trackingStatus: String(tracking.rawStatus || ''),
    originalAmount: originalAmount ?? null,
    currency: cost?.currency || null,
    refundAmount: prior?.refundAmount ?? null,
    confirmed: prior?.confirmed ?? false,
    revision,
    canAdjust,
  };
  if (!adjustment) return result;
  if (!canAdjust || adjustment.revision !== revision ||
    !Number.isSafeInteger(adjustment.refundAmount) || adjustment.refundAmount < 0 ||
    adjustment.refundAmount > originalAmount) throw conflict('Vendor status or charge changed. Refresh before saving.');
  const net = originalAmount - adjustment.refundAmount;
  const entry = {
    originalAmount, refundAmount: adjustment.refundAmount, confirmed: adjustment.confirmed,
    vendorStatus: result.vendorStatus, reason: adjustment.reason, actorId: auth.accountId || null, adjustedAt: new Date(),
  };
  const next = {
    ...cost,
    vendorBaseCostAmount: null,
    baseCostAmount: null,
    shippingAmount: null,
    taxAmount: null,
    additionalFeesAmount: null,
    totalAmount: net,
    source: 'MANUAL_VENDOR_REFUND',
    capturedAt: entry.adjustedAt,
    allocation: { ...cost.allocation, totalAmount: net, cancellationRefundHistory: [...history, entry] },
  };
  const saved = await persistSubmittedVendorCost({
    submissionId, orderItemId, provider: row.provider,
    vendorExternalOrderId: row.vendorExternalOrderId, previousCost: cost, vendorCost: next, authContext: auth,
  });
  if (!saved) throw conflict('Vendor charge changed. Refresh before saving.');
  return { ...result, refundAmount: entry.refundAmount, confirmed: entry.confirmed, revision: entry.adjustedAt.toISOString() };
}

module.exports = { reviewVendorRefund };
