const crypto = require('crypto');
const httpStatus = require('../../../../shared/constants/httpStatus');
const errorCodes = require('../../../../shared/constants/errorCodes');
const AppError = require('../../../../shared/errors/appError');
const { assertValidObjectId } = require('../../../../shared/utils/objectId');
const authPublic = require('../../../auth/public');
const shipmentPublic = require('../../../shipment/public');
const auditPublic = require('../../../audit/public');
const orderPublic = require('../../../order/public');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const extensionCommandRepository = require('../../extensionCommand/repositories/extensionCommand.repository');
const { extensionCommandTypes, extensionCommandStatuses } = require('../../extensionCommand/constants/extensionCommand.constants');
const { amazonTrackingSubmissionStatuses } = require('../constants/amazonTrackingSubmission.constants');
const { toReportReceiptDto, toSubmissionDto, toSubmissionDetailDto, toLeasedPayloadDto, toPreviewDto, toTrackingOrdersDto, toCommandTrackingResultDto } = require('../dtos/amazonTrackingSubmission.dto');
const { getAmazonTrackingOutcomes, getShipmentOutcomes, terminalStatuses } = require('./amazonTrackingReport');

const forbidden = () => new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
const notFound = (message) => new AppError(message, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
const badRequest = (message) => new AppError(message, httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
const conflict = (message) => new AppError(message, httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);

function hashString(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val || ''), 'utf8').digest('hex');
}

function assertUserShopAccess(auth, shopId, permission) {
  if (auth?.system) return;
  if (auth?.tokenType === 'EXTENSION') throw forbidden();
  const scope = { scopeType: 'shop', scopeId: String(shopId) };
  if (!authPublic.canAccessScope(auth, permission, scope)) throw forbidden();
}

async function assertExtensionAgent(auth, clientId) {
  if (auth?.tokenType !== 'EXTENSION' || !auth.extensionTokenId) throw forbidden();
  const agent = await extensionCommandRepository.findAgentForToken(auth.extensionTokenId, clientId);
  if (!agent) throw notFound('Extension agent not registered');
  if (auth.actionRbac && (!agent.shopId || String(agent.shopId) !== String(auth.scopes?.[0]?.scopeId)
    || !authPublic.extensionAllows(auth, extensionCommandTypes.UPLOAD_TRACKING))) throw forbidden();
  return agent;
}

async function validateCommandLease(commandId, agent, leaseToken, auth, submissionId, allowTerminal = false) {
  const command = await extensionCommandRepository.findCommandById(commandId);
  if (!command) throw notFound('Command not found');
  if (String(command.agentId) !== String(agent._id)) throw forbidden();
  if (command.leaseTokenHash !== hashString(leaseToken)) throw forbidden();
  if (auth.actionRbac) {
    if (command.type !== extensionCommandTypes.UPLOAD_TRACKING || String(command.shopId) !== String(agent.shopId)
      || (submissionId && String(command.trackingSubmissionId) !== String(submissionId))) throw forbidden();
    const leased = [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING].includes(command.status)
      && command.leaseExpiresAt > new Date();
    if (!leased && command.status !== extensionCommandStatuses.WAITING_AMAZON
      && !(allowTerminal && terminalStatuses.includes(command.status))) throw conflict('Tracking command lease expired');
  }
  return command;
}

function buildTsvFeed(feedRows) {
  const templateHeaders = [
    'order-id',
    'order-item-id',
    'quantity',
    'ship-date',
    'carrier-code',
    'carrier-name',
    'tracking-number',
    'ship-method',
    'transparency_code',
    'ship_from_address_name',
    'ship_from_address_line1',
    'ship_from_address_line2',
    'ship_from_address_line3',
    'ship_from_address_city',
    'ship_from_address_county',
    'ship_from_address_state_or_region',
    'ship_from_address_postalcode',
    'ship_from_address_countrycode',
    'ship_from_supply_source_id',
  ];
  const tsvHeader = templateHeaders.join('\t') + '\r\n';
  const tsvLines = feedRows.map((r) => [
    r.externalOrderId || '',
    r.externalItemId || '',
    r.quantity || '',
    r.shipDate || '',
    r.carrierCode || '',
    r.carrierName,
    r.trackingNumber || '',
    r.shipMethod,
    '', // transparency_code
    '', // ship_from_address_name
    '', // ship_from_address_line1
    '', // ship_from_address_line2
    '', // ship_from_address_line3
    '', // ship_from_address_city
    '', // ship_from_address_county
    '', // ship_from_address_state_or_region
    '', // ship_from_address_postalcode
    '', // ship_from_address_countrycode
    '', // ship_from_supply_source_id
  ].join('\t') + '\r\n');
  const tsv = tsvHeader + tsvLines.join('');
  const checksum = sha256Hex(tsv);
  const filename = `shipping-confirmation-${Date.now()}.txt`;
  return { tsv, checksum, filename };
}

async function findConfirmationItems(shipments, options, parallelPreview = false) {
  const ids = [...new Set(shipments.map(s => s.orderItemId).filter(Boolean).map(String))];
  if (parallelPreview && ids.length > 250 && process.env.MONGO_PAGE_READ_STRATEGY !== 'direct') {
    const batchSize = Math.ceil(ids.length / 4);
    const batches = Array.from({ length: 4 }, (_, i) => ids.slice(i * batchSize, (i + 1) * batchSize));
    return (await Promise.all(batches.map(batch => orderPublic.findItemsForMarketplaceConfirmation(batch, options)))).flat();
  }
  return ids.length ? orderPublic.findItemsForMarketplaceConfirmation(ids, options) : [];
}

function marketplaceOrderId(shipment, item) {
  return (item?.replacementOfOrderItemId ? item.marketplaceExternalOrderId : shipment.externalOrderId) || '';
}

async function submittedShipDates(shopId, shipments) {
  const linked = new Map();
  for (const row of shipments) {
    if (row.marketplaceSubmissionId && ['SUBMITTED', 'CONFIRMED'].includes(row.marketplaceConfirmationStatus)) {
      linked.set(String(row._id), String(row.marketplaceSubmissionId));
    }
  }
  const dates = new Map();
  if (!linked.size) return dates;
  const batches = await repository.findShipDatesByIds(shopId, [...new Set(linked.values())]);
  for (const batch of batches) {
    for (const row of batch.rows || []) {
      const shipmentId = String(row.shipmentId);
      if (linked.get(shipmentId) === String(batch._id)) dates.set(shipmentId, row.shipDate);
    }
  }
  return dates;
}

async function resolveShipmentRows(shipments, {
  shopId, strict = false, allowBacklogTrackingFallback = false, keepSelectedItems = false,
  orderItemById = null, parallelPreview = false, confirmedHandoffs = [], scheduled = false,
} = {}) {
  const confirmations = new Map(confirmedHandoffs.map(entry => [entry.shipmentId, entry]));
  const missingDates = allowBacklogTrackingFallback && (!strict || scheduled || confirmations.size) ? shipments.filter(row =>
    row.orderId && row.trackingNumber && !row.reportedShippedAt && !row.observedDispatchedAt
    && row.status === 'SHIPPED' && (!shopId || String(row.shopId) === String(shopId))
    && ['PENDING', 'FAILED'].includes(row.marketplaceConfirmationStatus || 'PENDING')) : [];
  const [items, estimates, filedDates] = await Promise.all([
    orderItemById ? [] : findConfirmationItems(shipments, undefined, parallelPreview),
    missingDates.length ? orderPublic.firstTrackingDates(missingDates) : new Map(),
    !strict && !scheduled ? submittedShipDates(shopId, shipments) : null,
  ]);
  orderItemById ??= new Map(items.map(item => [String(item._id || item.id), item]));

  const validRows = [];
  const validShipmentIds = [];
  const skippedRows = [];

  for (const shipment of shipments) {
    const firstSeen = estimates.get(String(shipment._id));
    const {
      carrier, carrierCode, carrierName, shipDate: dispatchDate, previewDate, shipDateEstimated = false, shipMethod, trackingNumber,
      trackingFallbackApplied, trackingCarrierMismatch, carrierMethodMismatch, trackingMethodMismatch,
    } = await shipmentPublic.normalizeTrackingForAmazon(firstSeen ? { ...shipment, firstSeen } : shipment, { allowBacklogTrackingFallback });
    const filedDate = filedDates?.get(String(shipment._id));
    const shipDate = filedDate || dispatchDate;
    const isWrongShop = Boolean(shopId && String(shipment.shopId) !== String(shopId));
    const isNotShipped = shipment.status !== 'SHIPPED';
    const confirmationStatus = shipment.marketplaceConfirmationStatus || 'PENDING';

    if (strict) {
      if (isWrongShop) throw badRequest(`Shipment ${shipment._id} does not belong to shop ${shopId}`);
      if (isNotShipped) throw badRequest(`Shipment ${shipment._id} is not in SHIPPED status`);
    }

    const issues = [];
    if (isWrongShop) issues.push('wrong_shop');
    if (isNotShipped) issues.push('not_shipped');
    if (!shipment.externalOrderId) issues.push('missing_order_id');
    if (!carrierCode) issues.push('missing_carrier');
    if (!shipMethod) issues.push('missing_ship_method');
    if (!trackingNumber) issues.push('missing_tracking_number');
    if (trackingCarrierMismatch) issues.push('tracking_carrier_mismatch');
    if (carrierMethodMismatch) issues.push('carrier_method_mismatch');
    if (trackingMethodMismatch) issues.push('tracking_method_mismatch');
    // An operator may confirm the exact selected tracking and Pacific date even if the vendor omitted a dispatch time.
    const handoff = confirmations.get(String(shipment._id));
    const canConfirm = !shipDate && Boolean(previewDate && trackingNumber)
      && ['PENDING', 'FAILED'].includes(confirmationStatus);
    if (handoff && (handoff.trackingNumber !== trackingNumber || handoff.shipDate !== (shipDate || previewDate))) {
      throw conflict('Shipment tracking or ship date changed. Refresh the selection and confirm again.');
    }
    const operatorConfirmed = canConfirm && Boolean(handoff);
    // Scheduled uploads use the Pacific-capped estimate without asserting an operator handoff.
    const useEstimate = operatorConfirmed || (scheduled && canConfirm);
    if (!shipDate && !useEstimate) issues.push('missing_shipped_at');
    if (strict && allowBacklogTrackingFallback && !['PENDING', 'FAILED'].includes(confirmationStatus)) {
      issues.push('tracking_already_submitted');
    }
    if (strict && issues.length) {
      throw badRequest(`Shipment ${shipment._id} has incomplete or unverified tracking details (${issues.join(', ')})`);
    }
    const item = shipment.orderItemId ? orderItemById.get(String(shipment.orderItemId)) : null;
    const marketplaceQuantity = item?.marketplaceQuantity;
    if (shipment.orderItemId && (!Number.isSafeInteger(marketplaceQuantity) || marketplaceQuantity < 1)) {
      if (strict) throw badRequest(`Original marketplace quantity is unavailable for item ${shipment.orderItemId}; reimport the source order before uploading tracking`);
      issues.push('missing_marketplace_quantity');
    }
    if (item?.replacementOfOrderItemId && (!item.marketplaceExternalOrderId || !item.marketplaceExternalItemId)) {
      if (strict) throw badRequest(`Original marketplace identity is unavailable for item ${shipment.orderItemId}`);
      issues.push('missing_marketplace_identity');
    }
    if (keepSelectedItems && shipment.orderItemId && !(item?.marketplaceExternalItemId || item?.externalItemId)) {
      if (strict) throw badRequest(`Original marketplace item ID is unavailable for item ${shipment.orderItemId}`);
      issues.push('missing_marketplace_item_id');
    }

    const canConfirmShipDate = canConfirm && issues.length === 1 && issues[0] === 'missing_shipped_at';
    const row = {
      ...(canConfirmShipDate && { canConfirmShipDate }),
      ...(operatorConfirmed && { operatorConfirmed: true }),
      shipmentId: shipment._id,
      orderId: shipment.orderId || null,
      orderItemId: shipment.orderItemId || null,
      externalOrderId: marketplaceOrderId(shipment, item),
      externalItemId: item?.replacementOfOrderItemId ? item.marketplaceExternalItemId || null : item?.externalItemId || null,
      isReplacement: Boolean(item?.replacementOfOrderItemId),
      quantity: marketplaceQuantity || null,
      shipDate: shipDate || previewDate || '',
      shipDateEstimated: !filedDate && shipDateEstimated,
      carrier,
      carrierCode,
      carrierName,
      trackingNumber: issues.length && !canConfirmShipDate ? shipment.trackingNumber || '' : trackingNumber,
      shipMethod,
      trackingFallbackApplied,
      marketplaceConfirmationStatus: confirmationStatus,
      marketplaceConfirmedAt: shipment.marketplaceConfirmedAt || null,
      isReady: issues.length === 0,
      issues,
    };

    if (issues.length === 0) {
      validRows.push(row);
      validShipmentIds.push(shipment._id);
    } else {
      skippedRows.push(row);
    }
  }

  return { validRows, validShipmentIds, skippedRows };
}

async function prepareFeedRows(shipments, options = {}) {
  const { keepSelectedItems = false, validateOnly = false } = options;
  const { validRows, validShipmentIds, skippedRows } = await resolveShipmentRows(shipments, options);
  if (validateOnly) return { validShipmentIds, skippedRows };

  // Group validRows by externalOrderId
  const rowsByOrder = new Map();
  for (const row of validRows) {
    const key = row.externalOrderId || String(row.shipmentId);
    if (!rowsByOrder.has(key)) rowsByOrder.set(key, []);
    rowsByOrder.get(key).push(row);
  }

  const allItemIdsByOrder = new Map();
  if (keepSelectedItems) {
    const orderIds = [...new Set(validRows.filter(row => row.orderId && row.orderItemId).map(row => String(row.orderId)))];
    if (orderIds.length) {
      const allItems = await orderPublic.listItemsByOrderIds(orderIds, { limitPerOrder: Infinity });
      for (const item of allItems) {
        const orderId = String(item.orderId);
        if (!allItemIdsByOrder.has(orderId)) allItemIdsByOrder.set(orderId, []);
        allItemIdsByOrder.get(orderId).push(String(item._id));
      }
    }
  }

  const feedRows = [];
  for (const [, orderRows] of rowsByOrder) {
    const first = orderRows[0];
    const trackingDetails = new Set(orderRows.map(r => JSON.stringify([r.trackingNumber, r.carrierCode, r.carrierName, r.shipMethod, r.shipDate, r.marketplaceConfirmationStatus])));
    const allConfirmed = orderRows.every((r) => r.marketplaceConfirmationStatus === 'CONFIRMED');
    const hasSubmitted = orderRows.some((r) => r.marketplaceConfirmationStatus === 'SUBMITTED');
    const groupStatus = allConfirmed ? 'CONFIRMED' : hasSubmitted ? 'SUBMITTED' : (orderRows[0].marketplaceConfirmationStatus || 'PENDING');

    // Order-wide rows confirm every marketplace item, including any absent from the selection.
    const allItemIds = allItemIdsByOrder.get(String(first.orderId));
    const selectedItemIds = new Set(orderRows.map(row => String(row.orderItemId)));
    const coversOrder = allItemIds?.length === orderRows.length
      && orderRows.every(row => String(row.orderId) === String(first.orderId))
      && allItemIds.every(id => selectedItemIds.has(id));
    const requiresItemRows = orderRows.some(row => row.isReplacement) || (keepSelectedItems && orderRows.some(row => row.orderItemId) && !coversOrder);
    if (!requiresItemRows && trackingDetails.size === 1 && !skippedRows.some(row => row.externalOrderId === first.externalOrderId)) {
      feedRows.push({
        ...orderRows[0],
        shipDateEstimated: orderRows.some(row => row.shipDateEstimated),
        trackingFallbackApplied: orderRows.some(row => row.trackingFallbackApplied),
        itemCount: orderRows.length,
        shipmentIds: orderRows.map((r) => r.shipmentId),
        externalItemId: '',
        quantity: '',
        marketplaceConfirmationStatus: groupStatus,
        marketplaceConfirmedAt: orderRows[0].marketplaceConfirmedAt || null,
      });
    } else {
      for (const r of orderRows) {
        feedRows.push({
          ...r,
          itemCount: 1,
          shipmentIds: [r.shipmentId],
          externalItemId: r.externalItemId || '',
          quantity: r.quantity ? String(r.quantity) : '',
        });
      }
    }
  }

  const allDisplayRows = [...feedRows];
  for (const skipped of skippedRows) {
    allDisplayRows.push({
      ...skipped,
      itemCount: 1,
      shipmentIds: [skipped.shipmentId],
      externalItemId: skipped.externalItemId || '',
      quantity: skipped.quantity ? String(skipped.quantity) : '',
    });
  }

  return {
    validRows,
    validShipmentIds,
    feedRows,
    allDisplayRows,
  };
}

async function planScheduledBatch(shopId) {
  const shipments = await shipmentPublic.findShippedByShop(shopId, { limit: 0, pendingMarketplaceOnly: true });
  const { validShipmentIds, skippedRows } = await prepareFeedRows(shipments.filter(row => !row.trackingChanged), {
    shopId, allowBacklogTrackingFallback: true, keepSelectedItems: true, validateOnly: true, scheduled: true,
  });
  const [unmatched] = skippedRows;
  if (!unmatched) return { shipmentIds: validShipmentIds.slice(0, 100), warning: null };

  const order = String(unmatched.externalOrderId || unmatched.shipmentId).slice(0, 100);
  const tracking = String(unmatched.trackingNumber || '(missing)').slice(0, 100);
  return {
    shipmentIds: [],
    warning: `Amazon auto-upload paused. Order ${order}, tracking ${tracking}: ${unmatched.issues.join(', ')}.`,
  };
}

async function createManualDraft(payload = {}, authContext) {
  assertValidObjectId(payload.shopId, 'shopId');
  assertUserShopAccess(authContext, payload.shopId, 'ORDERS:WRITE');
  const ids = payload.shipmentIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || new Set(ids.map(String)).size !== ids.length) {
    throw badRequest('Provide 1 to 200 unique shipment IDs');
  }
  ids.forEach(id => assertValidObjectId(id, 'shipmentId'));
  const shipments = await shipmentPublic.findByIds(ids);
  if (shipments.length !== ids.length) throw badRequest('Some requested shipments were not found');
  const { validRows, validShipmentIds } = await prepareFeedRows(shipments, { shopId: payload.shopId, strict: true });
  if (!validRows.length || validRows.length !== ids.length) throw badRequest('Every requested shipment must produce a valid feed row');
  const itemKeys = new Set();
  for (const row of validRows) {
    if (!/^\d{3}-\d{7}-\d{7}$/.test(row.externalOrderId)) throw badRequest('An Amazon order ID is required');
    if (!/^\d+$/.test(row.externalItemId || '') || !Number.isInteger(Number(row.quantity)) || Number(row.quantity) < 1) {
      throw badRequest('Order item ID and positive quantity are required for manual drafts');
    }
    const key = `${row.externalOrderId}:${row.externalItemId}`;
    if (itemKeys.has(key)) throw badRequest('Duplicate order item in manual draft');
    itemKeys.add(key);
    if ([row.carrier, row.carrierCode, row.trackingNumber, row.shipMethod].some(value => /[\t\r\n]/.test(value))) {
      throw badRequest('Tracking feed fields cannot contain tabs or newlines');
    }
  }
  // Item-specific rows avoid replacing tracking for unselected items on the same order.
  validRows.sort((a, b) => `${a.externalOrderId}:${a.externalItemId}`.localeCompare(`${b.externalOrderId}:${b.externalItemId}`));
  const { tsv, checksum, filename } = buildTsvFeed(validRows);
  const existing = await repository.findDraftByChecksum(payload.shopId, checksum);
  if (existing?.explicitTrackingData) return toSubmissionDto(existing);
  return toSubmissionDto(await repository.create({
    shopId: payload.shopId,
    agentId: null,
    commandId: null,
    shipmentIds: validShipmentIds,
    rows: validRows,
    filename,
    tsv,
    checksum,
    rowCount: validRows.length,
    explicitTrackingData: true,
    status: amazonTrackingSubmissionStatuses.DRAFT,
  }));
}

async function createSubmission(payload, authContext, { scheduled = false } = {}) {
  assertUserShopAccess(authContext, payload.shopId, 'ORDERS:WRITE');

  const agent = await extensionCommandRepository.findAgentById(payload.agentId);
  if (!agent) throw notFound('Extension agent not found');
  if (String(agent.shopId) !== String(payload.shopId)) throw badRequest('Agent does not belong to the selected shop');
  if (agent.paused) throw conflict('Extension client is paused');

  const shipments = await shipmentPublic.findByIds(payload.shipmentIds);
  if (!shipments.length) throw notFound('No shipments found');
  if (scheduled && shipments.some(row => row.trackingChanged)) {
    throw conflict('Vendor tracking changed. Review before uploading.');
  }
  if (payload.allowBacklogTrackingFallback && shipments.length !== payload.shipmentIds.length) {
    throw badRequest('Select existing, unique shipments for backlog upload');
  }

  const { validRows, validShipmentIds, feedRows } = await prepareFeedRows(shipments, {
    shopId: payload.shopId,
    strict: true,
    keepSelectedItems: true,
    allowBacklogTrackingFallback: payload.allowBacklogTrackingFallback,
    confirmedHandoffs: payload.confirmedHandoffs,
    scheduled,
  });

  const { tsv, checksum, filename } = buildTsvFeed(feedRows);

  // Create submission record
  const submission = await repository.create({
    shopId: payload.shopId,
    agentId: payload.agentId,
    shipmentIds: validShipmentIds,
    rows: validRows,
    filename,
    tsv,
    rowCount: feedRows.length,
    checksum,
    explicitTrackingData: true,
    status: amazonTrackingSubmissionStatuses.PENDING,
  });

  const manualVersions = shipments.filter(row => row.provider === 'MANUAL' || row.awaitingVendorTracking || row.trackingChanged)
    .map(row => ({ id: row._id, updatedAt: row.updatedAt }));
  const confirmation = { status: 'SUBMITTED', submissionId: submission._id };
  const commandPayload = {
    type: extensionCommandTypes.UPLOAD_TRACKING,
    status: extensionCommandStatuses.QUEUED,
    shopId: payload.shopId,
    agentId: payload.agentId,
    trackingSubmissionId: submission._id,
    activeOrderKey: String(payload.agentId),
    createdByAccountId: authContext.accountId || null,
  };
  let command;
  try {
    if (manualVersions.length) {
      // The extension must never see a command for tracking an operator has since replaced.
      const linked = await repository.withTransaction(async session => {
        const result = await shipmentPublic.updateMarketplaceConfirmation(validShipmentIds, {
          ...confirmation, manualVersions, session,
        });
        if (result.matchedCount !== validShipmentIds.length) throw conflict('Tracking changed. Refresh and review before upload.');
        const queued = await extensionCommandRepository.createCommand(commandPayload, session);
        return repository.updateById(submission._id, { commandId: queued._id }, { session });
      });
      return toSubmissionDto(linked);
    }
    command = await extensionCommandRepository.createCommand(commandPayload);
  } catch (cmdErr) {
    await repository.updateById(submission._id, { status: amazonTrackingSubmissionStatuses.FAILED, errorMessage: cmdErr?.message });
    if (cmdErr?.code === 11000) throw conflict('Another operation is already active for this extension agent');
    throw cmdErr;
  }

  // Link commandId to submission
  const updatedSubmission = await repository.updateById(submission._id, { commandId: command._id });

  // Update shipments to SUBMITTED
  await shipmentPublic.updateMarketplaceConfirmation(validShipmentIds, confirmation);

  return toSubmissionDto(updatedSubmission);
}

async function sortPendingPreviewByDeadline(rows, { shopId, sort }) {
  const orderIds = [...new Set(rows.filter(row => row.orderId && !row.issues.includes('wrong_shop'))
    .map(row => String(row.orderId)))];
  const orders = orderIds.length
    ? await orderPublic.findOrdersByIds(orderIds, { select: '_id shopId shipByDate' })
    : [];
  const deadlines = new Map(orders.filter(order => String(order.shopId) === String(shopId))
    .map(order => [String(order._id), order.shipByDate ? new Date(order.shipByDate).getTime() : NaN]));
  const direction = sort === '-shipByDate' ? -1 : 1;

  return rows.map(row => {
    const deadline = deadlines.get(String(row.orderId));
    return { ...row, shipByDate: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null };
  }).sort((a, b) => {
    if (!a.shipByDate || !b.shipByDate) return Number(!a.shipByDate) - Number(!b.shipByDate);
    return direction * a.shipByDate.localeCompare(b.shipByDate);
  });
}

async function preparePendingPreviewRows(shipments, options) {
  const pending = shipments.filter(s => s.marketplaceConfirmationStatus !== 'CONFIRMED');
  const confirmed = shipments.filter(s => s.marketplaceConfirmationStatus === 'CONFIRMED');
  const [pendingItems, confirmedReplacements] = await Promise.all([
    findConfirmationItems(pending),
    findConfirmationItems(confirmed, { replacementsOnly: true }),
  ]);
  const orderItemById = new Map([...pendingItems, ...confirmedReplacements].map(i => [String(i._id || i.id), i]));
  const effectiveOrderId = shipment => marketplaceOrderId(shipment, orderItemById.get(String(shipment.orderItemId)));
  const pendingOrderIds = new Set(pending.map(effectiveOrderId).filter(Boolean));
  const overlaps = [];
  const confirmedIdentityRows = [];
  for (const shipment of confirmed) {
    const externalOrderId = effectiveOrderId(shipment);
    if (pendingOrderIds.has(externalOrderId)) overlaps.push(shipment);
    else confirmedIdentityRows.push({ shipmentId: shipment._id, externalOrderId, marketplaceConfirmationStatus: 'CONFIRMED' });
  }

  const hydratedById = new Map();
  if (overlaps.length) {
    // An overlapping confirmed row can set the group order or prevent whole-order confirmation.
    const [hydrated, remainingItems] = await Promise.all([
      shipmentPublic.findShippedByShop(options.shopId, { limit: 0, shipmentIds: overlaps.map(s => s._id) }),
      findConfirmationItems(overlaps.filter(s => !orderItemById.has(String(s.orderItemId)))),
    ]);
    for (const item of remainingItems) orderItemById.set(String(item._id || item.id), item);
    for (const shipment of hydrated) hydratedById.set(String(shipment._id), shipment);
    const changed = overlaps.some(shipment => {
      const current = hydratedById.get(String(shipment._id));
      return current?.marketplaceConfirmationStatus !== 'CONFIRMED' || current.externalOrderId !== shipment.externalOrderId
        || String(current.orderItemId) !== String(shipment.orderItemId);
    });
    if (changed) return null;
  }

  const relevant = shipments.map(s => s.marketplaceConfirmationStatus === 'CONFIRMED'
    ? hydratedById.get(String(s._id)) : s).filter(Boolean);
  const prepared = await prepareFeedRows(relevant, { ...options, orderItemById });
  return { ...prepared, confirmedIdentityRows };
}


async function prepareMongoPendingPreview(options) {
  const { shopId } = options;
  const { orderItemCollection } = orderPublic;
  const candidates = await shipmentPublic.findAmazonPendingPreviewCandidates?.(shopId, orderItemCollection);
  if (!candidates) return null;
  if (candidates.totalShipments === candidates.rows.length) {
    return { rows: candidates.rows, prepared: await prepareFeedRows(candidates.rows, options) };
  }

  const items = await findConfirmationItems(candidates.rows);
  const orderItemById = new Map(items.map(item => [String(item._id || item.id), item]));
  const pendingById = new Map();
  const pendingOrderIds = new Set();
  const replacements = [];
  for (const row of candidates.rows) {
    const item = orderItemById.get(String(row.orderItemId));
    const externalOrderId = marketplaceOrderId(row, item);
    if (typeof externalOrderId !== 'string'
      || String(row.previewParentId ?? '') !== String(item?.replacementOfOrderItemId || '')) return null;
    if (row.previewParentId) replacements.push({ ...row, externalOrderId });
    if (row.marketplaceConfirmationStatus !== 'CONFIRMED') {
      pendingById.set(String(row._id), row);
      if (externalOrderId) pendingOrderIds.add(externalOrderId);
    }
  }

  const preview = await shipmentPublic.summarizeAmazonPendingPreview(shopId, {
    orderItemCollection, replacements, pendingOrderIds: [...pendingOrderIds],
  });
  if (!preview) return null;
  const currentPending = preview.rows.filter(row => row.marketplaceConfirmationStatus !== 'CONFIRMED');
  if (currentPending.length !== pendingById.size || currentPending.some(row => {
    const previous = pendingById.get(String(row._id));
    return !previous || row.externalOrderId !== previous.externalOrderId
      || row.marketplaceConfirmationStatus !== previous.marketplaceConfirmationStatus
      || String(row.orderItemId) !== String(previous.orderItemId)
      || String(row.previewParentId) !== String(previous.previewParentId);
  })) return null;

  const overlapItems = await findConfirmationItems(preview.rows.filter(row => !orderItemById.has(String(row.orderItemId))));
  for (const item of overlapItems) orderItemById.set(String(item._id || item.id), item);
  if (preview.rows.some(row =>
    String(row.previewParentId ?? '') !== String(orderItemById.get(String(row.orderItemId))?.replacementOfOrderItemId || '')
  )) return null;
  const prepared = await prepareFeedRows(preview.rows, { ...options, orderItemById });
  return { rows: preview.rows, prepared, totals: preview };
}

async function listTrackingOrders(query, authContext) {
  assertUserShopAccess(authContext, query.shopId, 'ORDERS:READ');
  const { orderCollection } = orderPublic.fulfillmentOrderIdentity;
  const page = await shipmentPublic.listTrackingOrders(query, orderCollection);
  if (!query.includeAmazonPreview) return toTrackingOrdersDto(page);

  const shipments = page.items.flatMap(order => order.shipments);
  const { validRows, skippedRows } = await resolveShipmentRows(shipments, {
    shopId: query.shopId,
    allowBacklogTrackingFallback: true,
    keepSelectedItems: true,
  });
  const previewById = new Map([...validRows, ...skippedRows].map(row => [String(row.shipmentId), row]));
  return toTrackingOrdersDto(page, previewById);
}

async function previewSubmission(payload, authContext) {
  assertUserShopAccess(authContext, payload.shopId, 'ORDERS:READ');
  const paged = Number.isInteger(payload.page);
  const keepSelectedItems = Array.isArray(payload.shipmentIds) && payload.shipmentIds.length > 0;
  const parallelPreview = paged && !keepSelectedItems && payload.filter !== 'PENDING';
  const options = { shopId: payload.shopId, keepSelectedItems, allowBacklogTrackingFallback: payload.allowBacklogTrackingFallback, parallelPreview };
  let shipments = [];
  let prepared;
  let mongoTotals;
  if (keepSelectedItems) {
    options.confirmedHandoffs = payload.confirmedHandoffs;
    shipments = await shipmentPublic.findByIds(payload.shipmentIds);
    if (shipments.length !== payload.shipmentIds.length || shipments.some(row => String(row.shopId) !== String(payload.shopId))) {
      throw badRequest('Select existing shipments from the same shop');
    }
  } else if (typeof shipmentPublic.findShippedByShop === 'function') {
    const limit = paged ? 0 : 200;
    if (paged && payload.filter === 'PENDING') {
      const preview = await prepareMongoPendingPreview(options);
      if (preview) {
        shipments = preview.rows;
        prepared = preview.prepared;
        mongoTotals = preview.totals;
      } else {
        shipments = await shipmentPublic.findShippedByShop(payload.shopId, { limit, confirmedIdentityOnly: true });
        prepared = await preparePendingPreviewRows(shipments, options);
      }
    }
    if (!prepared) shipments = await shipmentPublic.findShippedByShop(payload.shopId, {
      limit, ...(parallelPreview ? { parallelPreview } : {}),
    });
  } else if (typeof shipmentPublic.findReadyForMarketplaceUpload === 'function') {
    shipments = await shipmentPublic.findReadyForMarketplaceUpload(payload.shopId, { limit: 200 });
  }

  if (!shipments.length && !mongoTotals?.totalShipments) {
    return toPreviewDto({
      items: [],
      tsv: '',
      rowCount: 0,
      ...(paged ? { total: 0, counts: { pending: 0, confirmed: 0, all: 0 } } : {}),
      summary: {
        totalOrders: 0,
        totalShipments: 0,
        readyOrders: 0,
        readyShipments: 0,
        confirmedOrders: 0,
        pendingOrders: 0,
      },
    });
  }

  const { feedRows, allDisplayRows, confirmedIdentityRows = [] } = prepared ?? await prepareFeedRows(shipments, options);
  const rowsForCounts = [...allDisplayRows, ...confirmedIdentityRows];

  const countOrders = rows => new Set(rows.map(row => row.externalOrderId || String(row.shipmentId))).size;
  const counts = mongoTotals?.counts ?? {
    all: countOrders(rowsForCounts),
    confirmed: countOrders(rowsForCounts.filter(r => r.marketplaceConfirmationStatus === 'CONFIRMED')),
    pending: countOrders(rowsForCounts.filter(r => r.marketplaceConfirmationStatus !== 'CONFIRMED')),
  };
  const query = String(payload.search || '').trim().toLowerCase();
  const filteredRows = paged ? allDisplayRows.filter(row => {
    const status = row.marketplaceConfirmationStatus;
    if (payload.filter === 'PENDING' && status === 'CONFIRMED') return false;
    if (payload.filter === 'CONFIRMED' && status !== 'CONFIRMED') return false;
    const rowStatus = status === 'CONFIRMED' ? 'statusConfirmed' : status === 'SUBMITTED' ? 'statusSubmitted'
      : status === 'FAILED' ? 'statusFailed' : row.isReady ? 'statusReady' : 'statusMissingData';
    if (payload.rowStatus && payload.rowStatus !== rowStatus) return false;
    return !query || [row.externalOrderId, row.trackingNumber, row.carrier, row.carrierCode, row.carrierName]
      .some(value => String(value || '').toLowerCase().includes(query));
  }) : allDisplayRows;
  const sortedRows = paged && payload.filter === 'PENDING' && payload.sort
    ? await sortPendingPreviewByDeadline(filteredRows, payload)
    : filteredRows;
  const limit = Math.min(Math.max(Number(payload.limit) || 20, 1), 100);
  const pageRows = paged ? sortedRows.slice((payload.page - 1) * limit, payload.page * limit) : sortedRows;
  const readyFeedRows = (paged ? pageRows : feedRows).filter(
    (r) => r.isReady
      && r.marketplaceConfirmationStatus !== 'CONFIRMED'
      && r.marketplaceConfirmationStatus !== 'SUBMITTED',
  );
  const { tsv } = buildTsvFeed(readyFeedRows);

  const totalOrders = mongoTotals?.totalOrders ?? new Set(rowsForCounts.map((r) => r.externalOrderId).filter(Boolean)).size;
  const readyOrders = new Set(
    readyFeedRows.map((r) => r.externalOrderId).filter(Boolean)
  ).size;
  const confirmedOrders = mongoTotals?.confirmedOrders ?? new Set(
    rowsForCounts.filter((r) => r.marketplaceConfirmationStatus === 'CONFIRMED').map((r) => r.externalOrderId).filter(Boolean)
  ).size;

  return toPreviewDto({
    items: pageRows,
    ...(paged ? { total: filteredRows.length, counts } : {}),
    tsv,
    rowCount: readyFeedRows.length,
    summary: {
      totalOrders,
      totalShipments: mongoTotals?.totalShipments ?? shipments.length,
      readyOrders,
      readyShipments: readyFeedRows.length,
      confirmedOrders,
      pendingOrders: Math.max(0, totalOrders - confirmedOrders),
    },
  });
}

async function getLeasedPayload(commandId, body, authContext) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  const command = await validateCommandLease(commandId, agent, body.leaseToken, authContext);
  const submission = await repository.findByCommandId(command._id);
  if (!submission) throw notFound('Tracking submission not found for command');
  if (authContext.actionRbac && String(submission.shopId) !== String(agent.shopId)) throw forbidden();
  if (!submission.explicitTrackingData) throw conflict('Recreate this tracking batch with explicit shipping details before uploading.');
  await assertStoredMarketplaceQuantities(submission);
  return toLeasedPayloadDto(submission);
}

async function assertStoredMarketplaceQuantities(submission) {
  const [header = '', ...lines] = String(submission.tsv || '').split(/\r?\n/);
  const columns = header.split('\t');
  const itemColumn = columns.indexOf('order-item-id');
  const orderColumn = columns.indexOf('order-id');
  const quantityColumn = columns.indexOf('quantity');
  const itemRows = lines.filter(Boolean).map(line => line.split('\t')).filter(row => itemColumn >= 0 && row[itemColumn]);
  if (!itemRows.length) return;
  const rows = submission.rows || [];
  const shipmentIds = [...new Set(rows.filter(row => !row.orderItemId).map(row => row.shipmentId).filter(Boolean).map(String))];
  const shipments = shipmentIds.length ? await shipmentPublic.findByIds(shipmentIds) : [];
  const itemIdByShipment = new Map(shipments.map(shipment => [String(shipment._id || shipment.id), shipment.orderItemId]));
  const rowItemId = row => row?.orderItemId || itemIdByShipment.get(String(row?.shipmentId));
  const ids = [...new Set(rows.map(rowItemId).filter(Boolean).map(String))];
  const items = ids.length ? await orderPublic.findItemsForMarketplaceConfirmation(ids) : [];
  const byId = new Map(items.map(item => [String(item._id || item.id), item]));
  for (const row of itemRows) {
    const snapshot = rows.find(entry => String(entry.externalOrderId) === row[orderColumn]
      && String(entry.externalItemId) === row[itemColumn]);
    const quantity = byId.get(String(rowItemId(snapshot)))?.marketplaceQuantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || Number(row[quantityColumn]) !== quantity) {
      throw conflict('Tracking file quantity does not match the original marketplace quantity. Reimport the source order if needed and recreate this tracking batch.');
    }
  }
}

async function markSubmitted(commandId, submissionId, body, authContext) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  await validateCommandLease(commandId, agent, body.leaseToken, authContext, submissionId);
  const submission = await repository.findById(submissionId);
  if (!submission) throw notFound('Submission not found');
  const updated = await repository.updateById(submissionId, {
    status: amazonTrackingSubmissionStatuses.SUBMITTED,
    submittedAt: new Date(),
  });
  if (!updated) throw conflict('Tracking report already received');
  return toSubmissionDto(updated);
}

async function markWaiting(commandId, submissionId, body, authContext) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  await validateCommandLease(commandId, agent, body.leaseToken, authContext, submissionId);
  const submission = await repository.findById(submissionId);
  if (!submission) throw notFound('Submission not found');

  const updated = await repository.updateById(submissionId, {
    status: amazonTrackingSubmissionStatuses.WAITING_AMAZON,
  });
  if (!updated) throw conflict('Tracking report already received');

  // Put command in WAITING_AMAZON state so lease expiration does not kill it while waiting for Amazon feed
  await extensionCommandRepository.updateClaimed({
    commandId,
    agentId: agent._id,
    leaseTokenHash: hashString(body.leaseToken),
    statuses: [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING, extensionCommandStatuses.WAITING_AMAZON],
    patch: { status: extensionCommandStatuses.WAITING_AMAZON, leaseExpiresAt: null },
  });

  return toSubmissionDto(updated);
}

async function recordAmazonBatch(commandId, submissionId, body, authContext) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  await validateCommandLease(commandId, agent, body.leaseToken, authContext, submissionId);
  const submission = await repository.findById(submissionId);
  if (!submission) throw notFound('Submission not found');

  const updated = await repository.updateById(submissionId, {
    amazonBatchId: body.amazonBatchId,
  });
  if (!updated) throw conflict('Tracking report already received');
  return toSubmissionDto(updated);
}

async function receiveReport(commandId, submissionId, body, authContext, file) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  const command = await validateCommandLease(commandId, agent, body.leaseToken, authContext, submissionId, true);
  let submission = await repository.findById(submissionId);
  if (!submission || String(submission.commandId) !== String(commandId)) throw notFound('Submission not found for command');
  if (command.type !== extensionCommandTypes.UPLOAD_TRACKING || !body.amazonBatchId
    || body.amazonBatchId !== submission.amazonBatchId || String(command.agentId) !== String(submission.agentId)) {
    throw conflict('Tracking report does not match the recorded Amazon batch');
  }
  const bytes = file?.buffer;
  if (!bytes?.length || bytes.includes(0) || /^\s*(?:<|$)/.test(bytes.toString('utf8', 0, 512))) {
    throw badRequest('Expected a processing report file');
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (!submission.reportFile?.sha256 && command.status === extensionCommandStatuses.WAITING_AMAZON
    && submission.status === amazonTrackingSubmissionStatuses.WAITING_AMAZON) {
    await require('../../../media/public').storeTrackingReport(submissionId, sha256, bytes);
    submission = await repository.receiveReport(submission, {
      sha256, size: bytes.length, filename: file.originalname.slice(0, 255),
    }) || await repository.findById(submissionId);
  }
  // A lost HTTP response may cause the same file to arrive again after processing.
  if (submission?.amazonBatchId !== body.amazonBatchId || submission.reportFile?.sha256 !== sha256) {
    throw conflict('Tracking report changed or is not ready for receipt');
  }
  return toReportReceiptDto(submission);
}

async function readReportFile(submission) {
  const bytes = await require('../../../media/public').readTrackingReport(String(submission._id), submission.reportFile);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== submission.reportFile.sha256) {
    throw new Error('Tracking report checksum mismatch');
  }
  return bytes.toString('utf8');
}

async function withReportFile(submission) {
  if (!submission.reportFile?.sha256 || !terminalStatuses.includes(submission.status)) return submission;
  const processingReport = await readReportFile(submission);
  const diagnostics = submission.result?.parseFailed ? submission.result.diagnostics : [processingReport.slice(0, 2000)];
  return { ...submission, result: { ...submission.result, processingReport, diagnostics } };
}

async function markTerminal(commandId, submissionId, body, authContext) {
  const agent = await assertExtensionAgent(authContext, body.clientId);
  const command = await validateCommandLease(commandId, agent, body.leaseToken, authContext, submissionId, true);
  const submission = await repository.findById(submissionId);
  if (!submission || String(submission.commandId) !== String(commandId)) throw notFound('Submission not found for command');
  if (submission.reportJob?.nextAttemptAt) throw conflict('Tracking report is already being processed');
  return applyTrackingResult(commandId, command, submission, body);
}

async function processPendingReports() {
  for (let i = 0; i < 10; i++) {
    // If a worker stops, another scheduler can claim the persisted report after two minutes.
    const submission = await repository.claimReport(new Date(), new Date(Date.now() + 120000));
    if (!submission) return;
    const command = await extensionCommandRepository.findCommandById(submission.commandId);
    if (!command || String(command.agentId) !== String(submission.agentId)
      || command.type !== extensionCommandTypes.UPLOAD_TRACKING
      || (command.status !== extensionCommandStatuses.WAITING_AMAZON && command.status !== submission.status)) {
      throw conflict('Tracking report command changed');
    }
    const processingReport = await readReportFile(submission);
    await applyTrackingResult(submission.commandId, command, submission, { result: { processingReport } });
    await repository.finishReport(submission);
  }
}

async function applyTrackingResult(commandId, command, submission, body) {
  const submissionId = submission._id;
  if (terminalStatuses.includes(command.status) && terminalStatuses.includes(submission.status)) {
    return toSubmissionDto(submission);
  }
  if (command.status !== extensionCommandStatuses.WAITING_AMAZON && !(command.leaseExpiresAt > new Date())) {
    throw conflict('Tracking command lease expired');
  }

  if (!terminalStatuses.includes(submission.status)) {
    const statuses = amazonTrackingSubmissionStatuses;
    const rawEvidence = !body.status;
    if (rawEvidence && !submission.amazonBatchId) throw conflict('Record the Amazon batch ID before sending its report');
    let diagnostics = body.result?.diagnostics || [];
    const processingReport = body.result?.processingReport
      || diagnostics.find(message => /Number of records (?:processed|successful)\t|original-record-number\t/i.test(message))
      || null;
    const history = body.result?.feedHistory || diagnostics.join('\n');
    if (rawEvidence) diagnostics = processingReport ? [processingReport.slice(0, 2000)] : [history.slice(0, 500)];
    const activated = history.match(/records that were activated:\s*(\d+)/i)?.[1];
    const errors = history.match(/records with errors:\s*(\d+)/i)?.[1];
    const historyDone = /\b(?:DONE|COMPLETE|COMPLETED|SUCCESS|SUCCEEDED)\b/i.test(history);
    const rejectedStatus = /\bstatus\s*:\s*(?:FAILED|CANCELLED|ERROR)\b/i.test(history)
      || history.split(/[\r\n\t]+/).some(field => /^(?:\d{6,} +)?(?:FAILED|CANCELLED|ERROR)$/i.test(field.trim()));
    const failedBeforeUpload = submission.status === statuses.PENDING && !submission.submittedAt && !submission.amazonBatchId
      && activated == null && errors == null;
    const batchRejected = !processingReport && ((body.status === statuses.FAILED && failedBeforeUpload)
      || ((rawEvidence || body.status === statuses.FAILED) && rejectedStatus && Number(activated ?? 0) === 0));
    const { importedCount, failedCount, rows, outcomes, hasCompleteReportCounts } = getAmazonTrackingOutcomes({
      ...submission,
      // Evaluate reported rows as a terminal result candidate before persisting the outcome.
      status: body.status || statuses.SUCCEEDED,
      result: {
        importedCount: batchRejected ? 0 : Number(activated ?? 0),
        failedCount: batchRejected ? submission.rowCount : Number(errors ?? 0),
        processingReport,
        diagnostics,
      },
    });
    const allConfirmed = importedCount === submission.rowCount && failedCount === 0;
    const allFailed = importedCount === 0 && failedCount === submission.rowCount;
    const completeReport = hasCompleteReportCounts && !/^\s*</.test(processingReport || '') && rows.length === submission.rowCount
      && outcomes.filter(outcome => outcome.status === 'CONFIRMED').length === importedCount
      && outcomes.filter(outcome => outcome.status === 'FAILED').length === failedCount;
    const completeHistory = batchRejected || (rawEvidence
      ? historyDone && !rejectedStatus && activated != null && errors != null && (allConfirmed || allFailed)
      : (allConfirmed && body.status === statuses.SUCCEEDED) || (allFailed && activated != null && errors != null));
    const parseFailed = Boolean(submission.reportJob?.nextAttemptAt && !completeReport);
    if (!parseFailed && !(processingReport ? completeReport : completeHistory)) {
      if (command.status !== extensionCommandStatuses.WAITING_AMAZON) {
        const parked = await extensionCommandRepository.updateClaimed({
          commandId,
          agentId: command.agentId,
          leaseTokenHash: command.leaseTokenHash,
          statuses: [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING],
          patch: { status: extensionCommandStatuses.WAITING_AMAZON, leaseExpiresAt: null },
        });
        if (!parked) throw conflict('Tracking command changed; retry the result callback');
      }
      if (rawEvidence) return toSubmissionDto(submission);
      throw conflict('Amazon tracking results are incomplete; retry the result callback');
    }
    const status = parseFailed ? statuses.FAILED : allConfirmed ? statuses.SUCCEEDED : allFailed ? statuses.FAILED : statuses.PARTIAL_FAILED;
    const errorMessage = parseFailed ? 'Processing report could not be reconciled. Review the original file before retrying.'
      : status === statuses.SUCCEEDED ? null
      : processingReport ? `Amazon processing report: ${importedCount} successful, ${failedCount} failed of ${submission.rowCount} submitted rows.`
        : (diagnostics[0] || 'Amazon tracking upload failed').slice(0, 1000);
    const updated = await repository.updateById(submissionId, {
      status,
      completedAt: new Date(),
      result: parseFailed ? { importedCount: 0, failedCount: 0, parseFailed, diagnostics: [errorMessage] }
        : submission.reportFile?.sha256 ? { importedCount, failedCount }
        : { importedCount, failedCount, diagnostics, processingReport },
      errorMessage,
    }, { expectedStatus: submission.status, reportLease: submission.reportJob?.nextAttemptAt });
    submission = updated || await repository.findById(submissionId);
    if (!submission || !terminalStatuses.includes(submission.status)) throw conflict('Tracking submission changed; retry the result callback');
  }

  if (submission.reportFile?.sha256) {
    submission = { ...submission, result: { ...submission.result, processingReport: body.result.processingReport } };
  }
  const { importedCount, failedCount, rows, outcomes } = getAmazonTrackingOutcomes(submission);
  const { confirmed, failed } = getShipmentOutcomes(submission, rows, outcomes);
  if (!submission.result?.processingReport && importedCount === submission.rowCount && failedCount === 0
    && submission.status === amazonTrackingSubmissionStatuses.SUCCEEDED) {
    confirmed.push(...submission.shipmentIds.filter(id => !confirmed.includes(id)));
  }
  if (!submission.result?.processingReport && importedCount === 0 && failedCount === submission.rowCount
    && submission.status === amazonTrackingSubmissionStatuses.FAILED) {
    failed.push(...submission.shipmentIds.filter(id => !failed.includes(id)));
  }
  const expectedSubmissionId = submission._id;
  if (confirmed.length) await shipmentPublic.updateMarketplaceConfirmation(confirmed, {
    status: 'CONFIRMED', confirmedAt: submission.completedAt, expectedSubmissionId,
  });
  if (failed.length) await shipmentPublic.updateMarketplaceConfirmation(failed, { status: 'FAILED', expectedSubmissionId });

  // Close the command last so retries can finish any pending shipment updates.
  const completed = await extensionCommandRepository.updateClaimed({
    commandId,
    agentId: command.agentId,
    leaseTokenHash: command.leaseTokenHash,
    statuses: [extensionCommandStatuses.CLAIMED, extensionCommandStatuses.RUNNING, extensionCommandStatuses.WAITING_AMAZON],
    patch: {
      status: submission.status,
      completedAt: submission.completedAt,
      leaseExpiresAt: null,
      result: { importedCount, failedCount },
      errorMessage: submission.errorMessage,
    },
    unset: { activeOrderKey: 1 },
  });

  if (!completed) {
    const latest = await extensionCommandRepository.findCommandById(commandId);
    if (latest?.status !== submission.status) throw conflict('Tracking command could not be completed');
  }
  return toSubmissionDto(submission);
}

function canReadSubmission(authContext, scope) {
  if (authContext?.tokenType === 'EXTENSION') return false;
  return authContext?.system || ['ORDERS:READ', 'ORDERS:WRITE', 'SHIPMENTS:READ', 'SHIPMENTS:WRITE']
    .some((permission) => authPublic.canAccessScope(authContext, permission, scope));
}

async function updateManualStatus(submissionId, { status, expectedStatus }, authContext) {
  assertValidObjectId(submissionId, 'submissionId');
  const submission = await repository.findById(submissionId);
  if (!submission) throw notFound('Submission not found');
  assertUserShopAccess(authContext, submission.shopId, 'SHIPMENTS:WRITE');
  if ((submission.manualStatus || null) !== expectedStatus) throw conflict('Batch status changed; refresh and try again');
  if ((submission.manualStatus || null) === status) return toSubmissionDto(submission);
  const updated = await repository.updateManualStatus(submissionId, submission.updatedAt, status);
  if (!updated) throw conflict('Batch changed; refresh and try again');
  await auditPublic.record({
    actorType: authContext.accountId ? 'ACCOUNT' : 'SYSTEM', actorAccountId: authContext.accountId || null,
    action: 'AMAZON_TRACKING_BATCH_MANUAL_STATUS_UPDATED', entityType: 'AMAZON_TRACKING_SUBMISSION',
    entityId: String(submissionId), scopeType: 'SHOP', scopeId: String(submission.shopId),
    outcome: 'SUCCEEDED', source: 'HTTP', changes: { manualStatus: { from: submission.manualStatus || null, to: status } },
    metadata: {}, deduplicationKey: `tracking-manual-status:${crypto.randomUUID()}`,
  }, {});
  return toSubmissionDto(updated);
}

async function listSubmissions(query, authContext) {
  let shopIds;
  if (query.shopId) {
    if (!canReadSubmission(authContext, { scopeType: 'shop', scopeId: query.shopId })) throw forbidden();
    shopIds = [query.shopId];
  } else if (!canReadSubmission(authContext, { scopeType: 'global', scopeId: null })) {
    const hasOrgRead = Boolean(authContext?.actionRbac) && (authContext.scopes || []).some(
      (scope) => ['own', 'team', 'department'].includes(scope.scopeType) && canReadSubmission(authContext, scope),
    );
    if (!hasOrgRead) {
      shopIds = [...new Set((authContext?.scopes || [])
        .filter((scope) => scope.scopeType === 'shop' && scope.scopeId && canReadSubmission(authContext, scope))
        .map((scope) => String(scope.scopeId)))];
      if (!shopIds.length) return { items: [], total: 0, page: query.page, limit: query.limit };
    }
  }
  const result = await repository.listSubmissions({ shopIds, page: query.page, limit: query.limit });
  return { ...result, items: result.items.map(toSubmissionDto) };
}

async function getSubmission(submissionId, authContext) {
  const submission = await repository.findById(submissionId);
  if (!submission) throw notFound('Submission not found');
  if (!canReadSubmission(authContext, { scopeType: 'shop', scopeId: String(submission.shopId) })) throw forbidden();
  if (submission.status === amazonTrackingSubmissionStatuses.DRAFT && !submission.explicitTrackingData) {
    throw conflict('Recreate this tracking draft with explicit shipping details before downloading.');
  }
  await assertStoredMarketplaceQuantities(submission);
  return toSubmissionDetailDto(await withReportFile(submission));
}

async function getCommandTrackingResult(commandId, authContext) {
  const submission = await repository.findByCommandId(commandId);
  if (!submission) return null;
  if (!canReadSubmission(authContext, { scopeType: 'shop', scopeId: String(submission.shopId) })) throw forbidden();
  return toCommandTrackingResultDto(submission, getAmazonTrackingOutcomes(await withReportFile(submission)));
}

async function failSubmissionByCommandId(commandId, errorMessage) {
  const submission = await repository.findByCommandId(commandId);
  if (submission?.status !== amazonTrackingSubmissionStatuses.PENDING) return;
  const failed = await repository.updateById(submission._id, {
    status: amazonTrackingSubmissionStatuses.FAILED,
    completedAt: new Date(),
    errorMessage: (errorMessage || 'Amazon tracking upload failed').slice(0, 1000),
  }, { expectedStatus: amazonTrackingSubmissionStatuses.PENDING });
  if (failed && submission.shipmentIds?.length) {
    await shipmentPublic.updateMarketplaceConfirmation(submission.shipmentIds, {
      status: 'FAILED',
      expectedSubmissionId: submission._id,
    });
  }
}

module.exports = {
  createManualDraft,
  createSubmission,
  planScheduledBatch,
  previewSubmission,
  listTrackingOrders,
  failSubmissionByCommandId,
  getLeasedPayload,
  markSubmitted,
  markWaiting,
  recordAmazonBatch,
  receiveReport,
  markTerminal,
  processPendingReports,
  listSubmissions,
  updateManualStatus,
  getSubmission,
  getCommandTrackingResult,
};
