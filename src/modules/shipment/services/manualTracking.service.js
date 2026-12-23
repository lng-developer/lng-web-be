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

function samePackage(entries) {
  const { shipment: first, submission } = entries[0];
  if (!first.orderId || !first.externalOrderId || !submission?.vendorId) return false;
  const fields = ['orderId', 'shopId', 'externalOrderId', 'provider', 'vendorExternalOrderId',
    'status', 'trackingNumber', 'carrier', 'vendorShipMethod', 'vendorShipDate', 'marketplaceConfirmationStatus'];
  return new Set(entries.map(entry => String(entry.shipment.orderItemId))).size === entries.length
    && entries.every(entry => entry.submission.vendorId === submission.vendorId
      && fields.every(key => String(entry.shipment[key] ?? '') === String(first[key] ?? '')));
}

function canReplace(shipment) {
  return shipment.status === 'SHIPPED' && shipment.trackingNumber?.trim()
    && (shipment.provider === 'MANUAL' || shipment.awaitingVendorTracking)
    && ['PENDING', 'FAILED', 'CONFIRMED'].includes(shipment.marketplaceConfirmationStatus || 'PENDING');
}

async function preview({ rows, shopIds, sellerOrderItemIds, replaceExisting }, context) {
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
    candidates.push({ shipment, submission: source, dto: toManualCandidateDto(shipment, canRead ? source : null) });
  }
  const replacements = [];
  const seen = new Map();
  const items = rows.map(row => {
    if (!row.externalOrderId && !row.vendorExternalOrderId) return { issue: 'MISSING_ORDER', candidates: [] };
    const found = candidates.filter(({ shipment }) => matches(row, shipment));
    const item = { issue: null, candidates: found.map(entry => entry.dto) };
    if (!found.length) item.issue = 'NOT_FOUND';
    else if (shipments.filter(s => matches(row, s)).length !== found.length) item.issue = 'LOCKED';
    else if (found.length > 1 && (!row.externalOrderId || !samePackage(found))) item.issue = 'AMBIGUOUS';
    else {
      const { shipment } = found[0];
      const replacing = replaceExisting && found.every(entry => canReplace(entry.shipment));
      if (found.length > 1) item.grouped = true;
      if (!replacing && (isLocked(shipment) || shipment.status === 'SHIPPED')) item.issue = 'LOCKED';
      else if (!replacing && shipment.trackingNumber) item.issue = 'ALREADY_TRACKED';
      else if (replacing && !row.shipDate) item.issue = 'INVALID_DATE';
      else {
        const { issue, patch } = normalizeManualTracking(row, orderedAt.get(String(shipment.orderId)));
        item.issue = issue || null;
        if (replacing && patch) {
          if (patch.trackingNumber.toUpperCase() === shipment.trackingNumber.trim().toUpperCase()) {
            item.issue = 'ALREADY_TRACKED';
          } else {
            item.replace = true;
            replacements.push({ item, shipment, trackingNumber: patch.trackingNumber });
            if (shipment.marketplaceConfirmationStatus === 'CONFIRMED') item.reopenConfirmed = true;
          }
        }
        for (const { dto } of found) {
          if (seen.has(dto.id)) {
            seen.get(dto.id).issue = 'DUPLICATE';
            item.issue = 'DUPLICATE';
          } else seen.set(dto.id, item);
        }
      }
    }
    return item;
  });
  if (replacements.length) {
    const owners = await repository.findTrackingOwners(
      [...new Set(replacements.map(x => String(x.shipment.shopId)))],
      [...new Set(replacements.map(x => x.trackingNumber))], sellerOrderItemIds,
    );
    for (const { item, shipment, trackingNumber } of replacements) {
      if (owners.some(owner => owner.trackingNumber === trackingNumber
        && String(owner.shopId) === String(shipment.shopId) && String(owner.orderId) !== String(shipment.orderId))) {
        item.trackingInUse = true;
      }
    }
  }
  return { items };
}

module.exports = { normalizeManualTracking, isLocked, matchesSubmission, samePackage, canReplace, preview };
