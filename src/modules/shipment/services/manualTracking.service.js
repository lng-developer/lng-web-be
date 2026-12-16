const auth = require('../../auth/public');
const order = require('../../order/public');
const submissions = require('../../vendorSubmission/public');
const repository = require('../repositories/shipment.repository');
const { toManualCandidateDto } = require('../dtos/shipment.dto');
const { amazonShipDate, normalizeForAmazon } = require('./amazonCarrierNormalization.service');
const { SUPPORTED_TRACKING_PROVIDERS } = require('../constants/shipment.constants');
const { deriveTrackingIdentity } = require('./shipmentIdentity.service');
const errorCodes = require('../../../shared/constants/errorCodes');

function normalizeManualTracking(row, orderedAt) {
  const trackingNumber = (row.trackingNumber || '').trim();
  const normalized = normalizeForAmazon({ ...row, trackingNumber });
  if (!normalized.trackingNumber || normalized.trackingCarrierMismatch || normalized.trackingMethodMismatch) {
    return { issue: 'INVALID_TRACKING' };
  }
  if (!row.carrier || !row.vendorShipMethod || !normalized.shipMethod || normalized.carrierMethodMismatch
    || normalized.carrierCode?.toLowerCase() !== row.carrier.toLowerCase()) {
    return { issue: 'INVALID_SERVICE' };
  }
  const day = row.shipDate || null;
  if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !amazonShipDate(day)
    || (orderedAt && day < amazonShipDate(orderedAt)))) return { issue: 'INVALID_DATE' };
  // Preserve the calendar date separately so the marketplace doesn't shift it into the previous Pacific day.
  const date = day ? new Date(day) : null;
  return { patch: {
    trackingNumber: normalized.trackingNumber, carrier: normalized.carrierCode, vendorShipMethod: normalized.shipMethod,
    vendorShipDate: day, reportedShippedAt: date, shippedAt: date,
    status: day ? 'SHIPPED' : 'TRACKING_PENDING',
  } };
}

function isLocked(shipment) {
  return !['TRACKING_PENDING', 'SHIPPED'].includes(shipment.status)
    || !['PENDING', 'FAILED'].includes(shipment.marketplaceConfirmationStatus || 'PENDING');
}

function matchesSubmission(shipment, source) {
  if (source?.status !== 'SUBMITTED' || source.provider !== shipment.provider
    || source.id !== String(shipment.vendorSubmissionId) || source.shopId !== String(shipment.shopId)
    || source.orderItemId !== String(shipment.orderItemId)) return false;
  if (shipment.provider === 'MANUAL') return true;
  if (!SUPPORTED_TRACKING_PROVIDERS.includes(source.provider) || !source.vendorExternalOrderId?.trim()
    || source.orderId !== String(shipment.orderId)) return false;
  const quantity = Number(source.payloadSnapshot?.fulfillQty);
  if (source.provider === 'BURGERPRINTS' && (!Number.isSafeInteger(quantity) || quantity < 1)) return false;
  try {
    return deriveTrackingIdentity(source).vendorExternalOrderId === shipment.vendorExternalOrderId;
  } catch (error) {
    if (error.code === errorCodes.VALIDATION_ERROR) return false;
    throw error;
  }
}

function matches(row, shipment) {
  return (!row.shipmentId || row.shipmentId === String(shipment._id))
    && (!row.externalOrderId || row.externalOrderId === shipment.externalOrderId)
    && (!row.vendorExternalOrderId || row.vendorExternalOrderId === shipment.vendorExternalOrderId);
}

async function preview({ rows, shopIds, sellerOrderItemIds }, context) {
  const shipments = await repository.findManualCandidates({ rows, shopIds, sellerOrderItemIds });
  // Never allocate from a truncated result, even if the first page has only one match.
  if (shipments.length > 500) return { items: rows.map(() => ({ issue: 'TOO_MANY_MATCHES', candidates: [] })) };
  const ids = [...new Set(shipments.map(item => String(item.vendorSubmissionId)))];
  const orderIds = rows.some(row => row.shipDate) ? [...new Set(shipments.map(item => String(item.orderId)))] : [];
  const [details, orders] = await Promise.all([
    ids.length ? submissions.listManualTrackingDetails(ids) : [],
    orderIds.length ? order.findOrdersByIds(orderIds, { select: 'orderedAt' }) : [],
  ]);
  const orderedAt = new Map(orders.map(item => [String(item._id), item.orderedAt]));
  const byId = new Map(details.map(item => [item.id, item]));
  const candidates = [];
  for (const shipment of shipments) {
    const source = byId.get(String(shipment.vendorSubmissionId));
    if (!matchesSubmission(shipment, source)) continue;
    const canRead = context.permissions?.includes('VENDOR_SUBMISSIONS:READ') || auth.canAccessScope(
      context, 'VENDOR_SUBMISSIONS:READ', { scopeType: 'shop', scopeId: source.shopId },
    );
    candidates.push({ shipment, dto: toManualCandidateDto(shipment, canRead ? source : null) });
  }
  const seen = new Map();
  const items = rows.map(row => {
    if (!row.externalOrderId && !row.vendorExternalOrderId) return { issue: 'MISSING_ORDER', candidates: [] };
    const found = candidates.filter(({ shipment }) => matches(row, shipment));
    const item = { issue: null, candidates: found.map(entry => entry.dto) };
    if (!found.length) item.issue = 'NOT_FOUND';
    else if (found.length > 1) item.issue = 'AMBIGUOUS';
    else {
      const { shipment, dto } = found[0];
      if (isLocked(shipment) || shipment.status === 'SHIPPED') item.issue = 'LOCKED';
      else if (shipment.trackingNumber) item.issue = 'ALREADY_TRACKED';
      else if (seen.has(dto.id)) {
        seen.get(dto.id).issue = 'DUPLICATE';
        item.issue = 'DUPLICATE';
      } else {
        seen.set(dto.id, item);
        item.issue = normalizeManualTracking(row, orderedAt.get(String(shipment.orderId))).issue || null;
      }
    }
    return item;
  });
  return { items };
}

module.exports = { normalizeManualTracking, isLocked, matchesSubmission, preview };
