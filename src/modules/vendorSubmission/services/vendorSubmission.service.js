const { matchesVendorItems, persistSubmittedVendorCost } = require('./vendorOrderCost.service');
const { allocateSubmittedOrderCost } = require('./vendorCostAllocation.service');
const { isDeepStrictEqual } = require('node:util');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const logger = require('../../../shared/utils/logger');
const { withDistributedLock } = require('../../../shared/utils/distributedLock');
const config = require('../../../config');
const crypto = require('crypto');
const authPublic = require('../../auth/public');
const auditPublic = require('../../audit/public');
const notificationPublic = require('../../notification/public');
const orderPublic = require('../../order/public');
const productionPublic = require('../../production/public');
const mediaPublic = require('../../media/public');
const vendorPublic = require('../../vendor/public');
const { assertOutboundAllowed } = require('../../../shared/utils/outboundPolicy');
const submitRegistry = require('./submitAdapters/registry');
const vendorOrderId = require('./vendorOrderId.service');
const {
  vendorSubmissionPermissions,
  vendorSubmissionStatuses,
} = require('../constants/vendorSubmission.constants');
const repository = require('../repositories/vendorSubmission.repository');
const {
  stripUnsafe,
  toPaginatedResponse,
  toPayloadPreviewDto,
  toVendorSubmissionDto,
} = require('../dtos/vendorSubmission.dto');

const { verifiedRematch, getVendorCaseSignals, isOutOfStock, reasons, vendorIdOf } = require('./submissionCaseSignals');

const SHOP_SCOPE_TYPE = 'shop';
const VENDOR_OUTPUT_URL_TTL_SECONDS = 7 * 24 * 3600;

function snapshotId(reference) {
  return String(reference?._id || reference?.id || '');
}

async function assertCurrentVendorSelection(submission, retryingBlockedTask = false) {
  const tasks = await productionPublic.getTasksByOrderId(submission.orderId, { system: true });
  const byTask = new Map(tasks.map((task) => [snapshotId(task), task]));
  const snapshot = submission.payloadSnapshot || {};
  const matches = (taskId, productId, centerId, sku) => {
    const task = byTask.get(String(taskId || ''));
    const repair = retryingBlockedTask && task && String(taskId) === String(submission.productionTaskId)
      && String(task.orderItemId) === String(submission.orderItemId) && productionPublic.isReadyExceptCase(task);
    if (!task || (task.status !== 'READY_TO_SEND_VENDOR' && !repair)) {
      throw conflict('Production task is no longer ready for dispatch');
    }
    const product = task?.vendorProductSnapshot || task?.vendorProduct;
    const center = task?.vendorCostCenterSnapshot || task?.vendorCostCenter;
    return productId && snapshotId(product) === productId
      && (centerId ? snapshotId(center) === centerId : sku && center?.sku === sku);
  };
  const primaryMatches = matches(
    submission.productionTaskId,
    snapshotId(snapshot.vendorProduct) || String(submission.vendorProductId || ''),
    snapshotId(snapshot.vendorCostCenter) || String(submission.vendorCostCenterId || ''),
  );
  const bundleMatches = (snapshot.bundledItems || []).every((item) => matches(
    item.production?.taskId, snapshotId(item.vendorProduct), snapshotId(item.vendorCostCenter),
  ));
  const fulfillmentGroupMatches = (snapshot.fulfillmentOrder?.items || []).every((item) => matches(
    item.metadata?.productionTaskId, String(item.costCenterSnapshot?.vendorProductId || ''),
    null, item.costCenterSnapshot?.vendorProductSKU,
  ));
  if (!primaryMatches || !bundleMatches || !fulfillmentGroupMatches) {
    throw conflict('Vendor selection changed before dispatch. Refresh the production task and rebuild the submission.', {
      reason: 'VENDOR_SELECTION_CHANGED', submissionId: String(submission._id || submission.id),
    });
  }
}

async function withCurrentVendorSelection(submission, update, retryingBlockedTask = false) {
  if (!config.mapping.manualApplyJobsEnabled) {
    if (retryingBlockedTask) await assertCurrentVendorSelection(submission, true);
    return update();
  }
  if (!config.redis.enabled) throw conflict('Vendor selection lock is unavailable. Try again.');
  const result = await withDistributedLock(`manual-vendor-selection:${String(submission.orderId)}`, async () => {
    const mappingPublic = require('../../mapping/public');
    if (await mappingPublic.isVendorSelectionSyncPending(submission.orderId)) {
      throw conflict('Vendor selection is still being synchronized. Try again after it completes.');
    }
    try {
      await assertCurrentVendorSelection(submission, retryingBlockedTask);
    } catch (error) {
      if (error.details?.reason === 'VENDOR_SELECTION_CHANGED') {
        const mode = caseMode('VENDOR_SELECTION_CHANGED', submission.shopId);
        if (mode === 'live') {
          const stale = await repository.recordSelectionChange(submission);
          if (stale) await reconcileSubmission(stale);
        } else if (mode === 'shadow') {
          const signals = getVendorCaseSignals({ _id: submission.orderId, shopId: submission.shopId },
            [{ ...submission, selectionChangedAt: new Date() }]);
          await orderPublic.reconcileOrderCases(signals, { mode });
        }
      }
      throw error;
    }
    return { updated: await update() };
  });
  if (!result) throw conflict('Vendor selection is being updated. Try again.');
  return result.updated;
}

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

function moneyToMinorUnits(value) {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

function extractVendorCost(provider, response) {
  if (String(provider || '').toUpperCase() !== 'MANGOTEE') return null;
  const data = response?.data || response?.result || response || {};
  const vendorBaseCostAmount = moneyToMinorUnits(data.subtotal);
  return {
    vendorBaseCostAmount,
    baseCostAmount: vendorBaseCostAmount,
    shippingAmount: moneyToMinorUnits(data.shipping_fee),
    taxAmount: moneyToMinorUnits(data.ioss_fee ?? data.tax),
    additionalFeesAmount: moneyToMinorUnits(data.box_fee),
    totalAmount: moneyToMinorUnits(data.total),
    currency: String(data.currency || 'USD').toUpperCase(),
    source: 'MANGOTEE_ORDER_RESPONSE',
    capturedAt: new Date(),
  };
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function hasPermission(authContext = {}, permission) {
  const permissions = authContext.permissions || [];
  return permissions.includes(permission) || (
    permission === vendorSubmissionPermissions.READ
    && permissions.includes(vendorSubmissionPermissions.WRITE)
  );
}

function assertCanAccessShop(shopId, permission, authContext) {
  if (authContext?.system) return;
  if (!authContext || hasPermission(authContext, permission)) return;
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

function isDuplicateKey(error) {
  return error && error.code === 11000;
}

async function attachVendorAssetUrls(fileChecks = []) {
  return Promise.all((fileChecks || []).map(async (check) => {
    const outputAssetId = check.outputAssetId || null;
    if (!outputAssetId) return check;
    return {
      ...check,
      outputVendorUrl: await mediaPublic.getPublicAssetUrl(outputAssetId, { expiresIn: VENDOR_OUTPUT_URL_TTL_SECONDS }),
    };
  }));
}

async function attachListingVendorUrl(listing, options = {}) {
  if (!listing?.previewAssetId) return listing || null;
  const expiresIn = options.expiresIn || 24 * 3600;
  return {
    ...listing,
    previewVendorUrl: await mediaPublic.getPublicAssetUrl(listing.previewAssetId, { expiresIn }),
  };
}

async function refreshSubmissionVendorUrls(submission) {
  const snapshot = submission?.payloadSnapshot;
  if (!snapshot) return submission;
  let fileChecks = snapshot.fileChecks;
  let listing = snapshot.listing;
  let bundledItems = snapshot.bundledItems;
  let changed = false;
  if (Array.isArray(fileChecks) && fileChecks.length) {
    fileChecks = await attachVendorAssetUrls(fileChecks);
    changed = true;
  }
  if (listing && listing.previewAssetId) {
    listing = await attachListingVendorUrl(listing, { expiresIn: 24 * 3600 });
    changed = true;
  }
  if (Array.isArray(bundledItems) && bundledItems.length) {
    bundledItems = await Promise.all(bundledItems.map(async (itemSnapshot) => {
      let itemFiles = itemSnapshot.fileChecks;
      let itemListing = itemSnapshot.listing;
      if (Array.isArray(itemFiles) && itemFiles.length) {
        itemFiles = await attachVendorAssetUrls(itemFiles);
      }
      if (itemListing && itemListing.previewAssetId) {
        itemListing = await attachListingVendorUrl(itemListing, { expiresIn: 24 * 3600 });
      }
      return { ...itemSnapshot, fileChecks: itemFiles, listing: itemListing };
    }));
    changed = true;
  }
  if (!changed) return submission;
  return {
    ...submission,
    payloadSnapshot: {
      ...snapshot,
      fileChecks,
      listing,
      ...(bundledItems ? { bundledItems } : {}),
    },
  };
}

async function updateReadySnapshot(submissionId, payloadSnapshot, version) {
  const expected = Number.isInteger(version) ? [null, { __v: version }] : [];
  const updated = await repository.transitionStatus(submissionId, [vendorSubmissionStatuses.READY], { payloadSnapshot }, ...expected);
  if (!updated) throw conflict('Vendor submission changed before dispatch');
  return updated;
}

async function refreshSubmissionOrderSnapshot(submission, currentOrder) {
  const snapshot = submission.payloadSnapshot || {};
  if (!currentOrder && snapshot.orderSnapshot?.shippingAddress) return submission;
  const order = currentOrder || await orderPublic.findById(submission.orderId);
  if (!order?.shippingAddress) return submission;
  const nextSnapshot = {
    ...snapshot,
    orderSnapshot: stripUnsafe({
      ...(snapshot.orderSnapshot || {}),
      id: String(order.id || order._id || submission.orderId),
      externalOrderId: order.externalOrderId || snapshot.externalOrderId || null,
      buyer: order.buyer || null,
      shippingAddress: order.shippingAddress,
      shippingService: order.shippingService || null,
    }),
  };
  return updateReadySnapshot(submission._id || submission.id, nextSnapshot, submission.__v);
}

function twinklprintAmazonShipping(order, address) {
  const level = String(order.shippingService?.level || '').trim().toLowerCase();
  if (level === 'expedited') return { method: 'Priority', rate: 'priorityShipping' };
  if (level === 'standard') {
    const domestic = String(address?.countryCode || '').trim().toUpperCase() === 'US';
    return { method: 'Standard', rate: domestic ? 'domesticShipping' : 'internationalShipping' };
  }
  throw validationError('Amazon shipping service is missing or unsupported for TwinklPrint');
}

async function refreshSubmissionVendorCostCenter(submission, provider, twinklprintShipping) {
  const snapshot = submission.payloadSnapshot || {};
  const snapshots = [snapshot, ...(snapshot.bundledItems || [])];
  const ids = [...new Set(snapshots
    .filter((item) => provider === 'TWINKLPRINT' || !item.vendorCostCenter?.sku)
    .map((item) => item.vendorCostCenter?.id || item.vendorCostCenter?._id)
    .filter(Boolean).map(String))];
  if (!ids.length) {
    if (twinklprintShipping) throw validationError('Cannot verify TwinklPrint shipping without a cost center');
    return submission;
  }
  const rows = await vendorPublic.listActiveVendorCostCentersByIds(ids);
  const byId = new Map((rows || []).map((row) => [String(row.id || row._id), row]));
  const refresh = (item) => {
    const current = item.vendorCostCenter;
    if (current?.sku && provider !== 'TWINKLPRINT') return item;
    const row = byId.get(String(current?.id || current?._id));
    if (provider === 'TWINKLPRINT') {
      if (!row?.metadata?.twinklprint?.printTech || (current.sku && current.sku !== row.sku)) {
        throw validationError('Refresh the TwinklPrint catalog and verify SKU availability before submitting');
      }
      if (twinklprintShipping && !(row[twinklprintShipping.rate]?.economyAmount > 0)) {
        throw validationError(`TwinklPrint ${twinklprintShipping.method} shipping is unavailable for SKU ${row.sku}`);
      }
      return { ...item, vendorCostCenter: { ...current, sku: row.sku, printMethod: row.printMethod,
        metadata: { twinklprint: { printTech: row.metadata.twinklprint.printTech } } } };
    }
    if (!row) return item;
    return { ...item, vendorCostCenter: {
      ...stripUnsafe(row), id: String(row.id || row._id), _id: String(row.id || row._id),
    } };
  };
  const nextSnapshot = {
    ...refresh(snapshot),
    ...(snapshot.bundledItems ? { bundledItems: snapshot.bundledItems.map(refresh) } : {}),
  };
  return updateReadySnapshot(submission._id || submission.id, nextSnapshot, submission.__v);
}

async function snapshotFromTask(task) {
  return stripUnsafe({
    orderSnapshot: task.orderSnapshot || task.order || null,
    orderItem: task.orderItem || null,
    listing: await attachListingVendorUrl(task.listing),
    internalTemplate: task.internalTemplate || null,
    vendorProduct: task.vendorProduct || null,
    vendorCostCenter: task.vendorCostCenter || null,
    fulfillQty: task.fulfillQty || 1,
    fileChecks: await attachVendorAssetUrls(task.fileChecks || []),
    production: {
      taskId: task.id,
      status: task.status,
      scaleStatus: task.scaleStatus,
      qcStatus: task.qcStatus,
      blockers: task.blockers || [],
      readyAt: task.readyAt || null,
    },
  });
}

function statusHistoryEntry(status, authContext, reason = null) {
  return {
    status,
    actorId: authContext?.accountId || null,
    reason,
    at: new Date(),
  };
}

function appendStatusHistory(submission = {}, status, authContext, reason = null) {
  return [
    ...(submission.statusHistory || []),
    statusHistoryEntry(status, authContext, reason),
  ];
}

function auditSource(authContext = {}) {
  if (authContext.import) return 'IMPORT';
  if (authContext.worker) return 'WORKER';
  if (authContext.system) return 'SYSTEM';
  if (['HTTP', 'WORKER', 'SYSTEM', 'IMPORT'].includes(authContext.source)) return authContext.source;
  return 'HTTP';
}

function auditActor(authContext = {}) {
  const internal = authContext.system || authContext.worker || authContext.import;
  return {
    actorType: internal ? 'SYSTEM' : (authContext.accountId ? 'ACCOUNT' : 'SYSTEM'),
    actorAccountId: internal ? null : (authContext.accountId || null),
  };
}

function productionHandoffContext(authContext = {}) {
  return {
    ...authContext,
    system: true,
    source: 'VENDOR_SUBMISSION',
    auditActorType: auditActor(authContext).actorType,
    auditSource: auditSource(authContext),
  };
}

function auditMutationIdentity(entity = {}, authContext = {}) {
  const lastHistory = Array.isArray(entity.statusHistory) ? entity.statusHistory.at(-1) : null;
  const persistedTimestamp = entity.updatedAt
    || lastHistory?.at
    || entity.createdAt
    || entity.submittedAt
    || entity.failedAt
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

async function recordSubmissionOperation({ action, submission, authContext = {}, changes = null, metadata = {}, session }) {
  const entityId = String(submission._id || submission.id);
  try {
    await auditPublic.record({
      ...auditActor(authContext),
      actorSnapshot: {},
      action,
      entityType: 'VENDOR_SUBMISSION',
      entityId,
      scopeType: 'SHOP',
      scopeId: String(submission.shopId),
      outcome: 'SUCCEEDED',
      source: auditSource(authContext),
      requestId: authContext.auditContext?.requestId || null,
      ipAddress: authContext.auditContext?.ipAddress || null,
      userAgent: authContext.auditContext?.userAgent || null,
      changes,
      metadata,
      deduplicationKey: `operations:${action.toLowerCase()}:${entityId}:${auditMutationIdentity(submission, authContext)}`,
    }, session ? { session } : {});
  } catch (error) {
    if (session) throw error;
    logger.warn('vendor_submission_audit_write_failed', { action, entityId, error });
  }
}

function caseMode(reason, shopId) {
  return orderPublic.getAutoCaseMode?.(reason, shopId) || 'off';
}

async function reconcileSubmission(expected) {
  if (!reasons.some(reason => caseMode(reason, expected.shopId) !== 'off')) return;
  const row = await repository.findCaseSubmission(expected._id || expected.id);
  if (!row || row.status !== expected.status
    || (expected.submitAttemptCount != null && expected.submitAttemptCount !== row.submitAttemptCount)
    || (expected.orderItemId && String(expected.orderItemId) !== String(row.orderItemId))
    || (vendorIdOf(expected) && String(vendorIdOf(expected)) !== String(vendorIdOf(row)))) return;
  const rows = [row];
  if (row.replacesSubmissionId && row.status === 'SUBMITTED') {
    const prior = await repository.findCaseSubmission(row.replacesSubmissionId);
    if (prior) rows.push(prior);
  }
  const signals = getVendorCaseSignals({ _id: row.orderId, shopId: row.shopId }, rows);
  if (signals.length) await orderPublic.reconcileOrderCases(signals);
}

async function getRematchPredecessor(next, session) {
  if (caseMode('VENDOR_SELECTION_CHANGED', next.shopId) !== 'live') return null;
  const prior = await repository.latestForRematch(next.productionTaskId, session);
  return verifiedRematch(prior, next) ? prior : null;
}

function assertCurrentAddress(order) {
  if (order?.shippingAddress?.countryCode === 'US' && !['VALID', 'OVERRIDDEN'].includes(order.addressValidationStatus)) {
    throw conflict('Validate the current shipping address before retrying', { reason: 'CASE_BLOCKED' });
  }
}

async function assertDispatchAllowed(order, submission, action = 'SUBMIT') {
  let replacesSubmissionId;
  if (submission.replacesSubmissionId) {
    const prior = await repository.findCaseSubmission(submission.replacesSubmissionId);
    if (!verifiedRematch(prior, submission)) throw conflict('Vendor rematch requires review', { reason: 'CASE_BLOCKED' });
    replacesSubmissionId = prior._id;
    if (action === 'SUBMIT') action = 'REMAP';
  }
  if (await orderPublic.hasBlockingOrderCase(order, {
    orderItemId: submission.orderItemId, vendorSubmissionId: submission._id || submission.id, action, replacesSubmissionId,
  })) throw conflict('Resolve the open order case before submitting or retrying', { reason: 'CASE_BLOCKED' });
}

async function openVendorFailureCase(submission, selectionChanged = false) {
  const provider = submission.provider || 'Vendor';
  const outOfStock = isOutOfStock(submission);
  if (!selectionChanged) await reconcileSubmission(submission);
  const reasonCode = selectionChanged ? 'VENDOR_SELECTION_CHANGED' : outOfStock ? 'VENDOR_OUT_OF_STOCK' : 'VENDOR_SUBMIT_FAILED';
  if (caseMode(reasonCode, submission.shopId) === 'live') return;
  const reason = outOfStock ? 'Out of stock. Check availability or remap the item.' : 'Review the vendor response and item mapping before retrying.';
  await orderPublic.ensureOpenOrderCase({
    orderId: String(submission.orderId),
    orderItemId: String(submission.orderItemId),
    caseType: 'VENDOR_SUBMISSION',
    severity: 'HIGH',
    title: selectionChanged ? 'Vendor selection changed before dispatch' : `Vendor submission failed - ${provider}`,
    description: `${selectionChanged ? 'Check the current mapping and rebuild the submission.' : reason} Submission ${submission._id || submission.id}.`,
  }, { system: true, source: 'VENDOR_SUBMISSION' });
}

async function notifyOrderOwnerOfFailure(submission) {
  const submissionId = String(submission._id || submission.id);
  try {
    const order = await orderPublic.findById(submission.orderId);
    const recipients = [...new Set((order?.assignedStaffIds || []).filter(Boolean).map(String))];
    const version = submission.updatedAt ? new Date(submission.updatedAt).toISOString() : 'unknown';
    await Promise.all(recipients.map((recipientAccountId) => notificationPublic.notify({
      recipientAccountId,
      type: 'VENDOR_SUBMISSION_FAILED',
      title: 'Vendor submission failed',
      message: 'A vendor submission for your order failed and needs attention.',
      relatedResource: { type: 'vendorSubmission', id: submissionId },
      deduplicationKey: `VENDOR_SUBMISSION_FAILED:${submissionId}:${recipientAccountId}:${version}`,
    })));
  } catch (error) {
    logger.warn('vendor_submission_notification_failed', {
      submissionId,
      errorCode: error.code || errorCodes.INTERNAL_SERVER_ERROR,
    });
  }
}

async function loadSubmission(submissionId, find = repository.findById) {
  assertValidObjectId(submissionId, 'submissionId');
  const submission = await find(submissionId);
  if (!submission) throw notFound('Vendor submission not found');
  return submission;
}

async function listSubmissions(query = {}, authContext) {
  const scopedQuery = authContext ? await scopedReadQuery(query, authContext) : query;
  if (!scopedQuery) {
    return toPaginatedResponse({
      items: [],
      total: 0,
      page: query.page || 1,
      limit: query.limit || 20,
    });
  }
  return toPaginatedResponse(await repository.list(scopedQuery));
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

async function exportSubmissionsCsv(query = {}, authContext) {
  const result = await listSubmissions({ ...query, page: 1, limit: query.limit || 5000 }, authContext);
  return csvRows([
    [
      'Submission ID', 'Production task ID', 'Order ID', 'Order item ID', 'External order ID',
      'Vendor order ID', 'SKU', 'Vendor', 'Vendor product', 'Cost center', 'Provider',
      'Status', 'Attempts', 'Submitted at', 'Failed at', 'Failure reason',
    ],
    ...result.items.map((submission) => [
      submission.id,
      submission.productionTaskId,
      submission.orderId,
      submission.orderItemId,
      submission.externalOrderId,
      submission.vendorExternalOrderId,
      submission.sku,
      submission.vendorName,
      submission.vendorProductName,
      submission.costCenterCode,
      submission.provider,
      submission.status,
      submission.submitAttemptCount,
      submission.submittedAt,
      submission.failedAt,
      submission.failureReason,
    ]),
  ]);
}

async function listSubmittedForTracking(query = {}, authContext) {
  const listQuery = {
    provider: query.provider ? String(query.provider).trim().toUpperCase() : undefined,
    limit: Math.min(Math.max(Number(query.limit) || 50, 1), 100),
  };

  if (query.shopId) {
    assertCanAccessShop(query.shopId, vendorSubmissionPermissions.WRITE, authContext);
    listQuery.shopId = query.shopId;
  } else if (Array.isArray(query.shopIds) && query.shopIds.length) {
    listQuery.shopIds = query.shopIds;
  } else if (!authContext?.system && !hasPermission(authContext, vendorSubmissionPermissions.WRITE)) {
    const shopIds = scopedShopIds(authContext, vendorSubmissionPermissions.WRITE);
    if (!shopIds.length) return [];
    listQuery.shopIds = shopIds;
  }

  const rows = await repository.listSubmittedForTracking(listQuery, orderPublic.fulfillmentOrderIdentity.orderCollection);
  return rows.map((row) => ({
    id: String(row._id || row.id),
    shopId: String(row.shopId),
    orderItemId: String(row.orderItemId),
    provider: row.provider || null,
    vendorExternalOrderId: row.vendorExternalOrderId || null,
  }));
}

function listTrackingDiscoveryPage(query, authContext) {
  if (!authContext?.system) throw forbidden();
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  return repository.listTrackingDiscoveryPage({
    provider: query.provider, afterId: query.afterId, limit,
  }, orderPublic.fulfillmentOrderIdentity.orderCollection);
}

async function assertCanReadSubmission(submission, authContext) {
  const ids = await orderPublic.personalSellerItemIds?.(authContext, vendorSubmissionPermissions.READ);
  if (ids !== undefined) {
    if (!ids.map(String).includes(String(submission.orderItemId))) throw forbidden();
    return;
  }
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.READ, authContext);
}

async function scopedReadQuery(query = {}, authContext = {}) {
  const sellerOrderItemIds = await orderPublic.personalSellerItemIds?.(authContext, vendorSubmissionPermissions.READ);
  if (sellerOrderItemIds !== undefined) return { ...query, sellerOrderItemIds };
  if (authContext?.system) return query;
  if (query.shopId) {
    assertCanAccessShop(query.shopId, vendorSubmissionPermissions.READ, authContext);
    return query;
  }
  if (hasPermission(authContext, vendorSubmissionPermissions.READ)) return query;
  const shopIds = scopedShopIds(authContext, vendorSubmissionPermissions.READ);
  return shopIds.length ? { ...query, shopIds } : null;
}

async function summarizeSubmissions(query = {}, authContext) {
  const scopedQuery = await scopedReadQuery(query, authContext);
  if (!scopedQuery) {
    return {
      total: 0,
      ready: 0,
      submitted: 0,
      failed: 0,
      cancelled: 0,
      byStatus: {},
      byShop: [],
      byVendor: [],
    };
  }
  const summary = await repository.summarize(scopedQuery);
  return {
    total: summary.total || 0,
    ready: summary.byStatus?.[vendorSubmissionStatuses.READY] || 0,
    submitted: summary.byStatus?.[vendorSubmissionStatuses.SUBMITTED] || 0,
    failed: summary.byStatus?.[vendorSubmissionStatuses.FAILED] || 0,
    cancelled: summary.byStatus?.[vendorSubmissionStatuses.CANCELLED] || 0,
    byStatus: summary.byStatus || {},
    byShop: summary.byShop || [],
    byVendor: summary.byVendor || [],
  };
}

async function summarizePerformance(query = {}) {
  return repository.summarizePerformance(query);
}

async function summarizePerformancePage(query = {}) {
  return repository.summarizePerformancePage(query);
}

async function getSubmission(submissionId, authContext, { forTracking = false } = {}) {
  const submission = await loadSubmission(submissionId, forTracking ? repository.findTrackingContextById : repository.findById);
  await assertCanReadSubmission(submission, authContext);
  return toVendorSubmissionDto(submission, { detail: true });
}

async function createFromProductionTask(productionTaskId, authContext) {
  assertValidObjectId(productionTaskId, 'productionTaskId');
  const task = await productionPublic.getTaskById(productionTaskId, authContext);
  if (!task) throw notFound('Production task not found');
  assertCanAccessShop(task.shopId, vendorSubmissionPermissions.WRITE, authContext);

  if (task.status !== 'READY_TO_SEND_VENDOR') {
    throw conflict('Production task is not ready to send vendor', { status: task.status });
  }

  const existing = await repository.findActiveByProductionTask(productionTaskId);
  if (existing) return toVendorSubmissionDto(existing, { detail: true });

  const payload = {
    productionTaskId,
    orderId: task.orderId,
    orderItemId: task.orderItemId,
    shopId: task.shopId,
    fulfillmentPlanId: task.fulfillmentPlanId || null,
    vendorProductId: task.vendorProduct?.id || null,
    vendorCostCenterId: task.vendorCostCenter?.id || null,
    status: vendorSubmissionStatuses.READY,
    statusHistory: [
      statusHistoryEntry(vendorSubmissionStatuses.READY, authContext, 'Created from production task'),
    ],
    payloadSnapshot: await snapshotFromTask(task),
  };

  const prior = await getRematchPredecessor(payload);
  if (prior) payload.replacesSubmissionId = prior._id;
  try {
    const created = await repository.create(payload);
    await recordSubmissionOperation({
      action: 'VENDOR_SUBMISSION_CREATED', submission: created, authContext,
      metadata: { productionTaskId: String(productionTaskId) },
    });
    return toVendorSubmissionDto(created, { detail: true });
  } catch (error) {
    if (isDuplicateKey(error)) {
      const duplicate = await repository.findActiveByProductionTask(productionTaskId);
      if (duplicate) return toVendorSubmissionDto(duplicate, { detail: true });
      throw conflict('Vendor submission already exists for production task');
    }
    throw error;
  }
}

async function recheckProductionTask(productionTaskId, authContext) {
  return createFromProductionTask(productionTaskId, authContext);
}

function baseRecheckQuery(query = {}) {
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  if (query.shopId) assertValidObjectId(query.shopId, 'shopId');
  return {
    status: 'READY_TO_SEND_VENDOR',
    page: 1,
    limit,
  };
}

function recheckListQueries(query = {}, authContext) {
  const base = baseRecheckQuery(query);
  if (query.shopId) {
    assertCanAccessShop(query.shopId, vendorSubmissionPermissions.WRITE, authContext);
    return [{ ...base, shopId: query.shopId }];
  }
  if (hasPermission(authContext, vendorSubmissionPermissions.WRITE)) return [base];
  return scopedShopIds(authContext, vendorSubmissionPermissions.WRITE)
    .map((shopId) => ({ ...base, shopId }));
}

function compactRecheckError(productionTaskId, error) {
  return {
    productionTaskId,
    errorCode: error?.code || errorCodes.INTERNAL_SERVER_ERROR,
    reason: error?.message || 'Recheck failed',
  };
}

async function recheckReadyProductionTasks(query = {}, authContext) {
  const listQueries = recheckListQueries(query, authContext);
  const items = [];

  for (const listQuery of listQueries) {
    const tasks = await productionPublic.listTasks(listQuery, {
      ...(authContext || {}),
      system: true,
      source: 'VENDOR_SUBMISSION_RECHECK',
    });
    for (const task of tasks.items || []) {
      const productionTaskId = String(task.id || task._id || '');
      try {
        const submission = await createFromProductionTask(productionTaskId, authContext);
        items.push({
          productionTaskId,
          submissionId: submission.id,
          status: submission.status,
        });
      } catch (error) {
        items.push(compactRecheckError(productionTaskId, error));
      }
    }
  }

  const createdOrExisting = items.filter((item) => item.submissionId).length;
  return {
    checked: items.length,
    createdOrExisting,
    skipped: items.length - createdOrExisting,
    items,
  };
}

async function getPayloadPreview(submissionId, authContext) {
  const submission = await loadSubmission(submissionId);
  await assertCanReadSubmission(submission, authContext);
  return toPayloadPreviewDto(submission.payloadSnapshot || {});
}

async function markSubmitted(submissionId, authContext) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  const order = await orderPublic.assertMarketplaceAllowsFulfillment(submission.orderId, submission.orderItemId);
  if (submission.status === vendorSubmissionStatuses.READY) await assertDispatchAllowed(order, submission);
  if (submission.status === vendorSubmissionStatuses.SUBMITTED) {
    if (submission.submittedResponse) {
      await syncBundledSiblingSubmissionsOnSuccess(submission, { externalId: submission.vendorExternalOrderId, response: submission.submittedResponse }, { provider: submission.provider }, authContext);
      await syncVendorCosts(submission);
    }
    await repairProductionHandoff(submission, authContext);
    return toVendorSubmissionDto(submission, { detail: true });
  }
  if (submission.status !== vendorSubmissionStatuses.READY) {
    throw conflict('Vendor submission is not ready to submit', { status: submission.status });
  }

  const patch = {
    status: vendorSubmissionStatuses.SUBMITTED,
    submittedBy: authContext?.accountId || null,
    submittedAt: new Date(),
    statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.SUBMITTED, authContext),
  };
  const updated = await withCurrentVendorSelection(submission, () => config.mapping.manualApplyJobsEnabled
    ? repository.transitionStatus(submissionId, [vendorSubmissionStatuses.READY], patch)
    : repository.updateById(submissionId, patch));
  if (!updated) throw conflict('Vendor submission changed before confirmation');
  await reconcileSubmission(updated);
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_SUBMITTED', submission: updated, authContext,
    changes: { status: { from: submission.status, to: vendorSubmissionStatuses.SUBMITTED } },
  });
  await repairProductionHandoff(updated, authContext);
  return toVendorSubmissionDto(updated, { detail: true });
}

function isActiveOrderItem(item) {
  return !['CANCELLED', 'REFUNDED'].includes(String(item?.status || '').toUpperCase());
}

function vendorCode(task = {}) {
  return String(
    task.vendorProduct?.vendor?.code
    || task.vendorProductSnapshot?.vendor?.code
    || task.vendorProduct?.vendorCode
    || task.vendorProductSnapshot?.vendorCode
    || '',
  ).trim().toUpperCase();
}

async function resolveVendorGroupForTask(task, authContext) {
  const productionPort = require('../../production/public');
  const [order, items, tasks] = await Promise.all([
    typeof orderPublic.findById === 'function' ? orderPublic.findById(task.orderId) : null,
    typeof orderPublic.listItemsByOrder === 'function' ? orderPublic.listItemsByOrder(task.orderId) : [],
    typeof productionPort.getTasksByOrderId === 'function' ? productionPort.getTasksByOrderId(task.orderId, { ...(authContext || {}), system: true }) : [],
  ]);
  const currentVendor = vendorCode(task);
  const activeItems = (items || []).filter(isActiveOrderItem);
  const taskByItemId = new Map((tasks || []).map((entry) => [String(entry.orderItemId), entry]));

  const vendorTasks = activeItems
    .map((item) => taskByItemId.get(String(item._id || item.id)))
    .filter((entry) => entry && vendorCode(entry) === currentVendor);

  return { order, items, tasks, vendorTasks, currentVendor };
}

async function bundleReadySiblingSubmissions(submission, authContext, provider) {
  if (!submission.orderId) return submission;
  const vendor = submission.payloadSnapshot?.vendorProduct?.vendor || {};
  const vendorCodeKey = String(
    vendor.code
    || submission.payloadSnapshot?.vendorProductSnapshot?.vendor?.code
    || submission.payloadSnapshot?.vendorProduct?.vendorCode
    || ''
  ).trim().toUpperCase();
  if (!vendorCodeKey || vendorCodeKey === 'LNG_GROUP') return submission;

  const productionPort = require('../../production/public');
  const [order, items, tasks] = await Promise.all([
    typeof orderPublic.findById === 'function' ? orderPublic.findById(submission.orderId) : null,
    typeof orderPublic.listItemsByOrder === 'function' ? orderPublic.listItemsByOrder(submission.orderId) : [],
    typeof productionPort.getTasksByOrderId === 'function' ? productionPort.getTasksByOrderId(submission.orderId, { ...(authContext || {}), system: true }) : [],
  ]);
  const activeItems = (items || []).filter(isActiveOrderItem);
  if (activeItems.length <= 1) return submission;

  const taskByItemId = new Map((tasks || []).map((t) => [String(t.orderItemId), t]));
  const vendorTasks = activeItems
    .map((item) => taskByItemId.get(String(item._id || item.id)))
    .filter((t) => t && vendorCode(t) === vendorCodeKey);

  if (vendorTasks.length <= 1) return submission;

  const submissions = await Promise.all(
    vendorTasks.map(async (t) => {
      if (String(t.orderItemId) === String(submission.orderItemId)) {
        return submission;
      }
      return (
        (await repository.findActiveByProductionTask(t._id || t.id))
        || (await createFromProductionTask(String(t._id || t.id), authContext).catch(() => null))
      );
    })
  );

  if (provider === 'BEEFUL' && submissions.some(entry => entry?.status !== vendorSubmissionStatuses.READY)) {
    throw conflict('All BeeFul items must be ready before sending this order');
  }
  const validSubmissions = submissions.filter((entry) => entry
    && (!['BURGERPRINTS', 'TWINKLPRINT'].includes(provider) || entry.status === vendorSubmissionStatuses.READY));
  if (validSubmissions.length <= 1) return submission;

  const readySubmissions = await Promise.all(validSubmissions.map(refreshSubmissionVendorUrls));
  const bundledItems = readySubmissions.map((s) => s.payloadSnapshot);
  const bundledSubmissionIds = validSubmissions.map((s) => String(s.id || s._id));
  const bundledTaskIds = ['BURGERPRINTS', 'TWINKLPRINT', 'BEEFUL'].includes(provider)
    ? validSubmissions.map((entry) => String(entry.productionTaskId))
    : vendorTasks.map((t) => String(t.id || t._id));

  const payloadSnapshot = {
    ...(submission.payloadSnapshot || {}),
    bundledItems,
    bundledSubmissionIds,
    bundledTaskIds,
  };
  return updateReadySnapshot(submission._id || submission.id, payloadSnapshot, submission.__v);
}

async function dispatchAfterQc(productionTaskId, authContext) {
  const own = await repository.findQcDispatchState(productionTaskId);
  const existing = own?.status === vendorSubmissionStatuses.READY
    ? await repository.findClaimedBundleOwner(own) || own
    : own;
  if (existing?.status === vendorSubmissionStatuses.SUBMITTING) {
    if (existing.merchizeImport?.stage === 'PENDING') return;
    // A lost HTTP reply or a crashed worker may have left a real vendor order.
    // Only reconciliation may release a claim after dispatch.
    if (existing.submitClaimedAt && Date.now() - new Date(existing.submitClaimedAt).getTime() < 15 * 60000) {
      throw conflict('Vendor submission is already being processed');
    }
    const parked = await repository.quarantineStaleClaim(existing._id, existing.submitClaimedAt, new Date());
    if (!parked.modifiedCount) throw conflict('Vendor submission changed during recovery');
    await reconcileSubmission({ _id: existing._id, status: 'NEEDS_REVIEW' });
    logger.warn('qc_vendor_dispatch_stale_claim', { productionTaskId, submissionId: existing._id });
    return;
  }
  if (existing?.status === vendorSubmissionStatuses.SUBMITTED) {
    return submitToVendor(String(existing._id), { dryRun: false }, authContext);
  }
  if (existing && existing.status !== vendorSubmissionStatuses.READY) {
    if (existing.status === vendorSubmissionStatuses.FAILED) {
      const failed = await repository.findById(existing._id);
      if (failed?.status === vendorSubmissionStatuses.FAILED) await openVendorFailureCase(failed);
    }
    if (existing.status === vendorSubmissionStatuses.NEEDS_REVIEW) await reconcileSubmission(existing);
    logger.warn('qc_vendor_dispatch_requires_review', { productionTaskId, submissionId: existing._id, status: existing.status });
    return;
  }
  try {
    return await createAndSubmitFromProductionTask(productionTaskId, authContext);
  } catch (error) {
    if (error.details?.reason !== 'VENDOR_SELECTION_CHANGED') throw error;
    const stale = await repository.findById(error.details.submissionId);
    if (stale?.status === vendorSubmissionStatuses.READY) await openVendorFailureCase(stale, true);
    return { deferred: true, reason: error.details.reason };
  }
}

async function createAndSubmitFromProductionTask(productionTaskId, authContext) {
  const productionPort = require('../../production/public');
  const task = await productionPort.getTaskById(productionTaskId, { ...(authContext || {}), system: true });
  if (!task) throw notFound('Production task not found');

  if (vendorCode(task) === 'LNG_GROUP') {
    return submitReadyFulfillmentGroup(task, authContext);
  }

  const { order, items, tasks, vendorTasks, currentVendor } = await resolveVendorGroupForTask(task, authContext);

  if (vendorTasks.length > 1) {
    const allReady = vendorTasks.every((t) => (
      t.status === 'READY_TO_SEND_VENDOR' && t.qcStatus === 'PASSED'
    ));
    if (!allReady) {
      logger.info('Vendor submission deferred waiting for sibling tasks', {
        orderId: task.orderId,
        productionTaskId,
        vendor: currentVendor,
        totalTasks: vendorTasks.length,
        readyTasks: vendorTasks.filter((t) => t.status === 'READY_TO_SEND_VENDOR' && t.qcStatus === 'PASSED').length,
      });
      return { deferred: true, reason: 'WAITING_FOR_SIBLINGS' };
    }

    const submissions = await Promise.all(
      vendorTasks.map((t) => createFromProductionTask(String(t._id || t.id), authContext))
    );
    // Every sibling must claim the same submission, even when approved on different workers.
    const primarySubmission = submissions.reduce((a, b) => String(a.productionTaskId) < String(b.productionTaskId) ? a : b);

    const readySubmissions = await Promise.all(submissions.map(refreshSubmissionVendorUrls));
    const bundledItems = readySubmissions.map((s) => s.payloadSnapshot);
    const bundledSubmissionIds = submissions.map((s) => String(s.id || s._id));
    const bundledTaskIds = vendorTasks.map((t) => String(t._id || t.id));

    const payloadSnapshot = {
      ...(primarySubmission.payloadSnapshot || {}),
      bundledItems,
      bundledSubmissionIds,
      bundledTaskIds,
    };
    await updateReadySnapshot(primarySubmission.id, payloadSnapshot);
    return submitToVendor(primarySubmission.id, { dryRun: false }, authContext);
  }

  const submission = await createFromProductionTask(productionTaskId, authContext);
  return submitToVendor(submission.id, { dryRun: false }, authContext);
}

function buildCostCenterSnapshot(task) {
  const vendorProduct = task?.vendorProductSnapshot || task?.vendorProduct;
  const costCenter = task?.vendorCostCenterSnapshot || task?.vendorCostCenter;
  if (!vendorProduct && !costCenter) return null;

  const result = {
    vendorProductId: vendorProduct?.id || (vendorProduct?._id ? String(vendorProduct._id) : null),
    vendorProductDisplayName: vendorProduct?.name || null,
    vendorProductSKU: costCenter?.sku || null,
    sizeValue: costCenter?.vendorSize || costCenter?.standardSize || null,
    colorValue: costCenter?.vendorColor || costCenter?.standardColor || null,
  };
  return Object.values(result).some((v) => v !== null && v !== '') ? result : null;
}

async function buildFulfillmentOrder(order, items, tasks) {
  const taskByItemId = new Map(tasks.map((task) => [String(task.orderItemId), task]));
  const activeItems = items.filter(isActiveOrderItem);
  const customizationPublic = require('../../customization/public');
  const snapshots = await Promise.all(activeItems.map(async (item) => {
    const task = taskByItemId.get(String(item._id || item.id));
    const snapshot = await snapshotFromTask(task);

    let customization = null;
    try {
      customization = await customizationPublic.getByOrderItem(item._id || item.id, { system: true });
    } catch (_) {
      // ignore
    }

    const parsedData = customization?.parsedData || {};
    const amazonCustomization = parsedData.amazonCustomization || {};
    const etsyCustomization = parsedData.etsyCustomization || {};
    const customerInputs =
      amazonCustomization.customerInputs ||
      etsyCustomization.customerInputs ||
      task?.customizationSnapshot?.customerInputs ||
      item?.customization?.customerInputs ||
      null;
    const customizationUrl =
      amazonCustomization.customizedUrl ||
      item.customizationRawSummary?.customizedUrl ||
      item.customization?.customizedUrl ||
      null;
    const snapshotImageUrl =
      customerInputs?.listingPreviewImageUrl ||
      item?.customization?.previewImageUrl ||
      null;

    const optionsArray = [
      ...(customerInputs?.texts || []),
      ...(customerInputs?.options || []),
      ...(Array.isArray(item?.customization?.inputs) ? item.customization.inputs : []),
    ].map((input) => ({
      label: input.label || input.name || '',
      value: input.value !== undefined && input.value !== null ? String(input.value) : '',
    })).filter((opt) => opt.label && opt.value);

    const customizationData =
      optionsArray.length > 0
        ? optionsArray
        : amazonCustomization.customerInputs
          ? amazonCustomization
          : etsyCustomization.customerInputs
            ? etsyCustomization
            : customerInputs
              ? { customerInputs }
              : item.customization || null;

    const costCenterSnapshot = buildCostCenterSnapshot(task);

    return {
      externalItemId: item.externalItemId,
      sku: item.sku || null,
      title: item.title || null,
      quantity: item.quantity,
      asin: item.asin || null,
      currency: item.price?.currency || null,
      unitPrice: item.price?.itemPriceAmount || null,
      productionStatus: 'QC_PASSED',
      scaleStatus: task.scaleStatus || null,
      customizationUrl,
      customizationData,
      snapshotImageUrl,
      ...(costCenterSnapshot ? { costCenterSnapshot } : {}),
      fulfillmentFile: { assets: (snapshot.fileChecks || []).filter((file) => file.outputVendorUrl).map((file) => ({
        slotKey: file.slotKey,
        slotLabel: file.slotLabel || null,
        url: file.outputVendorUrl,
      })) },
      metadata: { lngOrderItemId: String(item._id || item.id), productionTaskId: String(task._id || task.id) },
    };
  }));
  return {
    externalOrderId: order.externalOrderId,
    orderNumber: order.externalOrderId,
    source: 'LNG_WEB',
    sourceChannel: order.salesChannelCode,
    marketplace: order.marketplaceCode,
    purchaseAt: order.orderedAt || null,
    recipient: {
      name: order.shippingAddress?.name || order.buyer?.name || null,
      phone: order.shippingAddress?.phoneMasked || null,
      email: order.buyer?.emailMasked || null,
      address: {
        line1: order.shippingAddress?.addressLine1 || null,
        line2: order.shippingAddress?.addressLine2 || null,
        city: order.shippingAddress?.city || null,
        state: order.shippingAddress?.stateOrProvinceCode || order.shippingAddress?.stateOrProvince || null,
        postalCode: order.shippingAddress?.postalCode || null,
        country: order.shippingAddress?.countryCode || order.shippingAddress?.country || null,
      },
    },
    destinationCountry: order.shippingAddress?.countryCode || order.shippingAddress?.country || null,
    destinationState: order.shippingAddress?.stateOrProvinceCode || order.shippingAddress?.stateOrProvince || null,
    destinationCity: order.shippingAddress?.city || null,
    destinationPostalCode: order.shippingAddress?.postalCode || null,
    shippingService: order.shippingService?.name || order.shippingService?.level || null,
    items: snapshots,
    metadata: { lngOrderId: String(order._id || order.id), handoffVersion: 1 },
  };
}

async function refreshLngFulfillmentOrder(submission, authContext) {
  const vendorProduct = submission.payloadSnapshot?.vendorProduct
    || submission.payloadSnapshot?.vendorProductSnapshot;
  const provider = vendorCode({ vendorProduct });
  if (provider !== 'LNG_GROUP' || !submission.productionTaskId) return null;

  const [order, items, tasks] = await Promise.all([
    orderPublic.findById(submission.orderId),
    orderPublic.listItemsByOrder(submission.orderId),
    productionPublic.getTasksByOrderId(submission.orderId, { ...(authContext || {}), system: true }),
  ]);
  if (!order || !Array.isArray(items) || !items.length || !Array.isArray(tasks) || !tasks.length) {
    return null;
  }

  return buildFulfillmentOrder(order, items, tasks);
}

async function createAndSubmitFulfillmentOrderFromProductionTask(productionTaskId, authContext) {
  // Resolve at call time because production triggers vendor submission.
  const productionPort = require('../../production/public');
  const task = await productionPort.getTaskById(productionTaskId, { ...(authContext || {}), system: true });
  if (!task || vendorCode(task) !== 'LNG_GROUP') return null;
  return submitReadyFulfillmentGroup(task, authContext);
}

async function submitReadyFulfillmentGroup(task, authContext) {
  const productionPort = require('../../production/public');
  const [order, items, tasks] = await Promise.all([
    orderPublic.findById(task.orderId),
    orderPublic.listItemsByOrder(task.orderId),
    productionPort.getTasksByOrderId(task.orderId, { ...(authContext || {}), system: true }),
  ]);
  const activeItems = items.filter(isActiveOrderItem);
  const taskByItemId = new Map(tasks.map((entry) => [String(entry.orderItemId), entry]));
  const ready = activeItems.length > 0 && activeItems.every((item) => {
    const itemTask = taskByItemId.get(String(item._id || item.id));
    return itemTask?.qcStatus === 'PASSED' && itemTask?.status === 'READY_TO_SEND_VENDOR' && vendorCode(itemTask) === 'LNG_GROUP';
  });
  if (!ready) return { deferred: true };

  const lngTasks = activeItems.map(item => taskByItemId.get(String(item._id || item.id)));
  const validLngSubs = await Promise.all(
    lngTasks.map(t => createFromProductionTask(String(t._id || t.id), authContext)),
  );
  const submission = validLngSubs.reduce((a, b) => String(a.productionTaskId) < String(b.productionTaskId) ? a : b);
  const payloadSnapshot = {
    ...(submission.payloadSnapshot || {}),
    fulfillmentOrder: await buildFulfillmentOrder(order, items, tasks),
    bundledSubmissionIds: validLngSubs.map((s) => String(s.id || s._id)),
    bundledTaskIds: lngTasks.map((t) => String(t._id || t.id)),
  };
  await updateReadySnapshot(submission.id, payloadSnapshot);
  return submitToVendor(submission.id, { provider: 'LNG_GROUP', dryRun: false }, authContext);
}

async function repairProductionHandoff(submission, authContext) {
  try {
    await productionPublic.markSentToVendor(
      String(submission.productionTaskId), String(submission._id || submission.id),
      productionHandoffContext(authContext),
    );
  } catch (error) {
    const sameSubmittedTask = error?.statusCode === httpStatus.CONFLICT
      && error?.details?.status === 'SENT_TO_VENDOR'
      && String(error?.details?.vendorSubmissionId || '') === String(submission._id || submission.id);
    if (!sameSubmittedTask) throw error;
  }
  const shipmentPublic = require('../../shipment/public');
  await shipmentPublic.ensureFromVendorSubmission(String(submission._id || submission.id), authContext);
}

async function markFailed(submissionId, payload = {}, authContext) {
  const reason = String(payload.failureReason || '').trim();
  if (!reason) throw validationError('failureReason is required', { field: 'failureReason' });

  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  if (![vendorSubmissionStatuses.READY, vendorSubmissionStatuses.SUBMITTED].includes(submission.status)) {
    throw conflict('Vendor submission cannot be marked failed from current status', { status: submission.status });
  }

  const updated = await repository.updateById(submissionId, {
    status: vendorSubmissionStatuses.FAILED,
    failedBy: authContext?.accountId || null,
    failedAt: new Date(),
    failureReason: reason,
    statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.FAILED, authContext, reason),
  });
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_FAILED', submission: updated, authContext,
    changes: {
      status: { from: submission.status, to: vendorSubmissionStatuses.FAILED },
      reasonProvided: auditReasonProvided(reason),
    },
  });
  await reconcileSubmission(updated);
  if (caseMode('VENDOR_SUBMIT_FAILED', updated.shopId) !== 'live') await notifyOrderOwnerOfFailure(updated);
  return toVendorSubmissionDto(updated, { detail: true });
}

async function cancel(submissionId, payload = {}, authContext) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  if (submission.status === vendorSubmissionStatuses.CANCELLED) {
    return toVendorSubmissionDto(submission, { detail: true });
  }
  if (payload.expectedStatus && payload.expectedStatus !== submission.status) {
    throw conflict('Vendor submission changed during cancellation', { status: submission.status });
  }
  if (!(authContext?.system && authContext.localOrderCancellation === true)
    && ![vendorSubmissionStatuses.DRAFT, vendorSubmissionStatuses.READY, vendorSubmissionStatuses.FAILED].includes(submission.status)) {
    throw conflict('Vendor submission must be reconciled before cancellation', { status: submission.status });
  }

  const reason = payload.cancelReason ? String(payload.cancelReason).trim() : null;
  const rematch = authContext?.source === 'VENDOR_REMATCH_RECOVERY'
    || (authContext?.system && authContext.source === 'MAPPING_OVERRIDE');
  const updated = await repository.transitionStatus(submissionId, [submission.status], {
    ...(rematch && !submission.vendorExternalOrderId && !submission.submittedAt && !submission.vendorOrderCode
      && [vendorSubmissionStatuses.READY, vendorSubmissionStatuses.FAILED].includes(submission.status)
      && { rematchRequested: true }),
    status: vendorSubmissionStatuses.CANCELLED,
    cancelledBy: authContext?.accountId || null,
    cancelledAt: new Date(),
    cancelReason: reason,
    statusHistory: appendStatusHistory(
      submission,
      vendorSubmissionStatuses.CANCELLED,
      authContext,
      reason,
    ),
  });
  if (!updated) throw conflict('Vendor submission state changed before cancellation');
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_CANCELLED', submission: updated, authContext,
    changes: {
      status: { from: submission.status, to: vendorSubmissionStatuses.CANCELLED },
      reasonProvided: auditReasonProvided(reason),
    },
  });
  return toVendorSubmissionDto(updated, { detail: true });
}

async function cancelAfterExternalCancellation(submissionId, payload = {}, authContext, session) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  if (submission.status === vendorSubmissionStatuses.CANCELLED) return toVendorSubmissionDto(submission, { detail: true });
  if (submission.status !== vendorSubmissionStatuses.SUBMITTED) throw conflict('Only submitted vendor submissions can be externally cancelled');
  const reason = String(payload.cancelReason || '').trim();
  if (!reason) throw validationError('Cancellation reason is required');
  const updated = await repository.transitionStatus(submissionId, [vendorSubmissionStatuses.SUBMITTED], {
    status: vendorSubmissionStatuses.CANCELLED,
    cancelledBy: authContext?.accountId || null,
    cancelledAt: new Date(),
    cancelReason: reason,
    statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.CANCELLED, authContext, reason),
  }, session);
  if (!updated) throw conflict('Vendor submission changed during cancellation');
  await recordSubmissionOperation({ action: 'VENDOR_SUBMISSION_CANCELLED', submission: updated, authContext,
    changes: { status: { from: submission.status, to: vendorSubmissionStatuses.CANCELLED } },
    metadata: { externalCancellationConfirmed: true }, session });
  return toVendorSubmissionDto(updated, { detail: true });
}

function hasVendorReceipt(submission) {
  return Boolean(submission.vendorExternalOrderId || submission.vendorOrderCode || submission.submittedAt);
}

function canResend(submission) {
  return ['MANGOTEE', 'PRINTWAY', 'TWINKLPRINT', 'BEEFUL'].includes(submission.provider)
    && !hasVendorReceipt(submission);
}

function isBundle(submission) {
  return submission.payloadSnapshot?.bundledSubmissionIds?.length > 1 || submission.payloadSnapshot?.bundledItems?.length > 1;
}

async function listCaseDetails(submissionIds) {
  const rows = await repository.listCaseDetails(submissionIds);
  return rows.map(row => {
    const product = row.payloadSnapshot?.vendorProduct;
    const { _id, orderId, orderItemId, shopId, status } = row;
    return {
      _id, orderId, orderItemId, shopId, status,
      vendorId: vendorIdOf(row), vendorName: product?.vendor?.name || null, productCode: product?.code || null,
      canRetry: status === vendorSubmissionStatuses.FAILED && canResend(row) && !isBundle(row),
      canRemap: [vendorSubmissionStatuses.FAILED, vendorSubmissionStatuses.READY].includes(status) && !hasVendorReceipt(row),
    };
  });
}

async function retry(submissionId, payload = {}, authContext) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  const order = await orderPublic.assertMarketplaceAllowsFulfillment(submission.orderId, submission.orderItemId);
  const retryAction = payload.resend === true && authContext?.accountId ? 'RETRY_VENDOR' : 'SUBMIT';
  await assertDispatchAllowed(order, submission, retryAction);
  if (submission.status !== vendorSubmissionStatuses.FAILED) {
    throw conflict('Only failed vendor submissions can be retried', { status: submission.status });
  }
  if (payload.resend === true) {
    assertCurrentAddress(order);
    if (submission.provider === 'BEEFUL') assertOutboundAllowed();
    if (!canResend(submission)) {
      throw conflict('This vendor submission must be reviewed before it can be resent');
    }
    const activeItems = (await orderPublic.listItemsByOrder(submission.orderId) || []).filter(isActiveOrderItem);
    if (activeItems.length !== 1 || String(activeItems[0]._id || activeItems[0].id) !== String(submission.orderItemId)
      || isBundle(submission)) {
      throw conflict('Review this order in Vendor Handoff before resending');
    }
    const shipment = await require('../../shipment/public').getShipmentByOrderItem(String(submission.orderItemId), { system: true });
    if (shipment && shipment.status !== 'CANCELLED') {
      throw conflict('An active shipment already exists for this order item');
    }
  }
  const reason = payload.reason ? String(payload.reason).trim() : null;
  const fulfillmentOrder = await refreshLngFulfillmentOrder(submission, authContext);
  const updated = await repository.transitionStatus(submissionId, [vendorSubmissionStatuses.FAILED], {
    status: vendorSubmissionStatuses.READY,
    failedAt: submission.failedAt || null,
    failureReason: submission.failureReason || null,
    ...(fulfillmentOrder ? {
      payloadSnapshot: {
        ...(submission.payloadSnapshot || {}),
        fulfillmentOrder,
      },
    } : {}),
    statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.READY, authContext, reason),
  });
  if (!updated) throw conflict('Vendor submission changed during retry');
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_RETRIED', submission: updated, authContext,
    changes: {
      status: { from: submission.status, to: vendorSubmissionStatuses.READY },
      reasonProvided: auditReasonProvided(reason),
    },
  });
  if (payload.resend === true) {
    try {
      return await submitToVendor(submissionId, { provider: submission.provider, dryRun: false },
        authContext, retryAction === 'RETRY_VENDOR' ? updated : null);
    } catch (error) {
      // Leave the original failed attempt retryable if another blocker interrupted the READY handoff.
      if (retryAction === 'RETRY_VENDOR' && Number.isInteger(updated.__v)) {
        await repository.transitionStatus(submissionId, [vendorSubmissionStatuses.READY], {
          status: vendorSubmissionStatuses.FAILED,
          statusHistory: appendStatusHistory(updated, vendorSubmissionStatuses.FAILED, authContext, 'Retry interrupted before dispatch'),
        }, null, { __v: updated.__v });
      }
      throw error;
    }
  }
  return toVendorSubmissionDto(updated, { detail: true });
}

async function previewVendorCosts(primary) {
  if (primary.status === vendorSubmissionStatuses.SUBMITTED && primary.vendorCost?.source
    && primary.vendorCost.totalAmount != null) {
    return [{ submissionId: String(primary._id || primary.id), orderItemId: String(primary.orderItemId),
      vendorCost: primary.vendorCost }];
  }
  if (primary.provider !== 'MANGOTEE' || !primary.vendorExternalOrderId) return [];
  const members = await repository.listCostBundle(primary) || [];
  if (members.length > 1) {
    const owner = members.find(row => row.payloadSnapshot?.bundledSubmissionIds?.length === members.length
      && members.every(member => row.payloadSnapshot.bundledSubmissionIds.map(String).includes(String(member._id || member.id))));
    if (!owner) throw conflict('Vendor cost bundle has no complete source membership');
    primary = owner;
  }
  const cost = extractVendorCost(primary.provider, primary.submittedResponse);
  if (!cost || cost.totalAmount === null) return [];
  const primaryId = String(primary._id || primary.id);
  const ids = [...new Set([primaryId, ...(primary.payloadSnapshot?.bundledSubmissionIds || []).map(String)])];
  const submissions = await Promise.all(ids.map(id => id === primaryId ? primary : repository.findById(id)));
  if (submissions.some(row => !row || String(row.orderId) !== String(primary.orderId)
    || String(row.shopId) !== String(primary.shopId) || row.status !== vendorSubmissionStatuses.SUBMITTED
    || row.vendorExternalOrderId !== primary.vendorExternalOrderId)) throw conflict('Vendor cost bundle needs reconciliation');
  return allocateSubmittedOrderCost(primary, submissions, {
    ...cost, capturedAt: primary.submittedAt || primary.vendorCost?.capturedAt || null,
  });
}

async function previewCostForOrderItem(orderItemId) {
  const submission = await repository.findByOrderItemId(orderItemId);
  if (!submission) return null;
  const rows = await previewVendorCosts(submission);
  return rows.find(row => row.orderItemId === String(orderItemId)) || null;
}

async function syncVendorCosts(primary) {
  if (primary.provider !== 'MANGOTEE') return;

  try {
    const rows = await previewVendorCosts(primary);
    if (rows.length && rows.every((row) => row.vendorCost.source === 'MANGOTEE_ORDER_RESPONSE')) {
      for (const row of rows) {
        await persistSubmittedVendorCost({
          ...row,
          provider: primary.provider,
          vendorExternalOrderId: primary.vendorExternalOrderId,
        });
      }
      return;
    }
  } catch (error) {
    logger.warn('vendor_order_response_cost_sync_failed', { provider: primary.provider, submissionId: primary._id || primary.id,
      error: error.message });
  }
}

async function syncBundledSiblingSubmissionsOnSuccess(primarySubmission, submitResult, adapter, authContext, retryHandoff = false) {
  const bundledSubmissionIds = Array.isArray(primarySubmission.payloadSnapshot?.bundledSubmissionIds)
    ? primarySubmission.payloadSnapshot.bundledSubmissionIds.filter((id) => String(id) !== String(primarySubmission._id || primarySubmission.id))
    : [];

  if (!bundledSubmissionIds.length) return;


  for (const siblingId of bundledSubmissionIds) {
    try {
      const sibling = await repository.findById(siblingId);
      if (retryHandoff && sibling?.status === vendorSubmissionStatuses.SUBMITTED
          && sibling.vendorExternalOrderId === submitResult.externalId) {
        await repairProductionHandoff(sibling, authContext);
      }
      if (sibling && sibling.status !== vendorSubmissionStatuses.SUBMITTED) {
        const siblingUpdated = await repository.transitionStatus(
          siblingId,
          [
            vendorSubmissionStatuses.DRAFT,
            vendorSubmissionStatuses.READY,
            vendorSubmissionStatuses.SUBMITTING,
            vendorSubmissionStatuses.FAILED,
            vendorSubmissionStatuses.NEEDS_REVIEW,
          ],
          {
            status: vendorSubmissionStatuses.SUBMITTED,
            provider: adapter.provider,
            vendorExternalOrderId: submitResult.externalId || null,
            ...(primarySubmission.payloadSnapshot?.vendorClientOrderId ? {
              payloadSnapshot: { ...sibling.payloadSnapshot, vendorClientOrderId: primarySubmission.payloadSnapshot.vendorClientOrderId,
                ...(['BURGERPRINTS', 'MERCHIZE', 'TWINKLPRINT', 'BEEFUL'].includes(adapter.provider) ? { bundledSubmissionIds: primarySubmission.payloadSnapshot.bundledSubmissionIds } : {}) },
            } : {}),
            submittedResponse: stripUnsafe(submitResult.response || null),
            submittedBy: authContext?.accountId || null,
            submittedAt: new Date(),
            statusHistory: appendStatusHistory(
              sibling,
              vendorSubmissionStatuses.SUBMITTED,
              authContext,
              `Submitted to ${adapter.provider} (bundled with ${primarySubmission._id || primarySubmission.id})`,
            ),
          },
        );
        if (siblingUpdated) {
          await reconcileSubmission(siblingUpdated);
          await recordSubmissionOperation({
            action: 'VENDOR_SUBMISSION_SUBMITTED',
            submission: siblingUpdated,
            authContext,
            changes: { status: { from: sibling.status, to: vendorSubmissionStatuses.SUBMITTED } },
            metadata: { provider: adapter.provider, bundledWith: String(primarySubmission._id || primarySubmission.id) },
          });
          await repairProductionHandoff(siblingUpdated, authContext);
        }
      }
    } catch (siblingError) {
      if (retryHandoff) throw siblingError;
      logger.error('Failed to sync sibling bundled submission on success', {
        siblingId,
        primarySubmissionId: primarySubmission._id || primarySubmission.id,
        error: siblingError,
      });
    }
  }
}

async function syncBundledSiblingSubmissionsOnFailure(primarySubmission, error, adapter, authContext) {
  const bundledSubmissionIds = Array.isArray(primarySubmission.payloadSnapshot?.bundledSubmissionIds)
    ? primarySubmission.payloadSnapshot.bundledSubmissionIds.filter((id) => String(id) !== String(primarySubmission._id || primarySubmission.id))
    : [];

  if (!bundledSubmissionIds.length) return;

  const failureReason = error.message || 'Vendor submit failed';
  const response = stripUnsafe(error?.details?.response || null);

  for (const siblingId of bundledSubmissionIds) {
    try {
      const sibling = await repository.findById(siblingId);
      if (sibling && sibling.status !== vendorSubmissionStatuses.SUBMITTED) {
        const siblingFailed = await repository.transitionStatus(
          siblingId,
          [vendorSubmissionStatuses.DRAFT, vendorSubmissionStatuses.READY, vendorSubmissionStatuses.SUBMITTING],
          {
            status: vendorSubmissionStatuses.FAILED,
            provider: adapter.provider,
            submittedResponse: response,
            failedBy: authContext?.accountId || null,
            failedAt: new Date(),
            failureReason,
            statusHistory: appendStatusHistory(sibling, vendorSubmissionStatuses.FAILED, authContext, failureReason),
          },
        );
        if (siblingFailed) {
          await reconcileSubmission(siblingFailed);
          await recordSubmissionOperation({
            action: 'VENDOR_SUBMISSION_FAILED',
            submission: siblingFailed,
            authContext,
            changes: { status: { from: sibling.status, to: vendorSubmissionStatuses.FAILED } },
            metadata: { provider: adapter.provider, bundledWith: String(primarySubmission._id || primarySubmission.id) },
          });
        }
      }
    } catch (siblingError) {
      logger.error('Failed to sync sibling bundled submission on failure', {
        siblingId,
        primarySubmissionId: primarySubmission._id || primarySubmission.id,
        error: siblingError,
      });
    }
  }
}

async function assertBeefulItems(snapshot, credential, lines) {
  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  const ids = items.map(item => snapshotId(item.vendorCostCenter));
  const centers = await vendorPublic.listActiveVendorCostCentersByIds(ids);
  const byId = new Map(centers.map(row => [snapshotId(row), row]));
  for (const [index, item] of items.entries()) {
    const center = byId.get(ids[index]);
    if (!center || String(center.vendorId) !== credential.vendorId
      || String(center.vendorProductId) !== snapshotId(item.vendorProduct)
      || center.sku?.trim().toUpperCase() !== lines[index]?.sku || !(center.baseCostAmount > 0)) {
      throw validationError('Check BeeFul SKU mapping and price before submitting: ' + lines[index]?.sku);
    }
  }
  await vendorPublic.assertBeefulStock(credential, lines);
}

async function assertBundleReady(submission, vendorId) {
  const submissionId = String(submission._id || submission.id);
  for (const id of submission.payloadSnapshot?.bundledSubmissionIds || []) {
    if (String(id) === submissionId) continue;
    const sibling = await repository.findById(id);
    const vendor = sibling?.payloadSnapshot?.vendorProduct?.vendor;
    if (sibling?.status !== vendorSubmissionStatuses.READY
      || String(sibling.orderId) !== String(submission.orderId)
      || String(vendor?.id || vendor?._id || '') !== vendorId) {
      throw conflict('Vendor bundle contains a submission that is no longer ready');
    }
    const order = await orderPublic.assertMarketplaceAllowsFulfillment(sibling.orderId, sibling.orderItemId);
    await assertDispatchAllowed(order, sibling);
  }
}

async function mangoteePreferredCarrier(payload, snapshot = {}) {
  const country = String(payload.country || '').trim().toUpperCase();
  const method = String(payload.shipping_method || '').trim().toLowerCase();
  if (!['US', 'USA', 'UNITED STATES'].includes(country) || method !== 'standard' || payload.label_url) return null;

  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  const productId = (item) => String(item.vendorProduct?.id || item.vendorProduct?._id || '');
  const sku = (value) => String(value || '').trim().toUpperCase();
  const productIds = [...new Set(items.map(productId).filter(Boolean))];

  const candidatesByProduct = new Map(await Promise.all(productIds.map(async (id) => {
    try {
      const options = await vendorPublic.getVendorProductOptions(id);
      return [id, options?.allCandidates || []];
    } catch (error) {
      if (error.statusCode !== httpStatus.NOT_FOUND) throw error;
      return [id, []];
    }
  })));
  const variants = items.map((item) => {
    const selectedSku = sku(item.vendorCostCenter?.sku);
    const candidate = candidatesByProduct.get(productId(item))?.find((row) => selectedSku && sku(row.sku) === selectedSku);
    return { sku: selectedSku, productionLine: String(candidate?.productionLine || '').trim().toUpperCase() };
  });
  const unresolved = variants.filter((variant) => !variant.productionLine);
  if (unresolved.length) {
    throw validationError('MangoTee production line could not be verified for the selected SKU. Refresh the vendor catalog and retry.', {
      skus: unresolved.map((variant) => variant.sku).filter(Boolean),
    });
  }
  const supportsCarrier = variants.every((variant) => ['US1', 'TIKTOK'].includes(variant.productionLine));
  return supportsCarrier ? String(snapshot.preferredCarrier || '').trim() || 'auto' : null;
}

async function buildSubmitPayload(submission, { adapter, operationKey, sandbox, burgerprintsCredential, order, metadata }) {
  const readySubmission = await refreshSubmissionVendorUrls(submission);
  let catalogSkus;
  if (burgerprintsCredential) {
    const snapshot = readySubmission.payloadSnapshot || {};
    const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
    if (order?.salesChannelCode === 'AMAZON') {
      const ids = items.map((item) => item.vendorCostCenter?.id || item.vendorCostCenter?._id);
      if (ids.some((id) => !id)) throw validationError('BurgerPrints facility is missing; cannot verify shipping');
      const centers = await vendorPublic.listActiveVendorCostCentersByIds(ids);
      const byId = new Map((centers || []).map((center) => [String(center.id || center._id), center]));
      if (ids.some((id) => !vendorPublic.getBurgerprintsShipping(order, byId.get(String(id))))) {
        throw validationError('BurgerPrints shipping is unavailable for the selected facility and destination');
      }
    }
    catalogSkus = await vendorPublic.resolveBurgerprintsCatalogSkus(burgerprintsCredential, items.map((item) => ({
      productId: item.vendorProduct?.code || item.vendorProductSnapshot?.code,
      sku: item.vendorCostCenter?.sku,
    })));
  }
  let taskImages;
  if (['TWINKLPRINT', 'BEEFUL'].includes(adapter.provider)) {
    const tasks = await productionPublic.getTasksByOrderId(submission.orderId, { system: true });
    taskImages = new Map(tasks.map(task => [
      snapshotId(task), task.listingSnapshot?.productImageUrl || task.orderItemSnapshot?.productImageUrl,
    ]));
  }
  const payload = adapter.buildPayload(readySubmission, { idempotencyKey: operationKey, sandbox, catalogSkus, order, metadata, taskImages });
  if (adapter.validateImageSizes) {
    adapter.validatePayload(payload);
    await adapter.validateImageSizes(payload, readySubmission.payloadSnapshot, mediaPublic.getAsset);
  }
  if (adapter.provider === 'MANGOTEE') {
    const carrier = await mangoteePreferredCarrier(payload, readySubmission.payloadSnapshot);
    if (carrier) return { ...payload, preferred_carrier: carrier };
  }
  return payload;
}

async function assertTwinklprintSubmissionStock(snapshot, credential) {
  if (!credential) throw validationError('Vendor credentials are not configured');
  const items = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  await vendorPublic.assertTwinklprintStock(credential, items.map(item => ({
    productCode: item.vendorProduct?.code || item.vendorProductSnapshot?.code,
    sku: item.vendorCostCenter?.sku,
    printTech: item.vendorCostCenter?.metadata?.twinklprint?.printTech,
  })));
}

async function placeTwinklprintOrder(submissionId, { vendorExternalOrderId, expectedTotalAmount }, authContext) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  const vendor = submission.payloadSnapshot?.vendorProduct?.vendor;
  const vendorId = String(vendor?.id || vendor?._id || '');
  const payable = row => row.provider === 'TWINKLPRINT' && row.status === vendorSubmissionStatuses.SUBMITTED
    && row.vendorExternalOrderId === vendorExternalOrderId && row.payloadSnapshot?.vendorClientOrderId === vendorExternalOrderId
    && row.submittedResponse?.order_id === vendorExternalOrderId && row.submittedResponse.placed === false
    && row.submittedResponse.status === 'New' && row.submittedResponse.awaitingPaymentAmount === expectedTotalAmount
    && row.vendorCost?.totalAmount == null && snapshotId(row.payloadSnapshot.vendorProduct?.vendor) === vendorId;
  if (!vendorId || !payable(submission)) throw conflict('This submission is not awaiting TwinklPrint payment');

  const members = await repository.listCostBundle(submission);
  const ids = new Set(members.map(snapshotId));
  const owner = members.find(row => {
    if (ids.size > 1 && row.payloadSnapshot?.bundledItems?.length !== ids.size) return false;
    const expected = new Set([snapshotId(row), ...(row.payloadSnapshot?.bundledSubmissionIds || []).map(String)]);
    return expected.size === ids.size && [...expected].every(id => ids.has(id));
  });
  if (!owner || !ids.has(String(submissionId)) || !members.every(payable)) {
    throw conflict('Verify the TwinklPrint order and all bundled submissions before payment');
  }
  const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, 'TWINKLPRINT');
  if (!credential) throw validationError('TwinklPrint credentials are not configured');
  const order = await vendorPublic.getTwinklprintOrder(vendorExternalOrderId, { credential });
  if (order.OrderId !== vendorExternalOrderId || moneyToMinorUnits(order.total) !== expectedTotalAmount
    || !matchesVendorItems(members, order.items)) {
    throw conflict('TwinklPrint order items or total changed. Verify the order before payment');
  }
  let paidStatus = order.Status;
  if (order.Status === 'New' && !order.payment_id && !order.charge) {
    for (const row of members) await orderPublic.assertMarketplaceAllowsFulfillment(row.orderId, row.orderItemId);
    await assertTwinklprintSubmissionStock(owner.payloadSnapshot, credential);
    const anchor = members.reduce((a, b) => snapshotId(a) < snapshotId(b) ? a : b);
    if (!await repository.claimTwinklprintPlace(anchor, new Date())) {
      throw conflict('TwinklPrint payment is already in progress or the order changed');
    }
    try {
      const receipt = await vendorPublic.placeTwinklprintOrder(credential, vendorExternalOrderId);
      if (receipt?.order_id !== vendorExternalOrderId || receipt.status !== 'Confirmed') throw new Error();
      paidStatus = receipt.status;
    } catch (error) {
      // Leave the claim in place on an ambiguous result. A later attempt must read the vendor order again.
      if (!error.insufficientBalance) throw conflict('Verify TwinklPrint payment before trying again');
      paidStatus = null;
    }
  } else if (!['Confirmed', 'Producing', 'Shipped', 'Delivered'].includes(order.Status)) {
    throw conflict('TwinklPrint order cannot be placed in its current state');
  }

  const count = await repository.finishTwinklprintPlace(members, paidStatus);
  if (count !== members.length) throw conflict('TwinklPrint payment state changed. Refresh the order');
  await recordSubmissionOperation({
    action: paidStatus ? 'VENDOR_SUBMISSION_PAYMENT_CONFIRMED' : 'VENDOR_SUBMISSION_PAYMENT_PENDING',
    submission, authContext, metadata: { provider: 'TWINKLPRINT', vendorExternalOrderId, expectedTotalAmount },
  });
  if (!paidStatus) return toVendorSubmissionDto(submission);
  const response = { ...submission.submittedResponse, placed: true, status: paidStatus };
  delete response.awaitingPaymentAmount;
  return toVendorSubmissionDto({ ...submission, submittedResponse: response });
}

async function submitToVendor(submissionId, payload = {}, authContext, retry = null) {
  const dryRun = payload.dryRun !== false;
  let submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  const currentOrder = await orderPublic.assertMarketplaceAllowsFulfillment(submission.orderId, submission.orderItemId);
  const action = retry ? 'RETRY_VENDOR' : 'SUBMIT';
  if (retry && (String(retry._id) !== String(submission._id) || String(retry.orderItemId) !== String(submission.orderItemId)
    || retry.__v !== submission.__v || submission.vendorExternalOrderId || submission.submittedAt || submission.vendorOrderCode)) {
    throw conflict('Vendor submission changed during retry');
  }
  if (!dryRun && submission.status === vendorSubmissionStatuses.READY) await assertDispatchAllowed(currentOrder, submission, action);

  if (submission.status === vendorSubmissionStatuses.SUBMITTED) {
    if (dryRun) return toVendorSubmissionDto(submission, { detail: true });
    await reconcileSubmission(submission);
    if (submission.submittedResponse) {
      await syncBundledSiblingSubmissionsOnSuccess(submission, { externalId: submission.vendorExternalOrderId, response: submission.submittedResponse }, { provider: submission.provider }, authContext);
      await syncVendorCosts(submission);
    }
    await repairProductionHandoff(submission, authContext);
    return toVendorSubmissionDto(submission, { detail: true });
  }

  const vendor = submission.payloadSnapshot?.vendorProduct?.vendor || {};
  const vendorId = String(vendor.id || vendor._id || '').trim();
  const integration = vendorId
    ? await vendorPublic.getVendorIntegrationAssignment(vendorId)
    : null;
  const provider = String(integration?.adapterKey || integration?.providerKey || '').trim().toUpperCase();
  const requestedProvider = String(payload.provider || '').trim().toUpperCase();
  if (!vendorId || !integration) throw validationError('Vendor integration is not configured');
  if (provider === 'CUSTOM') throw validationError('Generic API vendor submission is not supported');
  if (!provider) throw validationError('Native vendor integration is not configured');
  if (!dryRun && integration.status !== 'CONNECTED') {
    throw validationError('Native vendor integration is not connected', { provider });
  }
  if (requestedProvider && requestedProvider !== provider) {
    throw validationError('Provider does not match mapped vendor');
  }
  const adapter = submitRegistry.getAdapter(provider);
  if (provider === 'BEEFUL') assertOutboundAllowed();

  if (submission.status === vendorSubmissionStatuses.SUBMITTING && submission.merchizeImport?.stage === 'PENDING') {
    return toVendorSubmissionDto(submission, { detail: true });
  }
  if (submission.status !== vendorSubmissionStatuses.READY) {
    throw conflict('Vendor submission is not ready to submit', { status: submission.status });
  }

  const repairing = Boolean(retry || submission.replacesSubmissionId);
  if (repairing) assertCurrentAddress(currentOrder);
  submission = await refreshSubmissionOrderSnapshot(submission, repairing ? currentOrder : null);
  if (retry) retry.__v = submission.__v;
  if (!submission.payloadSnapshot?.bundledItems?.length) {
    submission = await bundleReadySiblingSubmissions(submission, authContext, provider);
    if (retry) retry.__v = submission.__v;
  }
  const twinklprintShipping = provider === 'TWINKLPRINT' && currentOrder?.salesChannelCode === 'AMAZON'
    ? twinklprintAmazonShipping(currentOrder, submission.payloadSnapshot?.orderSnapshot?.shippingAddress)
    : null;
  submission = await refreshSubmissionVendorCostCenter(submission, provider, twinklprintShipping);
  if (retry) retry.__v = submission.__v;
  const fulfillmentOrder = await refreshLngFulfillmentOrder(submission, authContext);
  if (fulfillmentOrder) {
    submission = await updateReadySnapshot(submissionId, {
      ...(submission.payloadSnapshot || {}),
      fulfillmentOrder,
    }, submission.__v);
    if (retry) retry.__v = submission.__v;
  }

  const operationKey = `vendor-submission:${submissionId}`;
  const sandbox = provider === 'BURGERPRINTS' && integration.metadata?.sandbox === true;
  const burgerprintsCredential = provider === 'BURGERPRINTS'
    ? await vendorPublic.getVendorIntegrationCredential(vendorId, provider)
    : null;
  if (provider === 'BURGERPRINTS' && !burgerprintsCredential) {
    throw validationError('Vendor credentials are not configured');
  }
  const order = provider === 'BURGERPRINTS' ? await orderPublic.findById(submission.orderId) : undefined;
  const metadata = twinklprintShipping
    ? { ...integration.metadata, shippingMethod: twinklprintShipping.method }
    : integration.metadata;
  const payloadOptions = { adapter, operationKey, sandbox, burgerprintsCredential, order, metadata };
  const reserveClientId = ['MANGOTEE', 'PRINTWAY', 'MERCHIZE', 'BURGERPRINTS', 'TWINKLPRINT', 'BEEFUL'].includes(provider);
  const beeCredential = provider === 'BEEFUL'
    ? await vendorPublic.getVendorIntegrationCredential(vendorId, provider, { refreshIfExpiring: false })
    : null;
  if (provider === 'BEEFUL' && !beeCredential) throw validationError('BeeFul credentials are not configured');

  if (dryRun) {
    const submitPayload = await buildSubmitPayload(submission, payloadOptions);
    adapter.validatePayload(submitPayload);
    if (provider === 'TWINKLPRINT') {
      const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, provider);
      await assertTwinklprintSubmissionStock(submission.payloadSnapshot, credential);
    }
    if (beeCredential) await assertBeefulItems(submission.payloadSnapshot, beeCredential, submitPayload.line_items);
    return {
      provider: adapter.provider,
      dryRun: true,
      payload: stripUnsafe(submitPayload),
      validation: { ok: true },
    };
  }

  const taskIds = [...new Set([
    submission.productionTaskId,
    ...(submission.payloadSnapshot?.bundledTaskIds || []),
    ...(fulfillmentOrder?.items || submission.payloadSnapshot?.fulfillmentOrder?.items || [])
      .map(item => item.metadata?.productionTaskId),
  ].filter(Boolean).map(String))];
  if (retry && taskIds.length > 1) throw conflict('Review this order in Vendor Handoff before resending');
  let claimed = await withCurrentVendorSelection(submission, () => repository.claimReadyForSubmit(submissionId, {
    provider, operationKey, claimedAt: new Date(), taskIds, version: submission.__v,
  }), Boolean(submission.replacesSubmissionId || (retry && currentOrder?.hasBlockingCase)));
  if (!claimed) throw conflict('Vendor submission is already being processed');

  let submitResult;
  let dispatchStarted = false;
  try {
    if (reserveClientId) {
      const vendorClientOrderId = await vendorOrderId.allocate(claimed, provider, vendorId);
      const reserved = await repository.transitionClaim(claimed, {
        payloadSnapshot: {
          ...claimed.payloadSnapshot,
          vendorClientOrderId,
          ...(provider === 'MERCHIZE' ? { merchizeExternalOrderId: vendorClientOrderId } : {}),
        },
      });
      if (!reserved) throw conflict('Vendor submission changed before dispatch');
      claimed = reserved;
    }
    const submitPayload = await buildSubmitPayload(claimed, payloadOptions);
    adapter.validatePayload(submitPayload);
    const credential = beeCredential || burgerprintsCredential || await vendorPublic.getVendorIntegrationCredential(vendorId, provider);
    if (!credential) throw validationError('Vendor credentials are not configured');
    await assertBundleReady(claimed, vendorId);
    const latestOrder = await orderPublic.assertMarketplaceAllowsFulfillment(claimed.orderId, claimed.orderItemId);
    if (repairing) {
      assertCurrentAddress(latestOrder);
      if (!isDeepStrictEqual(currentOrder?.shippingAddress, latestOrder?.shippingAddress)) {
        throw conflict('Shipping address changed before dispatch', { reason: 'CASE_BLOCKED' });
      }
    }
    await assertDispatchAllowed(latestOrder, claimed, action);
    for (const item of claimed.payloadSnapshot?.fulfillmentOrder?.items || []) {
      const itemId = item.metadata?.lngOrderItemId;
      if (String(itemId) !== String(claimed.orderItemId)) await assertDispatchAllowed(latestOrder, { orderItemId: itemId });
    }
    if (provider === 'TWINKLPRINT') await assertTwinklprintSubmissionStock(claimed.payloadSnapshot, credential);
    if (beeCredential) await assertBeefulItems(claimed.payloadSnapshot, beeCredential, submitPayload.line_items);
    dispatchStarted = true;
    submitResult = await adapter.submitPayload(submitPayload, { credential, idempotencyKey: operationKey });
  } catch (error) {
    if (!dispatchStarted && error.details?.reason === 'CASE_BLOCKED') {
      await repository.transitionClaim(claimed, {
        status: retry ? vendorSubmissionStatuses.FAILED : vendorSubmissionStatuses.READY, submitClaimedAt: null,
      });
      throw error;
    }
    const vendorHttpStatus = Number(error?.details?.statusCode);
    const qcDispatch = authContext?.source === 'PRODUCTION_QC_DISPATCH';
    const inconclusiveReceipt = vendorHttpStatus === 409 || (vendorHttpStatus >= 200 && vendorHttpStatus < 300);
    const transportStatus = vendorHttpStatus || Number(error.statusCode);
    const ambiguousResponse = dispatchStarted && (transportStatus >= 500 || transportStatus === 408 || inconclusiveReceipt);
    if (qcDispatch && !dispatchStarted && (!error.statusCode || error.statusCode >= 500)) {
      await repository.transitionClaim(claimed, {
        status: vendorSubmissionStatuses.READY, submitClaimedAt: null,
      });
      throw error;
    }
    const knownUnsent = reserveClientId && !dispatchStarted;
    if (knownUnsent || (!ambiguousResponse && (error?.details?.response || error?.statusCode === 400))) {
      const stockFailure = !dispatchStarted && ['BEEFUL', 'TWINKLPRINT'].includes(provider)
        && error.statusCode === 409 && /^(BeeFul|TwinklPrint) SKU .+ out of stock(:|$)/i.test(error.message);
      const failed = await repository.transitionClaim(claimed, {
        status: vendorSubmissionStatuses.FAILED,
        provider: adapter.provider,
        submittedResponse: stockFailure ? { errors: [{ code: 'OUT_OF_STOCK' }] } : stripUnsafe(error?.details?.response || null),
        failedBy: authContext?.accountId || null,
        failedAt: new Date(),
        failureReason: error.message || 'Vendor submit failed',
        statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.FAILED, authContext, error.message || 'Vendor submit failed'),
      });
      if (failed) {
        await recordSubmissionOperation({
          action: 'VENDOR_SUBMISSION_FAILED', submission: failed, authContext,
          changes: {
            status: { from: vendorSubmissionStatuses.SUBMITTING, to: vendorSubmissionStatuses.FAILED },
            reasonCode: error?.details?.response ? 'VENDOR_SUBMIT_REJECTED' : 'VENDOR_SUBMIT_INVALID',
          },
          metadata: { provider: adapter.provider },
        });
        if (!knownUnsent) await syncBundledSiblingSubmissionsOnFailure(claimed, error, adapter, authContext);
        await openVendorFailureCase(failed);
      }
    } else {
      const needsReview = await repository.transitionClaim(claimed, {
        status: vendorSubmissionStatuses.NEEDS_REVIEW,
        failedBy: authContext?.accountId || null,
        failedAt: new Date(),
        failureReason: error.message || 'Vendor submit outcome is unknown',
        statusHistory: appendStatusHistory(claimed, vendorSubmissionStatuses.NEEDS_REVIEW, authContext, 'Ambiguous vendor response'),
      });
      if (needsReview) {
        await reconcileSubmission(needsReview);
        await recordSubmissionOperation({
          action: 'VENDOR_SUBMISSION_NEEDS_REVIEW', submission: needsReview, authContext,
          changes: { status: { from: vendorSubmissionStatuses.SUBMITTING, to: vendorSubmissionStatuses.NEEDS_REVIEW } },
          metadata: { provider: adapter.provider },
        });
      }
    }
    throw error;
  }
  if (adapter.provider === 'MERCHIZE' && (submitResult.importPending
      || ['pending', 'processing'].includes(submitResult.response?.data?.status))) {
    const receiptId = String(submitResult.externalId || '').trim();
    const waiting = await repository.transitionClaim(claimed, {
      status: receiptId ? vendorSubmissionStatuses.SUBMITTING : vendorSubmissionStatuses.NEEDS_REVIEW,
      submittedResponse: stripUnsafe(submitResult.response || null),
      ...(receiptId ? {
        vendorExternalOrderId: receiptId,
        merchizeImport: { receiptId, stage: 'PENDING' },
        submittedBy: authContext?.accountId || null,
      } : { failedAt: new Date(), failureReason: 'Merchize accepted the request without an import receipt. Verify before retrying.' }),
    });
    if (!waiting) throw conflict('Vendor submission state changed during submit');
    if (!receiptId) await reconcileSubmission(waiting);
    return toVendorSubmissionDto(waiting, { detail: true });
  }

  const updated = await repository.transitionClaim(claimed, {
    status: vendorSubmissionStatuses.SUBMITTED,
    provider: adapter.provider,
    vendorExternalOrderId: submitResult.externalId || null,
    submittedResponse: stripUnsafe(submitResult.response || null),
    submittedBy: authContext?.accountId || null,
    submittedAt: new Date(),
    statusHistory: appendStatusHistory(submission, vendorSubmissionStatuses.SUBMITTED, authContext, `Submitted to ${adapter.provider}`),
  });
  if (!updated) throw conflict('Vendor submission state changed during submit');
  await reconcileSubmission(updated);
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_SUBMITTED', submission: updated, authContext,
    changes: { status: { from: submission.status, to: vendorSubmissionStatuses.SUBMITTED } },
    metadata: { provider: adapter.provider },
  });

  await repairProductionHandoff(updated, authContext);
  await syncBundledSiblingSubmissionsOnSuccess(updated, submitResult, adapter, authContext);
  await syncVendorCosts(updated);

  return toVendorSubmissionDto(updated, { detail: true });
}

async function finalizeMerchizeHandoff(row, authContext) {
  await reconcileSubmission(row);
  await repairProductionHandoff(row, authContext);
  await syncBundledSiblingSubmissionsOnSuccess(row, {
    externalId: row.vendorExternalOrderId, response: row.submittedResponse,
  }, { provider: 'MERCHIZE' }, authContext, true);
  await syncVendorCosts(row);
  await repository.updateMerchizeImport(row, { merchizeImport: null });
}

async function reconcileMerchizeImports(limit) {
  const authContext = { system: true, source: 'VENDOR_SUBMISSION_RECOVERY_SCHEDULER' };
  const rows = await repository.listMerchizeImports(limit);
  const counts = { checked: rows.length, failed: 0, submitted: 0 };
  for (const row of rows) {
    let active = row;
    try {
      if (row.merchizeImport.stage === 'HANDOFF') {
        await finalizeMerchizeHandoff(row, { ...authContext, accountId: row.submittedBy });
        continue;
      }
      const snapshot = row.payloadSnapshot || {};
      const vendorId = snapshotId(snapshot.vendorProduct?.vendor);
      const adapter = submitRegistry.getAdapter('MERCHIZE');
      const credential = await vendorPublic.getVendorIntegrationCredential(vendorId, 'MERCHIZE', { refreshIfExpiring: false });
      const reference = snapshot.vendorClientOrderId || snapshot.merchizeExternalOrderId;
      const result = await adapter.fetchImportResult(row.merchizeImport.receiptId, { credential, reference });
      if (result.status === 'pending') {
        await repository.updateMerchizeImport(row, {});
        continue;
      }
      const failed = result.status === 'failed';
      const status = failed ? vendorSubmissionStatuses.FAILED : vendorSubmissionStatuses.SUBMITTED;
      const detail = failed ? null : await adapter.fetchOrderDetail(row.vendorExternalOrderId, {
        credential, reference, identifier: result.identifier,
      });
      const reason = failed ? result.failureReason : 'Merchize confirmed order import';
      active = await repository.updateMerchizeImport(row, {
        status,
        statusHistory: appendStatusHistory(row, status, authContext, reason),
        ...(failed ? {
          failedAt: new Date(), failureReason: reason, merchizeImport: null,
        } : {
          submittedAt: new Date(), vendorOrderCode: detail.code,
          merchizeImport: { ...row.merchizeImport, stage: 'HANDOFF' },
        }),
      });
      if (!active) continue;
      await recordSubmissionOperation({
        action: failed ? 'VENDOR_SUBMISSION_FAILED' : 'VENDOR_SUBMISSION_SUBMITTED',
        submission: active, authContext,
        changes: { status: { from: row.status, to: status } },
        metadata: { provider: 'MERCHIZE' },
      });
      if (failed) {
        counts.failed += 1;
        await openVendorFailureCase(active);
      } else {
        await finalizeMerchizeHandoff(active, { ...authContext, accountId: active.submittedBy });
        counts.submitted += 1;
      }
    } catch (error) {
      logger.warn('merchize_import_reconciliation_delayed', {
        submissionId: String(row._id), phase: active?.merchizeImport?.stage, errorCode: error.code || null,
      });
      if (active?.merchizeImport) await repository.updateMerchizeImport(active, {});
    }
  }
  return counts;
}

async function reconcile(submissionId, payload = {}, authContext) {
  const submission = await loadSubmission(submissionId);
  assertCanAccessShop(submission.shopId, vendorSubmissionPermissions.WRITE, authContext);
  if (submission.status !== vendorSubmissionStatuses.NEEDS_REVIEW) {
    throw conflict('Only submissions needing review can be reconciled', { status: submission.status });
  }

  if (!['REMOTE_FOUND', 'REMOTE_NOT_FOUND'].includes(payload.outcome)) throw validationError('Invalid reconciliation outcome');
  const remoteFound = payload.outcome === 'REMOTE_FOUND';
  const rejected = !remoteFound && caseMode('VENDOR_NEEDS_REVIEW', submission.shopId) === 'live';
  const nextStatus = remoteFound ? vendorSubmissionStatuses.SUBMITTED
    : rejected ? vendorSubmissionStatuses.FAILED : vendorSubmissionStatuses.READY;
  const updated = await repository.transitionStatus(submissionId, [vendorSubmissionStatuses.NEEDS_REVIEW], {
    status: nextStatus,
    ...(remoteFound ? {
      vendorExternalOrderId: payload.vendorExternalOrderId,
      submittedBy: authContext?.accountId || null,
      submittedAt: new Date(),
    } : { submitClaimedAt: null, ...(rejected && { failedAt: new Date(), submittedResponse: null }) }),
    statusHistory: appendStatusHistory(submission, nextStatus, authContext, payload.reason || `Reconciled as ${payload.outcome}`),
  });
  if (!updated) throw conflict('Vendor submission state changed during reconciliation');
  await reconcileSubmission(updated);
  await recordSubmissionOperation({
    action: 'VENDOR_SUBMISSION_RECONCILED', submission: updated, authContext,
    changes: { status: { from: submission.status, to: nextStatus } },
    metadata: { outcome: payload.outcome },
  });
  if (remoteFound) {
    await repairProductionHandoff(updated, authContext);
    if (['MANGOTEE', 'PRINTWAY', 'BURGERPRINTS', 'TWINKLPRINT', 'BEEFUL'].includes(updated.provider)) {
      await syncBundledSiblingSubmissionsOnSuccess(updated, {
        externalId: updated.vendorExternalOrderId,
      }, { provider: updated.provider }, authContext);
    }
    await syncVendorCosts(updated);
  }
  return toVendorSubmissionDto(updated, { detail: true });
}

async function listLatestByProductionTaskIds(productionTaskIds = [], authContext) {
  const ids = [...new Set((productionTaskIds || []).map(String).filter(Boolean))];
  ids.forEach((id) => assertValidObjectId(id, 'productionTaskId'));
  const submissions = await repository.listLatestByProductionTaskIds(ids);
  if (authContext) {
    await Promise.all(submissions.map(submission => assertCanReadSubmission(submission, authContext)));
  }
  return submissions.map((submission) => toVendorSubmissionDto(submission, { detail: true }));
}

async function findClaimedBundleOwnerForProductionTask(orderId, productionTaskId) {
  const owner = await repository.findClaimedBundleOwner({ orderId, productionTaskId }, [
    vendorSubmissionStatuses.SUBMITTING,
    vendorSubmissionStatuses.SUBMITTED,
    vendorSubmissionStatuses.NEEDS_REVIEW,
  ]);
  return owner ? { id: snapshotId(owner), status: owner.status } : null;
}

async function getByProductionTaskId(productionTaskId) {
  assertValidObjectId(productionTaskId, 'productionTaskId');
  return toVendorSubmissionDto(await repository.findByProductionTaskId(productionTaskId), { detail: true });
}

async function getByOrderItemId(orderItemId, options) {
  assertValidObjectId(orderItemId, 'orderItemId');
  return toVendorSubmissionDto(await repository.findByOrderItemId(orderItemId, options), { detail: true });
}

async function listSubmittedHistoryForTracking(orderItemId) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const submissions = await repository.listSubmittedHistoryForTracking(orderItemId);
  return submissions.map(submission => toVendorSubmissionDto(submission, { detail: true }));
}

async function getByProviderExternalOrderId({ provider, vendorExternalOrderId, orderItemId } = {}) {
  const normalizedProvider = String(provider || '').trim().toUpperCase();
  const normalizedExternalOrderId = String(vendorExternalOrderId || '').trim();
  if (!normalizedProvider || !normalizedExternalOrderId) return null;
  return toVendorSubmissionDto(await repository.findByProviderExternalOrderId({
    provider: normalizedProvider,
    vendorExternalOrderId: normalizedExternalOrderId,
    ...(orderItemId && { orderItemId }),
  }), { detail: true });
}

async function recordVendorOrderCode(submissionId, shopId, externalId, code, session) {
  assertValidObjectId(submissionId, 'submissionId');
  assertValidObjectId(shopId, 'shopId');
  if (typeof code !== 'string' || !code.trim() || code.length > 100 || /[\u0000-\u001f]/.test(code)) {
    throw validationError('Invalid vendor order code');
  }
  const saved = await repository.recordVendorOrderCode(submissionId, shopId, externalId, code.trim(), session);
  if (!saved) throw conflict('Vendor order identity changed; recheck required');
  return saved.vendorOrderCode;
}

module.exports = {
  listCaseDetails,
  getRematchPredecessor,
  buildCostCenterSnapshot,
  previewVendorCosts,
  previewCostForOrderItem,
  syncVendorCosts,
  recordVendorOrderCode,
  cancel,
  cancelAfterExternalCancellation,
  dispatchAfterQc,
  createAndSubmitFromProductionTask,
  createAndSubmitFulfillmentOrderFromProductionTask,
  createFromProductionTask,
  exportSubmissionsCsv,
  getByOrderItemId,
  getByProviderExternalOrderId,
  getByProductionTaskId,
  findClaimedBundleOwnerForProductionTask,
  getPayloadPreview,
  getSubmission,
  listSubmissions,
  listSubmittedForTracking,
  listSubmittedHistoryForTracking,
  listTrackingDiscoveryPage,
  listLatestByProductionTaskIds,
  markFailed,
  markSubmitted,
  recheckProductionTask,
  recheckReadyProductionTasks,
  reconcileMerchizeImports,
  reconcile,
  retry,
  placeTwinklprintOrder,
  submitToVendor,
  summarizePerformance,
  summarizePerformancePage,
  summarizeSubmissions,
};
