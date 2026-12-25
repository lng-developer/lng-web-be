const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const authPublic = require('../../auth/public');
const auditPublic = require('../../audit/public');
const crypto = require('crypto');
const notificationPublic = require('../../notification/public');
const orderPublic = require('../../order/public');
const vendorPublic = require('../../vendor/public');
const vendorSubmissionPublic = require('../../vendorSubmission/public');
const {
  shipmentPermissions,
  shipmentStatuses,
  MANUAL_TRACKING_ALLOCATION_REQUIRED,
  SUPPORTED_TRACKING_PROVIDERS,
} = require('../constants/shipment.constants');
const repository = require('../repositories/shipment.repository');
const manualTracking = require('./manualTracking.service');
const { getTrackingAdapter } = require('./vendorTrackingAdapterRegistry.service');
const { normalizeShipmentStatus, dispatchObservation } = require('./vendorTrackingNormalizer.service');
const { amazonShipDate, normalizeForAmazon, validTrackingNumber, resolveVendorTrackingNumber } = require('./amazonCarrierNormalization.service');
const {
  assertMatchingTrackingIdentity,
  deriveTrackingIdentity,
} = require('./shipmentIdentity.service');
const {
  toPaginatedResponse,
  toShipmentDto,
  toShipmentSummaryDto,
} = require('../dtos/shipment.dto');

const config = require('../../../config');
const { clientGuardKey, withClientGuard } = require('./vendorTrackingGuard.service');

const SHOP_SCOPE_TYPE = 'shop';

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

function conflict(message, details) {
  return appError(message, httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, details);
}

function validationError(message, details) {
  return appError(message, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

const statusTransitions = Object.freeze({
  [shipmentStatuses.TRACKING_PENDING]: new Set([
    shipmentStatuses.SHIPPED,
    shipmentStatuses.CANCELLED,
  ]),
  [shipmentStatuses.SHIPPED]: new Set([
    shipmentStatuses.DELIVERED,
    shipmentStatuses.EXCEPTION,
    shipmentStatuses.RETURNED,
    shipmentStatuses.CANCELLED,
  ]),
  [shipmentStatuses.EXCEPTION]: new Set([
    shipmentStatuses.RETURNED,
    shipmentStatuses.CANCELLED,
  ]),
});

const terminalShipmentStatuses = new Set([
  shipmentStatuses.DELIVERED,
  shipmentStatuses.RETURNED,
  shipmentStatuses.CANCELLED,
]);

function asDateOrNull(value) {
  if (!value) return null;
  return value instanceof Date ? value : new Date(value);
}

function hasPermission(authContext = {}, permission) {
  const match = (list = []) => list.includes(permission) || (
    permission === shipmentPermissions.READ && list.includes(shipmentPermissions.WRITE)
  );
  if (match(authContext.permissions)) return true;
  if (authContext.actionRbac) {
    return (authContext.scopes || []).some(
      (scope) => ['own', 'team', 'department'].includes(scope.scopeType) && match(scope.permissions),
    );
  }
  return false;
}

function assertCanAccessShop(shopId, permission, authContext) {
  if (!authContext || authContext.system || hasPermission(authContext, permission)) return;
  if (!authPublic.canAccessScope(authContext, permission, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId })) {
    throw forbidden();
  }
}

function scopedShopIds(authContext = {}, permission) {
  return [...new Set((authContext.scopes || [])
    .filter((scope) => (
      scope.scopeType === SHOP_SCOPE_TYPE
      && scope.scopeId
      && (scope.permissions || []).includes(permission)
    ))
    .map((scope) => String(scope.scopeId)))];
}

async function assertCanReadShipment(shipment, authContext) {
  const ids = await orderPublic.personalSellerItemIds?.(authContext, shipmentPermissions.READ);
  if (ids !== undefined) {
    if (!ids.map(String).includes(String(shipment.orderItemId))) throw forbidden();
    return;
  }
  assertCanAccessShop(shipment.shopId, shipmentPermissions.READ, authContext);
}

async function scopedReadQuery(query = {}, authContext = {}) {
  const sellerOrderItemIds = await orderPublic.personalSellerItemIds?.(authContext, shipmentPermissions.READ);
  if (sellerOrderItemIds !== undefined) return { ...query, sellerOrderItemIds };
  if (authContext?.system) return query;
  if (query.shopId) {
    assertCanAccessShop(query.shopId, shipmentPermissions.READ, authContext);
    return query;
  }
  if (hasPermission(authContext, shipmentPermissions.READ)) return query;
  const shopIds = scopedShopIds(authContext, shipmentPermissions.READ);
  return shopIds.length ? { ...query, shopIds } : null;
}

function isDuplicateKey(error) {
  return error && error.code === 11000;
}

function auditSource(authContext = {}) {
  if (authContext.import) return 'IMPORT';
  if (authContext.worker) return 'WORKER';
  if (['HTTP', 'WORKER', 'SYSTEM', 'IMPORT'].includes(authContext.source)) return authContext.source;
  if (authContext.system) return 'SYSTEM';
  return 'HTTP';
}

function auditActor(authContext = {}) {
  const internal = authContext.system || authContext.worker || authContext.import;
  return {
    actorType: internal ? 'SYSTEM' : (authContext.accountId ? 'ACCOUNT' : 'SYSTEM'),
    actorAccountId: internal ? null : (authContext.accountId || null),
  };
}

function auditMutationIdentity(entity = {}, authContext = {}) {
  const persistedTimestamp = entity.updatedAt
    || entity.createdAt
    || entity.shippedAt
    || entity.deliveredAt
    || entity.returnedAt
    || entity.cancelledAt;
  const internal = authContext.system || authContext.worker || authContext.import;
  const trustedOperationId = internal ? authContext.operationId : null;
  const material = Number.isInteger(entity.__v)
    ? `persisted-version:${entity.__v}`
    : persistedTimestamp
      ? `persisted-time:${new Date(persistedTimestamp).toISOString()}`
    : trustedOperationId
      ? `operation:${trustedOperationId}`
      : `persisted-state:${entity.status || 'unknown'}`;
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

function auditReasonProvided(value) {
  return Boolean(String(value || '').trim());
}

function trackingFingerprint({ carrier, trackingNumber, trackingUrl, status, vendorShipMethod }) {
  const fields = [carrier || '', trackingNumber || '', trackingUrl || '', status || ''];
  if (vendorShipMethod) fields.push(vendorShipMethod);
  return crypto.createHash('sha256')
    .update(fields.join('|'))
    .digest('hex')
    .slice(0, 32);
}

async function syncWorkbenchShipment(shipment, poll) {
  const tracking = toShipmentSummaryDto(shipment);
  if (!tracking?.orderItemId || !shipment?.orderId) return;
  const sync = session => orderPublic.updateOrderWorkbenchItem(
    shipment.orderId,
    tracking.orderItemId,
    { tracking: shipment.vendorRematched ? null : tracking },
    { source: 'SHIPMENT', ...(session && { session }) },
  );
  await (poll ? poll.write(sync) : sync());
}

async function recordShipmentOperation({ action, shipment, authContext = {}, changes = null, metadata = {}, poll }) {
  const entityId = String(shipment._id || shipment.id);
  const session = poll?.session || poll?.rematchSession;
  await syncWorkbenchShipment(shipment, poll);
  try {
    await auditPublic.record({
      ...auditActor(authContext),
      actorSnapshot: {},
      action,
      entityType: 'SHIPMENT',
      entityId,
      scopeType: 'SHOP',
      scopeId: String(shipment.shopId),
      outcome: 'SUCCEEDED',
      source: auditSource(authContext),
      requestId: authContext.auditContext?.requestId || null,
      ipAddress: authContext.auditContext?.ipAddress || null,
      userAgent: authContext.auditContext?.userAgent || null,
      changes,
      metadata,
      deduplicationKey: `operations:${action.toLowerCase()}:${entityId}:${auditMutationIdentity(shipment, authContext)}`,
    }, session ? { session } : {});
  } catch (error) {
    if (session) throw error;
    logger.warn('shipment_audit_write_failed', { action, entityId, error });
  }
}

async function loadShipment(shipmentId) {
  assertValidObjectId(shipmentId, 'shipmentId');
  const shipment = await repository.findById(shipmentId);
  if (!shipment) throw notFound('Shipment not found');
  return shipment;
}

async function notifyOrderOwnerOfException(shipment, poll) {
  const shipmentId = String(shipment._id || shipment.id);
  try {
    const order = await orderPublic.findById(shipment.orderId);
    const recipients = [...new Set((order?.assignedStaffIds || []).filter(Boolean).map(String))];
    const version = poll?.renew ? 'EXCEPTION' : shipment.updatedAt ? new Date(shipment.updatedAt).toISOString() : 'unknown';
    await Promise.all(recipients.map((recipientAccountId) => notificationPublic.notify({
      recipientAccountId,
      type: 'SHIPMENT_EXCEPTION',
      title: 'Shipment exception',
      message: 'A shipment for your order has an exception and needs attention.',
      relatedResource: { type: 'shipment', id: shipmentId },
      deduplicationKey: `SHIPMENT_EXCEPTION:${shipmentId}:${recipientAccountId}:${version}`,
    })));
  } catch (error) {
    logger.warn('shipment_notification_failed', {
      shipmentId,
      errorCode: error.code || errorCodes.INTERNAL_SERVER_ERROR,
    });
  }
}

async function appendShipmentTimeline(shipment, eventType, authContext, metadata = {}, idempotencyKey = null, session, knownItem) {
  const item = knownItem || await orderPublic.findItemById(shipment.orderItemId);
  if (!item) throw notFound('Order item not found');
  const timeline = {
    orderId: shipment.orderId,
    orderItemId: shipment.orderItemId,
    shopId: shipment.shopId,
    salesChannelCode: item.salesChannelCode,
    marketplaceCode: item.marketplaceCode,
    eventType,
    source: 'SHIPMENT',
    actorId: authContext?.accountId || null,
    metadata,
  };
  if (idempotencyKey) {
    return orderPublic.appendTimelineOnce({ ...timeline, idempotencyKey }, ...(session ? [{ session }] : []));
  }
  return orderPublic.appendTimeline(timeline);
}

function transitionShipmentItem(shipment, status, poll) {
  const transition = session => orderPublic.transitionItemStatus(shipment.orderItemId, status, {
    source: 'SHIPMENT', ...(session && { session }),
  });
  return poll ? poll.write(transition) : transition();
}

async function repairTrackingSideEffects(shipment, carrier, trackingNumber, authContext, poll, item) {
  await transitionShipmentItem(shipment, 'SHIPPED', poll);
  return appendShipmentTimeline(
    shipment,
    'TRACKING_AVAILABLE',
    authContext,
    { carrier, trackingNumber },
    `SHIPMENT_TRACKING_AVAILABLE:${shipment._id || shipment.id}:${trackingFingerprint({
      carrier,
      trackingNumber,
      trackingUrl: shipment.trackingUrl,
      status: shipment.status,
    })}`,
    poll?.session,
    item,
  );
}

async function repairTrackingPendingTransition(shipment, poll) {
  if (shipment.status === shipmentStatuses.TRACKING_PENDING) {
    await transitionShipmentItem(shipment, 'TRACKING_PENDING', poll);
  }
}

async function markOrderDeliveredWhenComplete(shipment, deliveredAt, poll) {
  const items = await orderPublic.listItemsByOrder(shipment.orderId);
  const activeItemIds = items
    .filter((item) => item.status !== 'CANCELLED')
    .map((item) => String(item._id || item.id))
    .filter(Boolean);
  if (activeItemIds.length === 0) return;

  const shipments = await repository.listByOrderItemIds(activeItemIds);
  const shipmentByItemId = new Map(shipments.map((entry) => [String(entry.orderItemId), entry]));
  const allDelivered = activeItemIds.every((orderItemId) => (
    shipmentByItemId.get(orderItemId)?.status === shipmentStatuses.DELIVERED
  ));

  if (allDelivered) {
    await orderPublic.markOrderDelivered(shipment.orderId, deliveredAt, {
      source: 'SHIPMENT', ...(poll?.renew && { idempotencyKey: `ORDER_DELIVERED:${shipment.orderId}` }),
    });
  }
}

async function withSearch(query) {
  if (!query.batchSearch && !query.search) return query;
  const search = query.batchSearch || { partial: true, values: [query.search] };
  const { shopId, shopIds } = query;
  const [searchReferences, sourceReferences] = await Promise.all([
    orderPublic.resolveBatchSearch(search, { shopId, shopIds, excludeOperational: true }),
    repository.findBatchReferences(search, { shopId, shopIds }),
  ]);
  return { ...query, searchReferences, sourceReferences };
}

async function listTrackingOrders(query, orderCollection) {
  return repository.listTrackingOrders(await withSearch(query), orderCollection);
}

async function listShipments(query = {}, authContext, options) {
  const scopedQuery = authContext ? await scopedReadQuery(query, authContext) : query;
  if (!scopedQuery) {
    return toPaginatedResponse({
      items: [],
      ...(query.batchSearch && { batchMatched: [] }),
      total: 0,
      page: query.page || 1,
      limit: query.limit || 20,
    });
  }
  const filters = await withSearch(scopedQuery);
  return toPaginatedResponse(options ? await repository.list(filters, options) : await repository.list(filters));
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

async function exportShipmentsCsv(query = {}, authContext) {
  const result = await listShipments({ ...query, page: 1, limit: query.limit || 5000 }, authContext, { maxLimit: 5000 });
  return csvRows([
    [
      'Shipment ID', 'Order ID', 'Order item ID', 'External order ID', 'Provider',
      'Vendor order ID', 'Carrier', 'Tracking number', 'Tracking URL', 'Status',
      'Shipped at', 'Delivered at', 'Note', 'Updated at',
    ],
    ...result.items.map((shipment) => [
      shipment.id,
      shipment.orderId,
      shipment.orderItemId,
      shipment.externalOrderId,
      shipment.provider,
      shipment.vendorExternalOrderId,
      shipment.carrier,
      shipment.trackingNumber,
      shipment.trackingUrl,
      shipment.status,
      shipment.shippedAt,
      shipment.deliveredAt,
      shipment.note,
      shipment.updatedAt,
    ]),
  ]);
}

async function getShipment(shipmentId, authContext) {
  const shipment = await loadShipment(shipmentId);
  await assertCanReadShipment(shipment, authContext);
  return toShipmentDto(shipment);
}

async function getShipmentByOrderItem(orderItemId, authContext) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const shipment = await repository.findByOrderItem(orderItemId);
  if (!shipment) return null;
  await assertCanReadShipment(shipment, authContext);
  return toShipmentDto(shipment);
}

async function hasTrackingHistoryForOrderItem(orderItemId) {
  assertValidObjectId(orderItemId, 'orderItemId');
  return await repository.hasTrackedShipment(orderItemId) || orderPublic.hasShipmentTrackingEvent(orderItemId);
}

function writeShipment(poll, mutate, ...args) {
  return poll ? poll.write(session => (session === undefined ? mutate(...args) : mutate(...args, session))) : mutate(...args);
}

async function createFromVendorSubmission(vendorSubmissionId, authContext, poll) {
  assertValidObjectId(vendorSubmissionId, 'vendorSubmissionId');
  const submission = await vendorSubmissionPublic.getById(vendorSubmissionId);
  if (!submission) throw notFound('Vendor submission not found');
  assertCanAccessShop(submission.shopId, shipmentPermissions.WRITE, authContext);
  if (submission.status !== 'SUBMITTED') {
    throw conflict('Vendor submission is not submitted', { status: submission.status });
  }

  const existing = await repository.findActiveByVendorSubmission(vendorSubmissionId);
  if (existing) {
    await repairTrackingPendingTransition(existing, poll);
    return toShipmentDto(existing);
  }

  let trackingIdentity = null;
  try {
    trackingIdentity = deriveTrackingIdentity(submission);
  } catch (error) {
    if (error?.code !== errorCodes.VALIDATION_ERROR || error.message !== 'Vendor tracking identity is incomplete') {
      throw error;
    }
  }
  const payload = {
    vendorSubmissionId,
    orderId: submission.orderId,
    orderItemId: submission.orderItemId,
    shopId: submission.shopId,
    provider: trackingIdentity?.provider || submission.provider || null,
    externalOrderId: submission.externalOrderId || null,
    vendorExternalOrderId: trackingIdentity?.vendorExternalOrderId || submission.vendorExternalOrderId || null,
    vendorOrderCode: submission.vendorOrderCode || null,
    vendorOrderReference: trackingIdentity?.provider === 'MERCHIZE' ? trackingIdentity.orderExternalOrderId || null : null,
    status: shipmentStatuses.TRACKING_PENDING,
  };

  try {
    const shipment = await writeShipment(poll, repository.create, payload);
    await recordShipmentOperation({
      action: 'SHIPMENT_CREATED', shipment, authContext, poll,
      metadata: { vendorSubmissionId: String(vendorSubmissionId), provider: shipment.provider || null },
    });
    await repairTrackingPendingTransition(shipment, poll);
    return toShipmentDto(shipment);
  } catch (error) {
    if (isDuplicateKey(error)) {
      const duplicate = await repository.findActiveByVendorSubmission(vendorSubmissionId);
      if (duplicate) {
        await repairTrackingPendingTransition(duplicate, poll);
        return toShipmentDto(duplicate);
      }
      throw conflict('Shipment already exists for vendor submission');
    }
    throw error;
  }
}

async function previewManualTracking({ rows, shopId, replaceExisting }, authContext) {
  if (!authContext || authContext.tokenType === 'EXTENSION') throw forbidden();
  const permission = shipmentPermissions.WRITE;
  let shopIds;
  if (shopId) {
    assertCanAccessShop(shopId, permission, authContext);
    shopIds = [shopId];
  } else if (!hasPermission(authContext, permission) && !authPublic.isSuperAdmin?.(authContext)) {
    shopIds = scopedShopIds({ scopes: (authContext.scopes || []).filter(authPublic.isScopeActive) }, permission);
    if (!shopIds.length) throw forbidden();
  }
  const sellerOrderItemIds = await orderPublic.personalSellerItemIds(authContext, permission);
  return manualTracking.preview({ rows, shopIds, sellerOrderItemIds, replaceExisting }, authContext);
}

async function updateManualTracking(shipmentId, payload, authContext) {
  if (!authContext || authContext.tokenType === 'EXTENSION') throw forbidden();
  const targets = [{ id: shipmentId, expectedUpdatedAt: payload.expectedUpdatedAt }, ...(payload.additionalShipments || [])];
  const ids = await orderPublic.personalSellerItemIds(authContext, shipmentPermissions.WRITE);
  const allowed = ids && new Set(ids.map(String));
  const entries = [];
  for (const target of targets) {
    const shipment = await loadShipment(target.id);
    assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
    if (allowed && !allowed.has(String(shipment.orderItemId))) throw forbidden();
    entries.push(await prepareManualTracking(shipment, { ...payload, expectedUpdatedAt: target.expectedUpdatedAt }));
  }
  if (entries.length > 1 && !manualTracking.samePackage(entries)) {
    throw conflict('Shipments do not belong to the same package. Refresh and review tracking.');
  }
  return repository.withTrackingWrite(async session => {
    let first;
    for (const { shipment, submission, patch, correction } of entries) {
      const guard = guardedVendorTrackingWrite(submission, { write: mutate => mutate(session) });
      await guard.write(async () => {
        const updated = await repository.updateManualTracking(shipment, patch, session);
        if (!updated) throw conflict('Shipment changed. Refresh and review tracking.');
        await recordTrackingRevision(shipment, updated, authContext, session, correction, payload.note);
        first ||= toShipmentDto(updated);
      });
    }
    return first;
  });
}

async function prepareManualTracking(shipment, payload) {
  const reopen = payload.reopenConfirmed === true;
  const locked = reopen
    ? shipment.marketplaceConfirmationStatus !== 'CONFIRMED' || shipment.status !== 'SHIPPED' || !shipment.trackingNumber?.trim()
    : manualTracking.isLocked(shipment);
  const provisional = shipment.provider !== 'MANUAL';
  if (locked || (payload.importReplacement && !manualTracking.canReplace(shipment))
    || (provisional && !shipment.awaitingVendorTracking && (shipment.trackingNumber || shipment.status !== 'TRACKING_PENDING'))
    || Number(shipment.updatedAt) !== Number(payload.expectedUpdatedAt)
    || (shipment.trackingNumber && payload.replace !== true)
    || (shipment.status === 'SHIPPED' && !payload.shipDate)) {
    throw conflict('Shipment changed or cannot be edited. Refresh and review tracking.');
  }
  const submission = provisional || payload.additionalShipments
    ? (await vendorSubmissionPublic.listManualTrackingDetails([shipment.vendorSubmissionId]))[0]
    : { id: shipment.vendorSubmissionId, provider: shipment.provider, vendorExternalOrderId: shipment.vendorExternalOrderId };
  if ((provisional || payload.additionalShipments) && !manualTracking.matchesSubmission(shipment, submission)) {
    throw conflict('Vendor submission is no longer eligible for tracking');
  }
  const order = await orderPublic.assertMarketplaceAllowsFulfillment(shipment.orderId, shipment.orderItemId);
  const { patch, issue } = manualTracking.normalizeManualTracking(payload, order.orderedAt);
  if (issue) throw validationError('Invalid manual tracking', { reason: issue });
  if (provisional) patch.awaitingVendorTracking = true;
  const correction = reopen || payload.importReplacement === true;
  if (correction) {
    if (!payload.note?.trim() || patch.trackingNumber.toUpperCase() === shipment.trackingNumber.trim().toUpperCase()) {
      throw validationError('A correction requires a reason and a different tracking number');
    }
    patch.trackingChanged = true;
    patch.marketplaceConfirmationStatus = 'PENDING';
    patch.marketplaceConfirmedAt = null;
    patch.marketplaceSubmissionId = null;
  } else if (payload.note !== undefined) patch.note = payload.note || null;
  if (shipment.trackingNumber !== patch.trackingNumber) patch.trackingUrl = null;
  return { shipment, patch, correction, submission: provisional ? submission : {
    ...submission, vendorExternalOrderId: shipment.vendorExternalOrderId,
  } };
}

async function recordTrackingRevision(shipment, updated, authContext, session, reopen, note) {
  const poll = { write: mutate => mutate(session), session };
  const changes = {};
  for (const key of ['status', 'trackingNumber', 'carrier', 'vendorShipMethod', 'vendorShipDate', 'marketplaceConfirmationStatus', 'awaitingVendorTracking']) {
    if (shipment[key] !== updated[key]) changes[key] = { from: shipment[key] ?? null, to: updated[key] ?? null };
  }
  await recordShipmentOperation({
    action: 'SHIPMENT_TRACKING_UPDATED', shipment: updated, authContext, poll, changes,
    metadata: {
      provider: shipment.provider, reasonProvided: auditReasonProvided(note),
      ...(reopen && { previousMarketplaceSubmissionId: shipment.marketplaceSubmissionId?.toString() || null }),
    },
  });
  const verifiedSameCode = shipment.awaitingVendorTracking && !updated.awaitingVendorTracking && !reopen;
  if (verifiedSameCode && shipment.status === shipmentStatuses.SHIPPED) return;
  if (reopen) {
    // Keep the free-form reason on the order timeline and out of audit metadata.
    await appendShipmentTimeline(updated, 'TRACKING_AVAILABLE', authContext, {
      carrier: updated.carrier, previousTrackingNumber: shipment.trackingNumber,
      trackingNumber: updated.trackingNumber, ...(note && { reason: note.trim() }),
    }, `SHIPMENT_TRACKING_CORRECTED:${shipment._id || shipment.id}:${auditMutationIdentity(updated, authContext)}`, session);
    if (shipment.status === shipmentStatuses.TRACKING_PENDING && updated.status === shipmentStatuses.SHIPPED) {
      await transitionShipmentItem(updated, 'SHIPPED', poll);
    }
  } else if (updated.status === shipmentStatuses.SHIPPED) {
    await repairTrackingSideEffects(updated, updated.carrier, updated.trackingNumber, authContext, poll);
  }
}

function resolveTrackingService(provider, { trackingNumber, carrier, vendorShipMethod }) {
  const parsed = normalizeForAmazon({ provider, trackingNumber, carrier, vendorShipMethod }, { allowBacklogTrackingFallback: true });
  return { carrier: parsed.carrierCode || carrier, vendorShipMethod: parsed.shipMethod || vendorShipMethod };
}

async function updateTracking(shipmentId, payload = {}, authContext, poll) {
  const rawCarrier = String(payload.carrier || '').trim();
  const trackingNumber = String(payload.trackingNumber || '').trim();
  const trackingUrl = payload.trackingUrl ? String(payload.trackingUrl).trim() : null;
  if (!rawCarrier || !trackingNumber) {
    throw validationError('carrier and trackingNumber are required', {
      fields: ['carrier', 'trackingNumber'],
    });
  }

  const shipment = await loadShipment(shipmentId);
  assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
  if (shipment.provider === 'MANUAL') throw conflict('Use manual tracking to confirm dispatch');
  if (shipment.awaitingVendorTracking) throw conflict('Use manual tracking or recheck the vendor for this shipment');
  const rawMethod = payload.vendorShipMethod || (
    shipment.trackingNumber === trackingNumber && shipment.carrier?.toLowerCase() === rawCarrier.toLowerCase()
      ? shipment.vendorShipMethod : null
  );
  const { carrier, vendorShipMethod } = resolveTrackingService(shipment.provider, {
    trackingNumber, carrier: rawCarrier, vendorShipMethod: rawMethod,
  });
  const reportedShippedAt = amazonShipDate(payload.reportedShippedAt)
    ? asDateOrNull(payload.reportedShippedAt)
    : (shipment.trackingNumber === trackingNumber ? shipment.reportedShippedAt : null);
  const observedDispatchedAt = (shipment.trackingNumber === trackingNumber && shipment.observedDispatchedAt)
    || payload.observedDispatchedAt || null;
  const vendorShipDate = amazonShipDate(payload.vendorShipDate) ? payload.vendorShipDate
    : (shipment.trackingNumber === trackingNumber ? shipment.vendorShipDate || null : null);
  if (shipment.status === shipmentStatuses.RETURNED) {
    if (shipment.carrier === carrier && shipment.trackingNumber === trackingNumber) {
      return toShipmentDto(shipment);
    }
    throw conflict('Returned shipment tracking cannot be changed', { status: shipment.status });
  }
  if (shipment.status === shipmentStatuses.DELIVERED) {
    if (shipment.carrier === carrier && shipment.trackingNumber === trackingNumber) {
      await repairTrackingSideEffects(shipment, carrier, trackingNumber, authContext, poll);
      return toShipmentDto(shipment);
    }
    throw conflict('Delivered shipment tracking cannot be changed', { status: shipment.status });
  }
  if (shipment.status === shipmentStatuses.CANCELLED) {
    throw conflict('Cancelled shipment tracking cannot be changed', { status: shipment.status });
  }
  if (
    shipment.status === shipmentStatuses.SHIPPED
    && shipment.carrier === carrier
    && shipment.trackingNumber === trackingNumber
    && (shipment.trackingUrl || null) === trackingUrl
    && String(shipment.reportedShippedAt || '') === String(reportedShippedAt || '')
    && (shipment.vendorShipDate || null) === vendorShipDate
    && (shipment.observedDispatchedAt || null) === observedDispatchedAt
    && (shipment.vendorShipMethod || null) === (vendorShipMethod || null)
  ) {
    await repairTrackingSideEffects(shipment, carrier, trackingNumber, authContext, poll);
    return toShipmentDto(shipment);
  }
function getPstTodayEnd() {
  const pstFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
  const [year, month, day] = pstFormatter.format(new Date()).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
}

async function resolveSafeShipDate(shipment) {
  const todayPst = getPstTodayEnd();

  if (shipment?.shippedAt) {
    const existingDate = new Date(shipment.shippedAt);
    if (!Number.isNaN(existingDate.getTime())) {
      return existingDate > todayPst ? todayPst : existingDate;
    }
  }

  let order = null;
  if (shipment?.orderId && typeof orderPublic?.findById === 'function') {
    try {
      order = await orderPublic.findById(shipment.orderId);
    } catch (_) {
      order = null;
    }
  }

  const orderedAt = order?.orderedAt ? new Date(order.orderedAt) : null;
  const shipByDate = order?.shipByDate ? new Date(order.shipByDate) : null;

  let candidate = todayPst;
  if (shipByDate && !Number.isNaN(shipByDate.getTime())) {
    if (shipByDate <= todayPst) {
      candidate = shipByDate;
    } else {
      candidate = todayPst;
    }
  }

  if (orderedAt && !Number.isNaN(orderedAt.getTime()) && candidate < orderedAt) {
    candidate = orderedAt;
  }

  return candidate;
}
  if (shipment.status === shipmentStatuses.EXCEPTION) {
    throw conflict('Exception shipment tracking cannot be changed', { status: shipment.status });
  }
  // Reject a stale shipment before persisting tracking or emitting the update event.
  const item = await orderPublic.findItemById(shipment.orderItemId);
  if (!item) throw notFound('Order item not found');
  if (!orderPublic.canTransitionItemStatus(item.status, 'SHIPPED', { source: 'SHIPMENT' }, item)) {
    throw conflict('Invalid order item status transition', {
      orderItemId: shipment.orderItemId, fromStatus: item.status, targetStatus: 'SHIPPED', source: 'SHIPMENT',
    });
  }
  const labelDate = amazonShipDate(vendorShipDate) ? asDateOrNull(vendorShipDate) : null;
  const shippedAt = reportedShippedAt || labelDate || observedDispatchedAt || await resolveSafeShipDate(shipment);
  const updated = await writeShipment(poll, repository.updateTrackingIfNotDelivered, shipmentId, {
    carrier,
    trackingNumber,
    trackingUrl,
    note: payload.note ? String(payload.note).trim() : null,
    status: shipmentStatuses.SHIPPED,
    shippedAt,
    reportedShippedAt: reportedShippedAt || null,
    observedDispatchedAt,
    vendorShipDate,
    ...((vendorShipMethod || shipment.vendorShipMethod) && { vendorShipMethod }),
  });
  if (!updated) {
    const current = await repository.findById(shipmentId);
    if (!current) throw notFound('Shipment not found');
    if (
      current.status === shipmentStatuses.RETURNED
      && current.carrier === carrier
      && current.trackingNumber === trackingNumber
    ) {
      return toShipmentDto(current);
    }
    if (
      current.status === shipmentStatuses.DELIVERED
      && current.carrier === carrier
      && current.trackingNumber === trackingNumber
    ) {
      await repairTrackingSideEffects(current, carrier, trackingNumber, authContext, poll);
      return toShipmentDto(current);
    }
    throw conflict('Shipment tracking cannot be changed', { status: current.status });
  }
  await recordShipmentOperation({
    action: 'SHIPMENT_TRACKING_UPDATED', shipment: updated, authContext, poll,
    changes: { status: { from: shipment.status, to: shipmentStatuses.SHIPPED } },
    metadata: { carrier },
  });
  await repairTrackingSideEffects(updated, carrier, trackingNumber, authContext, poll, item);
  return toShipmentDto(updated);
}

async function updateStatus(shipmentId, payload = {}, authContext, poll) {
  const status = String(payload.status || '').trim().toUpperCase();
  const localCancellation = status === shipmentStatuses.CANCELLED
    && authContext?.system === true && authContext.localOrderCancellation === true;
  if (![
    shipmentStatuses.DELIVERED,
    shipmentStatuses.EXCEPTION,
    shipmentStatuses.RETURNED,
    shipmentStatuses.CANCELLED,
  ].includes(status)) {
    throw validationError('Invalid shipment status', { status });
  }
  const shipment = await loadShipment(shipmentId);
  assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
  if (status === shipment.status) return toShipmentDto(shipment);
  if (terminalShipmentStatuses.has(shipment.status) && !localCancellation) {
    throw conflict('Terminal shipment status cannot be changed', { status: shipment.status });
  }
  if (!statusTransitions[shipment.status]?.has(status) && !localCancellation) {
    throw conflict('Invalid shipment status transition', {
      fromStatus: shipment.status,
      toStatus: status,
    });
  }

  const patch = {
    status,
    note: Object.prototype.hasOwnProperty.call(payload, 'note') ? payload.note || null : shipment.note || null,
  };
  if (status === shipmentStatuses.DELIVERED) {
    patch.deliveredAt = shipment.deliveredAt || new Date();
  }
  const updated = await writeShipment(poll, repository.updateStatusIfCurrent, shipmentId, shipment.status, patch);
  if (!updated) {
    const current = await repository.findById(shipmentId);
    if (!current) throw notFound('Shipment not found');
    if (current.status === status) return toShipmentDto(current);
    throw conflict('Shipment status cannot be changed', { status: current.status });
  }
  await recordShipmentOperation({
    action: 'SHIPMENT_STATUS_UPDATED', shipment: updated, authContext, poll,
    changes: {
      status: { from: shipment.status, to: status },
      reasonProvided: auditReasonProvided(payload.note),
    },
  });
  await applyStatusEffects(updated, authContext, poll);
  return toShipmentDto(updated);
}

async function cancelShippedForVendorRematch(vendorSubmissionId, orderItemId, expected, reason, authContext, session) {
  const current = await repository.findActiveByVendorSubmission(vendorSubmissionId, session);
  if (!session || !current || current.status !== shipmentStatuses.SHIPPED
    || String(current.orderItemId) !== String(orderItemId) || String(current._id) !== expected.shipmentId
    || !current.trackingNumber || current.trackingNumber !== expected.trackingNumber
    || current.deliveredAt || current.observedDispatchedAt
    || !['PENDING', 'FAILED', 'CONFIRMED'].includes(current.marketplaceConfirmationStatus)) {
    throw conflict('Shipment changed, dispatched or awaiting marketplace processing');
  }
  assertCanAccessShop(current.shopId, shipmentPermissions.WRITE, authContext);
  const updated = await repository.updateStatusIfCurrent(current._id, shipmentStatuses.SHIPPED,
    { status: shipmentStatuses.CANCELLED, note: reason, vendorRematched: true }, session);
  if (!updated) throw conflict('Shipment changed during rematch');
  const poll = { rematchSession: session, write: mutate => mutate(session) };
  await recordShipmentOperation({
    action: 'SHIPMENT_STATUS_UPDATED', shipment: updated, authContext, poll,
    changes: { status: { from: current.status, to: updated.status } }, metadata: { vendorRematched: true },
  });
  await applyStatusEffects(updated, authContext, poll);
}

async function cancelUntrackedForVendorRematch(vendorSubmissionId, reason, authContext, session) {
  const shipment = await repository.findActiveByVendorSubmission(vendorSubmissionId, session);
  if (!shipment) return;
  assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
  if (shipment.trackingNumber || (shipment.marketplaceConfirmationStatus || 'PENDING') !== 'PENDING') {
    throw conflict('Cannot reset an order with tracking or marketplace confirmation');
  }
  await updateStatus(shipment._id || shipment.id, { status: shipmentStatuses.CANCELLED, note: reason }, authContext, {
    write: mutate => mutate(session),
    rematchSession: session,
  });
}

async function applyStatusEffects(updated, authContext, poll) {
  const status = updated.status;
  if (status === shipmentStatuses.DELIVERED) {
    await markOrderDeliveredWhenComplete(updated, updated.deliveredAt, poll);
    const key = poll?.renew ? `SHIPMENT_STATUS:${updated._id || updated.id}:${status}` : null;
    await appendShipmentTimeline(updated, 'SHIPMENT_CONFIRMED', authContext, {}, key);
  }
  if ([shipmentStatuses.EXCEPTION, shipmentStatuses.RETURNED].includes(status)) {
    await appendShipmentTimeline(
      updated,
      status === shipmentStatuses.EXCEPTION ? 'SHIPMENT_EXCEPTION' : 'SHIPMENT_RETURNED',
      authContext,
      {},
      `SHIPMENT_STATUS:${updated._id || updated.id}:${status}`,
    );
    if (status === shipmentStatuses.EXCEPTION) {
      await notifyOrderOwnerOfException(updated, poll);
    }
  }
  if (status === shipmentStatuses.CANCELLED) {
    await appendShipmentTimeline(
      updated,
      'SHIPMENT_CANCELLED',
      authContext,
      { reason: updated.note || 'Vendor shipment cancelled' },
      `SHIPMENT_STATUS:${updated._id || updated.id}:${status}`,
      poll?.rematchSession,
    ).catch(error => { if (poll?.renew || poll?.rematchSession) throw error; });
    if (updated.vendorSubmissionId && !authContext?.localOrderCancellation && !poll?.rematchSession) {
      try {
        await vendorSubmissionPublic.cancelAfterExternalCancellation(
          String(updated.vendorSubmissionId),
          { cancelReason: updated.note || `Vendor ${updated.provider || 'vendor'} cancelled production` },
          authContext,
        );
      } catch (err) {
        if (poll?.renew) throw err;
        logger.warn('vendor_submission_cancel_failed', { vendorSubmissionId: updated.vendorSubmissionId, error: err });
      }
    }
  }
}

async function fetchVendorTracking(identity, { onRequest, lookups, snapshot, key, submittedAt, ...options }, apply) {
  let applicationError;
  const { provider, vendorId, vendorExternalOrderId, orderExternalOrderId } = identity;
  try {
    const integration = await vendorPublic.getVendorIntegrationAssignment(vendorId);
    const configuredProvider = String(integration?.adapterKey || integration?.providerKey || '').trim().toUpperCase();
    if (!integration) throw validationError('Vendor integration is not configured', { vendorId });
    if (integration.status !== 'CONNECTED') {
      throw validationError('Vendor integration is not connected', { vendorId });
    }
    if (configuredProvider === 'CUSTOM') {
      throw validationError('Generic API vendor tracking is not supported', { vendorId });
    }
    if (!configuredProvider || configuredProvider !== provider) {
      throw validationError('Vendor tracking provider does not match integration config', {
        provider,
        configuredProvider: configuredProvider || null,
      });
    }
    const adapter = getTrackingAdapter(configuredProvider);
    if (!adapter || typeof adapter.fetchTrackingByExternalOrderId !== 'function') {
      throw validationError('Unsupported vendor tracking provider', { provider });
    }
    const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, provider);
    if (!credential) throw validationError('Vendor tracking credentials are not configured', { provider, vendorId });
    const guardKey = config.shipment?.trackingQueueEnabled ? clientGuardKey(credential) : undefined;
    const fetch = async (renewGuard) => {
      onRequest?.();
      let lookup = lookups.get(key);
      if (!lookup) {
        lookup = adapter.fetchTrackingByExternalOrderId(vendorExternalOrderId, {
          ...options,
          credential,
          orderExternalOrderId,
          ...(config.shipment?.trackingQueueEnabled ? { signal: AbortSignal.timeout(45000) } : {}),
        });
        lookups.set(key, lookup);
      }
      const response = await lookup;
      const tracking = response.forItem ? response.forItem(snapshot) : response;
      if (renewGuard && !await renewGuard()) throw conflict('Vendor tracking guard expired');
      try {
        return await apply(tracking, guardKey);
      } catch (error) {
        applicationError = error;
        throw error;
      }
    };
    return await (config.shipment?.trackingQueueEnabled && !lookups.has(key)
      ? withClientGuard(provider, guardKey, fetch, { waitMs: options.waitForAdmission ? 2000 : 0 }) : fetch());
  } catch (error) {
    if (error.manualAllocation || error === applicationError) throw error;
    const wrapped = conflict('Vendor tracking request failed', {
      provider,
      statusCode: error.vendorHttpStatus || null,
      message: error.vendorMessage || error.message,
    });
    wrapped.trackingBusy = error.trackingBusy;
    wrapped.retryMs = error.retryMs;
    wrapped.invalidTrackingReference = error.code === errorCodes.VALIDATION_ERROR;
    if (error.vendorOrderNotFound) wrapped.missingOrderSubmittedAt = submittedAt;
    throw wrapped;
  }
}

async function reconcileImportedTracking(existing, update, authContext, poll) {
  const skip = reason => ({ applied: false, reason, shipment: toShipmentDto(existing) });
  if (existing.provider !== update.provider || !SUPPORTED_TRACKING_PROVIDERS.includes(existing.provider)
    || !['TRACKING_PENDING', 'SHIPPED'].includes(existing.status)) return skip('NO_LONGER_ELIGIBLE');
  // Never use the stored number as evidence that the vendor confirmed it.
  const raw = validTrackingNumber(String(update.trackingNumber || '').trim());
  if (!raw) return skip('TRACKING_NOT_FOUND');
  if (existing.marketplaceConfirmationStatus === 'SUBMITTED') return skip('AWAITING_MARKETPLACE_RESULT');
  const normalized = normalizeForAmazon({ ...update, trackingNumber: raw }, { allowBacklogTrackingFallback: true });
  const trackingNumber = normalized.trackingNumber;
  const changed = trackingNumber.toUpperCase() !== existing.trackingNumber.toUpperCase();
  if (changed && (normalized.trackingCarrierMismatch || normalized.carrierMethodMismatch || normalized.trackingMethodMismatch)) {
    return skip(MANUAL_TRACKING_ALLOCATION_REQUIRED);
  }
  if (changed && config.auditEventsEnabled === false) {
    throw appError('Tracking corrections require audit logging', httpStatus.SERVICE_UNAVAILABLE, errorCodes.APP_ERROR);
  }
  const patch = { awaitingVendorTracking: false };
  if (changed) {
    const carrier = normalized.carrierCode || update.carrier || existing.carrier;
    Object.assign(patch, {
      trackingNumber, carrier, trackingUrl: update.trackingUrl || null,
      vendorShipMethod: normalized.shipMethod || update.vendorShipMethod || (carrier === existing.carrier ? existing.vendorShipMethod : null),
      trackingChanged: true, marketplaceConfirmationStatus: 'PENDING', marketplaceConfirmedAt: null, marketplaceSubmissionId: null,
    });
  }
  const reported = amazonShipDate(update.reportedShippedAt) && new Date(update.reportedShippedAt);
  const dispatched = reported || update.observedDispatchedAt;
  if (dispatched && existing.status === shipmentStatuses.TRACKING_PENDING) {
    Object.assign(patch, {
      status: shipmentStatuses.SHIPPED, shippedAt: dispatched, reportedShippedAt: reported || null,
      observedDispatchedAt: update.observedDispatchedAt || null, vendorShipDate: update.vendorShipDate || null,
    });
  } else if (changed && reported) {
    patch.reportedShippedAt = reported;
    patch.shippedAt = reported;
    patch.vendorShipDate = update.vendorShipDate || null;
  }
  const write = poll?.write || repository.withTrackingWrite;
  return write(async session => {
    const updated = await repository.reconcileVendorTracking(existing, patch, session);
    if (!updated) return skip('SHIPMENT_CHANGED');
    await recordTrackingRevision(existing, updated, authContext, session, changed);
    return { applied: true, shipment: toShipmentDto(updated) };
  });
}

async function applyTrackingUpdate(vendorSubmissionId, update = {}, authContext, poll) {
  let existing = await repository.findActiveByVendorSubmission(vendorSubmissionId);
  const nextStatus = normalizeShipmentStatus(update.shipmentStatus);
  if (existing?.awaitingVendorTracking && (!nextStatus || nextStatus === shipmentStatuses.SHIPPED
    || (nextStatus === shipmentStatuses.DELIVERED && existing.status === shipmentStatuses.SHIPPED))) {
    return reconcileImportedTracking(existing, update, authContext, poll);
  }
  const trackingNumber = resolveVendorTrackingNumber(update.trackingNumber, existing?.trackingNumber);
  const sameTracking = trackingNumber && existing?.trackingNumber === trackingNumber;
  const observedDispatchedAt = (sameTracking && existing.observedDispatchedAt)
    || (update.source === 'POLL' ? update.observedDispatchedAt : dispatchObservation(update)) || null;
  const carrier = String(update.carrier || (sameTracking && existing.carrier) || update.provider || '').trim();
  const trackingUrl = String((trackingNumber === update.trackingNumber && update.trackingUrl)
    || (sameTracking && existing.trackingUrl) || '').trim() || null;
  if (validTrackingNumber(existing?.trackingNumber) && trackingNumber
    && existing.trackingNumber !== trackingNumber && existing.status === shipmentStatuses.SHIPPED) {
    return { applied: false, reason: MANUAL_TRACKING_ALLOCATION_REQUIRED, shipment: toShipmentDto(existing) };
  }
  const vendorShipDate = SUPPORTED_TRACKING_PROVIDERS.includes(update.provider) && amazonShipDate(update.vendorShipDate)
    ? update.vendorShipDate
    : null;
  const trackingUnchanged = Boolean(existing && trackingNumber
    && (existing.observedDispatchedAt || null) === observedDispatchedAt
    && existing.carrier === carrier
    && (!update.vendorShipMethod || update.vendorShipMethod === existing.vendorShipMethod)
    && existing.trackingNumber === trackingNumber
    && (existing.trackingUrl || null) === trackingUrl
    && (!update.reportedShippedAt
      || asDateOrNull(existing.reportedShippedAt)?.getTime() === asDateOrNull(update.reportedShippedAt)?.getTime()));
  const statusUnchanged = Boolean(existing && (!nextStatus || existing.status === nextStatus)
    && !(trackingNumber && existing.status === shipmentStatuses.TRACKING_PENDING));

  if (existing?.status === shipmentStatuses.CANCELLED) {
    return { applied: false, reason: 'SHIPMENT_CANCELLED', shipment: toShipmentDto(existing) };
  }

  if (trackingUnchanged && vendorShipDate && existing.vendorShipDate !== vendorShipDate
      && existing.status === shipmentStatuses.SHIPPED) {
    const shippedAt = existing.reportedShippedAt || new Date(vendorShipDate);
    const updated = await writeShipment(poll, repository.updateVendorShipDateIfCurrent, existing, vendorShipDate, shippedAt);
    if (!updated) return { applied: false, reason: 'SHIPMENT_CHANGED', shipment: toShipmentDto(existing) };
    await recordShipmentOperation({
      action: 'SHIPMENT_TRACKING_UPDATED', shipment: updated, authContext, poll,
      changes: { vendorShipDate: { from: existing.vendorShipDate || null, to: vendorShipDate } },
    });
    if (statusUnchanged) return { applied: true, shipment: toShipmentDto(updated) };
    existing = updated;
  }

  if (existing && statusUnchanged && (!trackingNumber || trackingUnchanged)) {
    const reason = trackingNumber || nextStatus ? 'TRACKING_UNCHANGED' : 'TRACKING_NOT_FOUND';
    return { applied: false, reason, shipment: toShipmentDto(existing) };
  }

  if (!existing && nextStatus === shipmentStatuses.CANCELLED) {
    existing = await createFromVendorSubmission(vendorSubmissionId, authContext, poll);
  }

  if (nextStatus && existing) {
    if (terminalShipmentStatuses.has(existing.status)) {
      return { applied: false, reason: `SHIPMENT_${existing.status}`, shipment: toShipmentDto(existing) };
    }
    if (
      nextStatus !== shipmentStatuses.SHIPPED
      && (!trackingNumber || trackingUnchanged || existing.status === shipmentStatuses.EXCEPTION)
      && statusTransitions[existing.status]?.has(nextStatus)
    ) {
      const statusNote = nextStatus === shipmentStatuses.CANCELLED
        ? (update.note ? `${update.note}: cancelled production` : 'Vendor reported cancelled production')
        : update.note;
      return {
        applied: true,
        shipment: await updateStatus(existing._id || existing.id, {
          status: nextStatus,
          note: statusNote,
        }, authContext, poll),
      };
    }
  }

  if (!trackingNumber) {
    if (nextStatus) {
      return {
        applied: false,
        reason: 'TRACKING_NOT_FOUND',
        shipment: existing ? toShipmentDto(existing) : null,
      };
    }
    if (!existing) {
      const repaired = await createFromVendorSubmission(vendorSubmissionId, authContext, poll);
      return { applied: false, reason: 'TRACKING_NOT_FOUND', shipment: repaired };
    }
    return { applied: false, reason: 'TRACKING_NOT_FOUND', shipment: toShipmentDto(existing) };
  }

  if (!existing) {
    existing = await createFromVendorSubmission(vendorSubmissionId, authContext, poll);
  }
  let shipment = await updateTracking(existing._id || existing.id, {
    carrier,
    trackingNumber,
    trackingUrl,
    reportedShippedAt: update.reportedShippedAt,
    observedDispatchedAt,
    vendorShipMethod: update.vendorShipMethod,
    vendorShipDate,
    note: update.note || null,
  }, authContext, poll);
  if (nextStatus && nextStatus !== shipmentStatuses.SHIPPED && shipment.status !== nextStatus) {
    shipment = await updateStatus(shipment.id, { status: nextStatus }, authContext, poll);
  }
  return { applied: true, shipment };
}

function guardedVendorTrackingWrite(submission, poll) {
  return {
    ...poll,
    write: mutate => (poll?.write || repository.withTrackingWrite)(async session => {
      // Use the same submission row as cancellation so stale writes abort before changing the shipment.
      if (!await vendorSubmissionPublic.guardSubmittedTrackingWrite(submission.id, {
        provider: submission.provider || null,
        vendorExternalOrderId: submission.vendorExternalOrderId || null,
      }, session)) {
        throw conflict('Vendor submission is no longer eligible for tracking', { reason: 'NO_LONGER_ELIGIBLE' });
      }
      return mutate(session);
    }),
  };
}

function trackingOrderKey({ shopId, orderId, provider, vendorId, vendorExternalOrderId }, storedOrderId) {
  return JSON.stringify([shopId, orderId, provider, vendorId, storedOrderId || vendorExternalOrderId]);
}

async function recheckVendorTracking(payload = {}, authContext, poll, batch = { lookups: new Map() }, siblingOf) {
  if (!payload.vendorSubmissionId) {
    if (authContext && !authContext.system && !hasPermission(authContext, shipmentPermissions.WRITE)) {
      throw forbidden();
    }
    throw validationError('vendorSubmissionId is required');
  }
  assertValidObjectId(payload.vendorSubmissionId, 'vendorSubmissionId');
  const submission = await vendorSubmissionPublic.getById(payload.vendorSubmissionId, undefined, { forTracking: true });
  if (!submission) throw notFound('Vendor submission not found');
  assertCanAccessShop(submission.shopId, shipmentPermissions.WRITE, authContext);
  if (submission.provider === 'MANUAL') return { applied: false, reason: 'MANUAL' };
  if (siblingOf) {
    if (submission.status !== 'SUBMITTED' || trackingOrderKey(deriveTrackingIdentity(submission), submission.vendorExternalOrderId) !== siblingOf.key) return;
    const current = await repository.findActiveByVendorSubmission(payload.vendorSubmissionId);
    if (!current || shouldSkipShipment(current)) return;
    if (!current.awaitingVendorTracking && current.trackingNumber && (!['BURGERPRINTS', 'BEEFUL', 'TWINKLPRINT'].includes(current.provider)
      || current.trackingNumber !== siblingOf.trackingNumber)) return;
  }
  const pending = poll?.pending;
  let savedLabel;
  if (!pending && (poll || authContext?.source === 'VENDOR_TRACKING_RECHECK_SCHEDULER' || submission.status !== 'SUBMITTED')) {
    const existing = await repository.findActiveByVendorSubmission(payload.vendorSubmissionId);
    if (submission.status !== 'SUBMITTED' || shouldSkipShipment(existing)) {
      return { vendorSubmissionId: payload.vendorSubmissionId, provider: submission.provider,
        externalOrderId: submission.vendorExternalOrderId, tracking: null, applied: false,
        reason: 'NO_LONGER_ELIGIBLE', shipment: existing ? toShipmentDto(existing) : null };
    }
    if (existing?.status === shipmentStatuses.TRACKING_PENDING && !existing.awaitingVendorTracking
      && validTrackingNumber(existing.trackingNumber)) {
      savedLabel = existing;
    }
  }
  async function orderCancelled() {
    const order = await orderPublic.findById(submission.orderId, { select: 'status' });
    return order?.status === 'CANCELLED';
  }
  if (await orderCancelled()) {
    return { vendorSubmissionId: payload.vendorSubmissionId, provider: submission.provider,
      externalOrderId: submission.vendorExternalOrderId, tracking: null, applied: false,
      reason: 'NO_LONGER_ELIGIBLE', shipment: null };
  }
  const snapshot = submission.payloadSnapshot;
  const quantity = Number(snapshot?.fulfillQty ?? snapshot?.orderItem?.quantity);
  if (!pending && submission.provider === 'BURGERPRINTS' && (!Number.isSafeInteger(quantity) || quantity < 1)) {
    if (poll) return { applied: false, reason: MANUAL_TRACKING_ALLOCATION_REQUIRED };
    throw conflict('Incomplete BurgerPrints submissions require manual tracking allocation', {
      reason: MANUAL_TRACKING_ALLOCATION_REQUIRED,
    });
  }
  const identity = assertMatchingTrackingIdentity(deriveTrackingIdentity(submission), payload);
  const { provider, vendorExternalOrderId: externalOrderId } = identity;
  const key = trackingOrderKey(identity, submission.vendorExternalOrderId);
  const identityKey = crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const guardedWrite = guardedVendorTrackingWrite(submission, poll);
  let requestedAt;

  async function apply(tracking, guardKey) {
    // A cancellation during the vendor request must also prevent the follow-up timestamp write.
    if (!pending && await orderCancelled()) {
      requestedAt = null;
      return { applied: false, reason: 'NO_LONGER_ELIGIBLE' };
    }
    let observed;
    if (poll) {
      const fresh = await vendorSubmissionPublic.getById(payload.vendorSubmissionId, undefined, { forTracking: true });
      if ((!pending || pending.shipmentStatus !== shipmentStatuses.CANCELLED) && fresh?.status !== 'SUBMITTED') {
        return { reason: 'NO_LONGER_ELIGIBLE' };
      }
      if (!pending) observed = await repository.findActiveByVendorSubmission(payload.vendorSubmissionId);
      if (!pending && shouldSkipShipment(observed)) {
        return { reason: 'NO_LONGER_ELIGIBLE' };
      }
      const latest = deriveTrackingIdentity(fresh);
      if ((pending && pending.identity !== identityKey) || Object.keys(identity).some(key => latest[key] !== identity[key])) return { reason: 'IDENTITY_CHANGED' };
      if (!await poll.renew()) return { reason: 'LEASE_LOST' };
    }
    const shipmentStatus = normalizeShipmentStatus(
      tracking.shipmentStatus || tracking.vendorStatus || tracking.rawStatus,
    );
    const observedDispatchedAt = pending ? pending.observedDispatchedAt : dispatchObservation(tracking);
    const normalizedTracking = { ...tracking, ...resolveTrackingService(provider, tracking), shipmentStatus, observedDispatchedAt };
    if (poll && !pending) {
      const shippedAt = asDateOrNull(tracking.shippedAt);
      const saved = await poll.remember({
        observedDispatchedAt,
        identity: identityKey, guardKey, observed: trackingFingerprint(observed || {}),
        ...(observed?.awaitingVendorTracking && { awaitingVendorTracking: true }),
        provider, shipmentStatus, vendorOrderCode: tracking.vendorOrderCode, trackingNumber: tracking.trackingNumber,
        carrier: normalizedTracking.carrier, trackingUrl: tracking.trackingUrl, vendorShipMethod: normalizedTracking.vendorShipMethod,
        shippedAt: shippedAt && Number.isFinite(shippedAt.getTime()) ? shippedAt : null,
        reportedShippedAt: tracking.reportedShippedAt && Number.isFinite(Date.parse(tracking.reportedShippedAt))
          ? new Date(tracking.reportedShippedAt) : null,
        vendorShipDate: tracking.vendorShipDate || null,
      });
      if (!saved) return { reason: 'LEASE_LOST' };
    }
    if (pending) {
      const current = await repository.findActiveByVendorSubmission(payload.vendorSubmissionId);
      if (pending.awaitingVendorTracking && !current?.awaitingVendorTracking) return { reason: 'NO_LONGER_ELIGIBLE' };
      if (current) {
        if (current.status === shipmentStatuses.CANCELLED) {
          if (pending.shipmentStatus === shipmentStatuses.CANCELLED && submission.status === 'SUBMITTED') {
            await syncWorkbenchShipment(current, guardedWrite);
            await applyStatusEffects(current, authContext, guardedWrite);
          }
          return { reason: 'NO_LONGER_ELIGIBLE' };
        }
        if (current.awaitingVendorTracking) {
          if (pending.observed !== trackingFingerprint(current)) return { reason: 'SHIPMENT_CHANGED' };
          if (current.marketplaceConfirmationStatus === 'SUBMITTED') return { reason: 'AWAITING_MARKETPLACE_RESULT' };
        } else {
          await syncWorkbenchShipment(current, guardedWrite);
          if (current.status === shipmentStatuses.SHIPPED && current.trackingNumber) {
            await repairTrackingSideEffects(current, current.carrier, current.trackingNumber, authContext, guardedWrite);
            const matchesUpdate = pending.trackingNumber && current.trackingNumber === pending.trackingNumber
              && current.carrier === (pending.carrier || provider)
              && (!pending.vendorShipMethod || current.vendorShipMethod === pending.vendorShipMethod)
              && (current.trackingUrl || null) === (pending.trackingUrl || null);
            if (!matchesUpdate && pending.observed !== trackingFingerprint(current)) {
              return { reason: 'NO_LONGER_ELIGIBLE' };
            }
          } else if (current.status === shipmentStatuses.TRACKING_PENDING) {
            await repairTrackingPendingTransition(current, guardedWrite);
          } else if (current.status === pending.shipmentStatus) {
            await applyStatusEffects(current, authContext, poll);
          } else if (!terminalShipmentStatuses.has(current.status) && pending.observed !== trackingFingerprint(current)) {
            return { reason: 'SHIPMENT_CHANGED' };
          }
          if (terminalShipmentStatuses.has(current.status)) return { reason: 'NO_LONGER_ELIGIBLE' };
        }
      }
    }
    if (provider === 'MERCHIZE') {
      if (tracking.vendorOrderCode) {
        await writeShipment(guardedWrite, vendorSubmissionPublic.recordVendorOrderCode,
          payload.vendorSubmissionId, submission.shopId, externalOrderId, tracking.vendorOrderCode);
      }
      const recorded = await writeShipment(guardedWrite, repository.recordVendorOrderIdentity,
        payload.vendorSubmissionId, submission.shopId, externalOrderId,
        tracking.vendorOrderCode || null, identity.orderExternalOrderId || null);
      if (!recorded && await repository.findActiveByVendorSubmission(payload.vendorSubmissionId)) {
        throw conflict('Shipment vendor order identity changed; recheck required');
      }
    }
    const application = await applyTrackingUpdate(payload.vendorSubmissionId, {
      ...normalizedTracking,
      provider,
      note: `Vendor tracking recheck: ${provider}`,
      source: 'POLL',
    }, authContext, guardedWrite);

    if (!poll && application.reason === 'SHIPMENT_CANCELLED') {
      throw conflict('Shipment is cancelled; tracking was not updated. Restore the shipment before rechecking.', {
        reason: 'SHIPMENT_CANCELLED',
      });
    }

    return {
      provider,
      externalOrderId,
      vendorSubmissionId: payload.vendorSubmissionId,
      tracking: normalizedTracking,
      ...application,
    };
  }

  try {
    if (pending) {
      return pending.guardKey
        ? await withClientGuard(provider, pending.guardKey, () => apply(pending))
        : await apply(pending);
    }
    if (savedLabel) {
      const { trackingNumber, carrier, trackingUrl, vendorShipMethod, vendorShipDate, reportedShippedAt, vendorOrderCode } = savedLabel;
      return await apply({ trackingNumber, carrier, trackingUrl, vendorShipMethod, vendorShipDate, reportedShippedAt, vendorOrderCode });
    }
    const result = await fetchVendorTracking(identity, {
      lookups: batch.lookups, snapshot, key, submittedAt: submission.submittedAt,
      onRequest: () => { requestedAt = new Date(); },
      waitForAdmission: !poll,
      vendorOrderCode: submission.vendorOrderCode,
      dateFrom: asDateOrNull(payload.dateFrom),
      dateTo: asDateOrNull(payload.dateTo),
    }, apply);
    // An unchanged primary can still have bundle members waiting for their tracking.
    const canApplyToSiblings = result.applied || result.reason === 'TRACKING_UNCHANGED';
    if (!poll && !siblingOf && canApplyToSiblings && result.tracking?.trackingNumber && !batch.expanded?.has(key)) {
      batch.expanded ||= new Set();
      batch.expanded.add(key);
      const siblings = await vendorSubmissionPublic.listTrackingSiblingIds(submission);
      for (const id of new Set([...siblings, ...(snapshot?.bundledSubmissionIds || [])])) {
        if (String(id) === String(payload.vendorSubmissionId) || batch.selected?.has(String(id))) continue;
        try {
          await recheckVendorTracking({ vendorSubmissionId: String(id) }, authContext, null, batch, { key, trackingNumber: result.tracking.trackingNumber });
        } catch (error) {
          logger.warn('shipment_sibling_recheck_failed', { vendorSubmissionId: id, code: error.code });
        }
      }
    }
    return result;
  } catch (error) {
    if (error.manualAllocation) {
      const current = await repository.findActiveByVendorSubmission(payload.vendorSubmissionId);
      return { applied: false, reason: MANUAL_TRACKING_ALLOCATION_REQUIRED, shipment: current ? toShipmentDto(current) : null };
    }
    if (error.details?.reason === 'NO_LONGER_ELIGIBLE') return { applied: false, reason: 'NO_LONGER_ELIGIBLE' };
    throw error;
  } finally {
    if (requestedAt) {
      await writeShipment(guardedWrite, repository.touchLastCheckedAtByVendorSubmission, payload.vendorSubmissionId, requestedAt).catch(() => {});
    }
  }
}

async function recheckAuthorizedShipment(shipment, authContext, batch) {
  if (shipment.provider === 'MANUAL') return { applied: false, reason: 'MANUAL' };
  try {
    return await recheckVendorTracking({ vendorSubmissionId: String(shipment.vendorSubmissionId) }, authContext, null, batch);
  } catch (error) {
    if (error.details?.reason !== MANUAL_TRACKING_ALLOCATION_REQUIRED) throw error;
    return {
      applied: false,
      reason: MANUAL_TRACKING_ALLOCATION_REQUIRED,
      shipment: toShipmentDto(shipment),
    };
  }
}

async function reviewShippedVendorRefund(shipment, adjustment, authContext) {
  if (!authContext || authContext.tokenType === 'EXTENSION') throw forbidden();
  if (!SUPPORTED_TRACKING_PROVIDERS.includes(shipment.provider) || shipment.status !== shipmentStatuses.SHIPPED) {
    throw conflict('Only shipped orders with supported vendor integrations are eligible');
  }
  if (!authPublic.canAccessScope(authContext, 'FINANCE:WRITE', {
    scopeType: SHOP_SCOPE_TYPE, scopeId: String(shipment.shopId),
  })) throw forbidden();

  const itemId = String(shipment.orderItemId);
  const allowed = await orderPublic.personalSellerItemIds(authContext, shipmentPermissions.WRITE);
  if (allowed !== undefined && !allowed.map(String).includes(itemId)) throw forbidden();
  await require('../../finance/public').assertVendorRefundAccess(itemId, shipment.shopId, authContext);

  const submissionId = String(shipment.vendorSubmissionId);
  const submission = await vendorSubmissionPublic.getById(submissionId, undefined, { forTracking: true });
  if (!submission || String(submission.shopId) !== String(shipment.shopId)
    || submission.provider !== shipment.provider || submission.status !== 'SUBMITTED'
    || String(submission.orderItemId) !== String(shipment.orderItemId)) {
    throw conflict('Vendor submission is no longer eligible for refund review');
  }
  assertCanAccessShop(submission.shopId, shipmentPermissions.WRITE, authContext);
  const identity = deriveTrackingIdentity(submission);
  return fetchVendorTracking(identity, {
    lookups: new Map(), snapshot: submission.payloadSnapshot,
    key: trackingOrderKey(identity, submission.vendorExternalOrderId),
    waitForAdmission: true, vendorOrderCode: submission.vendorOrderCode, reviewOrderStatus: true,
  }, async tracking => {
    if (tracking.provider !== identity.provider || tracking.externalOrderId !== identity.vendorExternalOrderId) {
      throw conflict('Vendor order identity does not match the shipment');
    }
    const current = await repository.findActiveByVendorSubmission(submissionId);
    if (current?.status !== shipmentStatuses.SHIPPED || String(current._id) !== String(shipment._id)
      || String(current.orderItemId) !== itemId || String(current.shopId) !== String(shipment.shopId)) {
      throw conflict('Shipment is no longer eligible for refund review');
    }
    const refund = await vendorSubmissionPublic.reviewVendorRefund(submissionId, {
      ...tracking, vendorExternalOrderId: submission.vendorExternalOrderId,
    }, adjustment, authContext);
    return { applied: false, reason: 'VENDOR_REFUND_REVIEW', tracking, refund, shipment: toShipmentDto(current) };
  });
}

async function recheckShipment(shipmentId, authContext, payload = {}) {
  const shipment = await loadShipment(shipmentId);
  assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
  if (payload.refundReview) return reviewShippedVendorRefund(shipment, payload.refundReview.adjustment, authContext);
  return recheckAuthorizedShipment(shipment, authContext);
}

async function recheckSelectedShipments(shipmentIds, authContext, pendingProvider, { onResult, selectedSubmissionIds } = {}) {
  const shipments = await repository.findByIds(shipmentIds);
  const shipmentsById = new Map(shipments.map(shipment => [String(shipment._id), shipment]));
  if (!onResult) {
    for (const shipmentId of shipmentIds) {
      const shipment = shipmentsById.get(shipmentId);
      if (!shipment) throw notFound('Shipment not found');
      assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
    }
  }

  const batch = { lookups: new Map(), selected: selectedSubmissionIds || new Set(shipments.map(row => String(row.vendorSubmissionId))) };
  const items = [];
  for (const shipmentId of shipmentIds) {
    const shipment = shipmentsById.get(shipmentId);
    let item;
    try {
      if (!shipment) throw notFound('Shipment not found');
      if (onResult) assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
      const provisional = shipment.awaitingVendorTracking && shipment.status === shipmentStatuses.SHIPPED
        && shipment.marketplaceConfirmationStatus !== 'SUBMITTED';
      if (pendingProvider && (shipment.provider !== pendingProvider || (!provisional && shipment.status !== shipmentStatuses.TRACKING_PENDING))) {
        item = { shipmentId, status: 'SKIPPED', reason: 'NO_LONGER_PENDING_FOR_PROVIDER' };
      } else if (terminalShipmentStatuses.has(shipment.status)) {
        item = { shipmentId, status: 'SKIPPED', reason: `SHIPMENT_${shipment.status}` };
      } else {
        const { applied, reason } = await recheckAuthorizedShipment(shipment, authContext, batch);
        item = { shipmentId, status: applied ? 'APPLIED' : 'SKIPPED', ...(reason && { reason }) };
      }
    } catch (error) {
      logger.warn('shipment_selected_recheck_failed', {
        shipmentId,
        requestId: authContext?.auditContext?.requestId,
        code: error?.code || errorCodes.INTERNAL_SERVER_ERROR,
      });
      item = { shipmentId, status: 'FAILED', reason: 'TRACKING_RECHECK_FAILED' };
    }
    items.push(item);
    if (onResult) await onResult(item);
  }
  return { items };
}

function compactBatchError(error) {
  return {
    errorCode: error?.code || errorCodes.INTERNAL_SERVER_ERROR,
    reason: error?.message || 'Tracking recheck failed',
  };
}

function shouldSkipShipment(shipment) {
  if (!shipment) return false;
  if ([shipmentStatuses.DELIVERED, shipmentStatuses.RETURNED, shipmentStatuses.CANCELLED].includes(shipment.status)) {
    return true;
  }
  return !shipment.awaitingVendorTracking && shipment.status !== shipmentStatuses.TRACKING_PENDING
    && Boolean(shipment.trackingNumber?.trim());
}

async function recheckSubmittedVendorTracking(query = {}, authContext) {
  if (query.perVendor && !query.provider) {
    if (query.shopId) {
      assertCanAccessShop(query.shopId, shipmentPermissions.WRITE, authContext);
    }
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
    const combined = { checked: 0, applied: 0, skipped: 0, failed: 0, items: [] };
    for (const provider of SUPPORTED_TRACKING_PROVIDERS) {
      const res = await recheckSubmittedVendorTracking({
        ...query,
        provider,
        perVendor: false,
        limit,
      }, authContext);
      combined.checked += res.checked;
      combined.applied += res.applied;
      combined.skipped += res.skipped;
      combined.failed += res.failed;
      combined.items.push(...res.items);
    }
    return combined;
  }

  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  const listQuery = {
    provider: query.provider ? String(query.provider).trim().toUpperCase() : undefined,
    limit,
  };
  if (query.shopId) {
    assertCanAccessShop(query.shopId, shipmentPermissions.WRITE, authContext);
    listQuery.shopId = query.shopId;
  } else if (!authContext?.system && !hasPermission(authContext, shipmentPermissions.WRITE)) {
    const shopIds = scopedShopIds(authContext, shipmentPermissions.WRITE);
    if (!shopIds.length) {
      return { checked: 0, applied: 0, skipped: 0, failed: 0, items: [] };
    }
    listQuery.shopIds = shopIds;
  }

  const submissions = await vendorSubmissionPublic.listSubmittedForTracking(listQuery, {
    ...(authContext || {}),
    system: true,
    source: authContext?.source || 'SHIPMENT_TRACKING_RECHECK_BATCH',
  });

  const batch = { lookups: new Map(), selected: new Set(submissions.map(row => String(row.id))) };
  const items = [];
  for (const submission of submissions) {
    const base = {
      vendorSubmissionId: submission.id,
      provider: submission.provider,
      externalOrderId: submission.vendorExternalOrderId,
    };

    if (!submission.provider || !submission.vendorExternalOrderId) {
      items.push({ ...base, status: 'SKIPPED', reason: 'MISSING_VENDOR_TRACKING_REF' });
      continue;
    }

    const existingShipment = await repository.findActiveByVendorSubmission(submission.id);
    if (shouldSkipShipment(existingShipment)) {
      let reason = 'SHIPMENT_DELIVERED';
      if (existingShipment.status === shipmentStatuses.RETURNED) {
        reason = 'SHIPMENT_RETURNED';
      } else if (existingShipment.status === shipmentStatuses.CANCELLED) {
        reason = 'SHIPMENT_CANCELLED';
      } else if (existingShipment.status !== shipmentStatuses.DELIVERED) {
        reason = 'SHIPMENT_ALREADY_TRACKED';
      }
      items.push({
        ...base,
        status: 'SKIPPED',
        reason,
      });
      continue;
    }

    try {
      const result = await recheckVendorTracking({
        provider: submission.provider,
        vendorSubmissionId: submission.id,
      }, {
        ...(authContext || {}),
        system: authContext?.system || false,
        source: authContext?.source || 'SHIPMENT_TRACKING_RECHECK_BATCH',
      }, null, batch);
      items.push({
        ...base,
        status: result.applied ? 'APPLIED' : 'SKIPPED',
        reason: result.reason || null,
        shipmentId: result.shipment?.id || null,
        trackingNumber: result.tracking?.trackingNumber || null,
      });
    } catch (error) {
      items.push({
        ...base,
        status: error.trackingBusy ? 'SKIPPED' : 'FAILED',
        ...compactBatchError(error),
        ...(error.trackingBusy && { reason: 'VENDOR_BUSY_RETRY_LATER' }),
      });
    }
  }

  return {
    checked: submissions.length,
    applied: items.filter((item) => item.status === 'APPLIED').length,
    skipped: items.filter((item) => item.status === 'SKIPPED').length,
    failed: items.filter((item) => item.status === 'FAILED').length,
    items,
  };
}

async function listSummariesByOrderItemIds(orderItemIds = [], authContext) {
  const uniqueIds = [...new Set(orderItemIds.map(String).filter(Boolean))];
  uniqueIds.forEach((orderItemId) => assertValidObjectId(orderItemId, 'orderItemId'));
  const shipments = await repository.listByOrderItemIds(uniqueIds);
  if (authContext) {
    await Promise.all(shipments.map(shipment => assertCanReadShipment(shipment, authContext)));
  }
  return shipments.map(toShipmentSummaryDto);
}

async function summarizeShipments(query = {}, authContext) {
  const scopedQuery = await scopedReadQuery(query, authContext);
  if (!scopedQuery) {
    return {
      total: 0,
      trackingPending: 0,
      shipped: 0,
      delivered: 0,
      exception: 0,
      cancelled: 0,
      byStatus: {},
      byCarrier: [],
    };
  }
  const summary = await repository.summarize(await withSearch(scopedQuery));
  return {
    total: summary.total || 0,
    trackingPending: summary.byStatus?.[shipmentStatuses.TRACKING_PENDING] || 0,
    shipped: summary.byStatus?.[shipmentStatuses.SHIPPED] || 0,
    delivered: summary.byStatus?.[shipmentStatuses.DELIVERED] || 0,
    exception: summary.byStatus?.[shipmentStatuses.EXCEPTION] || 0,
    cancelled: summary.byStatus?.[shipmentStatuses.CANCELLED] || 0,
    byStatus: summary.byStatus || {},
    byCarrier: summary.byCarrier || [],
  };
}

async function summarizeShippedByOrderItemIds(orderItemIds = []) {
  const uniqueIds = [...new Set(orderItemIds.map(String).filter(Boolean))];
  uniqueIds.forEach((orderItemId) => assertValidObjectId(orderItemId, 'orderItemId'));
  return repository.summarizeShippedByOrderItemIds(uniqueIds);
}

async function findByIds(shipmentIds) {
  return repository.findByIds(shipmentIds);
}

async function findReadyForMarketplaceUpload(shopId, options = {}) {
  return repository.findReadyForMarketplaceUpload(shopId, options);
}

async function findShippedByShop(shopId, options = {}) {
  return repository.findShippedByShop(shopId, options);
}

async function updateMarketplaceConfirmationStatus(shipmentId, { status, expectedStatus }, authContext) {
  if (!authContext || authContext.tokenType === 'EXTENSION') throw forbidden();
  const shipment = await loadShipment(shipmentId);
  assertCanAccessShop(shipment.shopId, shipmentPermissions.WRITE, authContext);
  const current = shipment.marketplaceConfirmationStatus || 'PENDING';
  if (current !== expectedStatus) throw conflict('Marketplace confirmation status changed; refresh and try again');
  if (current === status) return toShipmentDto(shipment);
  if (shipment.awaitingVendorTracking && current === 'SUBMITTED') throw conflict('Wait for the current Amazon upload to finish');
  const updated = await repository.updateMarketplaceConfirmationIfCurrent(shipmentId, expectedStatus, {
    marketplaceConfirmationStatus: status, marketplaceConfirmedAt: status === 'CONFIRMED' ? new Date() : null,
    ...(shipment.trackingChanged && status === 'CONFIRMED' && { trackingChanged: false }),
  });
  if (!updated) throw conflict('Marketplace confirmation status changed; refresh and try again');
  await recordShipmentOperation({ action: 'MARKETPLACE_CONFIRMATION_MANUALLY_UPDATED', shipment: updated, authContext,
    changes: { marketplaceConfirmationStatus: { from: current, to: status } } });
  return toShipmentDto(updated);
}

async function updateMarketplaceConfirmation(shipmentIds, data) {
  return repository.updateMarketplaceConfirmation(shipmentIds, data);
}

module.exports = {
  previewManualTracking,
  updateManualTracking,
  applyTrackingUpdate,
  cancelShippedForVendorRematch,
  cancelUntrackedForVendorRematch,
  createFromVendorSubmission,
  exportShipmentsCsv,
  getShipment,
  getShipmentByOrderItem,
  hasTrackingHistoryForOrderItem,
  guardedVendorTrackingWrite,
  findByIds,
  findReadyForMarketplaceUpload,
  findShippedByShop,
  findAmazonPendingPreviewCandidates: repository.findAmazonPendingPreviewCandidates,
  summarizeAmazonPendingPreview: repository.summarizeAmazonPendingPreview,
  updateMarketplaceConfirmation,
  updateMarketplaceConfirmationStatus,
  listShipments,
  listTrackingOrders,
  listSummariesByOrderItemIds,
  recheckSelectedShipments,
  recheckSubmittedVendorTracking,
  recheckVendorTracking,
  recheckShipment,
  shouldSkipShipment,
  summarizeShippedByOrderItemIds,
  summarizeShipments,
  updateStatus,
  updateTracking,
};
