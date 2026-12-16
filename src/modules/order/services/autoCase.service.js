const { rules, humanOnly, getAutoCaseMode, blocksItem, canRepair, decide } = require('./autoCasePolicy');
const repository = require('../repositories/orderCase.repository');
const orders = require('../repositories/order.repository');
const items = require('../repositories/orderItem.repository');
const { withOrderOperation, recordOrderOperation } = require('./orderOperationAudit.service');
const { syncOrderCaseStatus, appendCaseTimeline } = require('./orderCase.service');
const { recheckProductionForOrder } = require('./orderProductionRecheck.service');
const notifications = require('./orderNotification.service');
const logger = require('../../../shared/utils/logger');

async function getTrackingCaseContext(orderId, session) {
  const order = await orders.findById(orderId, { session });
  return { order, items: order ? await items.listAllByOrder(orderId, { session }) : [] };
}

async function hasBlockingOrderCase(order, options = {}) {
  if (!blocksItem(order, options.orderItemId)) return false;
  if (
    (!options.vendorSubmissionId && !options.replacesSubmissionId) ||
    !options.orderItemId ||
    !order.hasBlockingCase
  )
    return true;
  const rows = await repository.listOpenByOrder(order._id || order.id, options);
  if (!rows.length) return true;
  return rows.some(
    (row) =>
      row.blocking !== false &&
      (!row.orderItemId || String(row.orderItemId) === String(options.orderItemId)) &&
      !canRepair(row, options),
  );
}

const same = (a, b) => a != null && b != null && String(a) === String(b);
const result = (effect, row) => ({ effect, caseId: row?._id ? String(row._id) : null });
const safeCode = (code) => (/^[A-Z][A-Z0-9_]{1,79}$/.test(code || '') ? code : null);
const { createHash } = require('node:crypto');

async function validateScope(order, s, session) {
  const scopes = {
    ORDER: s.orderId,
    ITEM: s.orderItemId,
    SUBMISSION: s.vendorSubmissionId,
    SHIPMENT: s.shipmentId,
  };
  if (!same(scopes[s.scopeType], s.scopeId) || !same(order.shopId, s.shopId) || !same(order._id, s.orderId))
    return null;
  if (s.scopeType === 'ORDER' && (s.orderItemId || s.vendorSubmissionId || s.shipmentId)) return null;
  if (s.scopeType !== 'ORDER' && !s.orderItemId) return null;
  if (s.reasonCode.startsWith('ADDRESS_') && s.scopeType !== 'ORDER') return null;
  if (s.reasonCode.startsWith('ADDRESS_') && s.state !== 'OBSOLETE') {
    const validation = order.externalData?.addressValidation;
    const status = order.addressValidationStatus;
    const active =
      status === 'NOT_CHECKED' && validation?.retryExhausted ? 'ADDRESS_API_FAILED' : 'ADDRESS_' + status;
    if (!['VALID', 'OVERRIDDEN', 'INVALID', 'WARNING'].includes(status) && active !== 'ADDRESS_API_FAILED')
      return null;
    if (
      (s.state === 'ACTIVE') !== (s.reasonCode === active) ||
      new Date(s.evidenceAt) < new Date(validation?.checkedAt)
    )
      return null;
  }
  if (s.reasonCode.startsWith('VENDOR_') && s.scopeType !== 'SUBMISSION') return null;
  let vendorId = s.vendorId;
  if (s.vendorSubmissionId && s.state !== 'OBSOLETE') {
    const sub = await require('../../vendorSubmission/public').findCaseSubmission(s.vendorSubmissionId, {
      session,
    });
    if (
      !sub ||
      !same(sub.orderId, s.orderId) ||
      !same(sub.shopId, s.shopId) ||
      !same(sub.orderItemId, s.orderItemId) ||
      (sub.vendorId && s.vendorId && !same(sub.vendorId, s.vendorId))
    )
      return null;
    vendorId = sub.vendorId || vendorId;
    if (s.successorSubmissionId) {
      const successor = await require('../../vendorSubmission/public').findCaseSubmission(
        s.successorSubmissionId,
        { session },
      );
      if (
        !['VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED'].includes(s.reasonCode) ||
        s.state !== 'CLEARED' ||
        sub.status !== 'CANCELLED' ||
        !sub.rematchRequested ||
        sub.submittedAt ||
        sub.vendorExternalOrderId ||
        successor?.status !== 'SUBMITTED' ||
        !same(successor.productionTaskId, sub.productionTaskId) ||
        !['vendorProductId', 'vendorCostCenterId'].some(
          (k) => sub[k] && successor[k] && !same(sub[k], successor[k]),
        ) ||
        !same(successor.replacesSubmissionId, s.vendorSubmissionId) ||
        !same(successor.shopId, s.shopId) ||
        !same(successor.orderId, s.orderId) ||
        !same(successor.orderItemId, s.orderItemId)
      )
        return null;
    } else if (
      s.state === 'CLEARED' &&
      ['VENDOR_OUT_OF_STOCK', 'VENDOR_SELECTION_CHANGED'].includes(s.reasonCode) &&
      sub.status !== 'SUBMITTED'
    )
      return null;
    if (
      rules[s.reasonCode].group === 'vendor' &&
      s.state === 'ACTIVE' &&
      ['SUBMITTED', 'CANCELLED'].includes(sub.status)
    )
      return null;
  }
  if (s.shipmentId && s.state !== 'OBSOLETE') {
    const shipment = await require('../../shipment/public').findCaseShipment(s.shipmentId, { session });
    if (s.marketplaceSubmissionId && !same(shipment?.marketplaceSubmissionId, s.marketplaceSubmissionId))
      return null;
    if (
      !shipment ||
      !same(shipment.orderId, s.orderId) ||
      !same(shipment.orderItemId, s.orderItemId) ||
      (shipment.shopId && !same(shipment.shopId, s.shopId)) ||
      (shipment.vendorSubmissionId &&
        s.vendorSubmissionId &&
        !same(shipment.vendorSubmissionId, s.vendorSubmissionId))
    )
      return null;
  }
  if (!s.orderItemId) return { order, vendorId };
  const item = await items.findById(s.orderItemId, { session });
  if (!item || !same(item.orderId, s.orderId) || (item.shopId && !same(item.shopId, s.shopId))) return null;
  return { order, item, vendorId };
}

async function reconcileOne(order, input, session, options, changes) {
  const {
    reasonCode,
    orderId,
    shopId,
    scopeType,
    scopeId,
    orderItemId,
    vendorSubmissionId,
    shipmentId,
  } = input;
  const mode = options.mode ?? getAutoCaseMode(reasonCode, shopId);
  const rule = rules[reasonCode];
  if (!rule || !['shadow', 'live'].includes(mode) || input.state === 'UNKNOWN') return result('UNCHANGED');
  const scope = order && (await validateScope(order, input, session));
  const evidenceAt = new Date(input.evidenceAt);
  if (!scope || !input.evidenceAt || !Number.isFinite(+evidenceAt)) return result('REVIEW');
  const stopped = order.status === 'CANCELLED' || scope.item?.status === 'CANCELLED';
  if (stopped && !humanOnly.has(reasonCode) && input.state !== 'OBSOLETE') return result('UNCHANGED');
  const signal = {
    reasonCode,
    evidenceAt,
    state: input.state,
    eventId: input.eventId ? createHash('sha256').update(String(input.eventId)).digest('hex') : null,
  };
  if (humanOnly.has(reasonCode) && input.incidentId) {
    signal.incidentId = createHash('sha256').update(String(input.incidentId)).digest('hex');
    signal.eventId = signal.incidentId;
  }
  const key = [shopId, orderId, reasonCode, scopeType, scopeId].join(':');
  const last = await repository.latestSystemCase(key, session);
  if (
    last &&
    ['orderItemId', 'shipmentId', 'vendorSubmissionId'].some(
      (key) => last[key] && !same(last[key], input[key]),
    )
  )
    return result('REVIEW', last);
  const mark = await repository.evidence(key, session);
  if (mark && (+mark.evidenceAt >= +evidenceAt || (signal.eventId && mark.eventId === signal.eventId)))
    return result('UNCHANGED', last);
  if (input.state === 'ACTIVE' && !last) {
    const open = await repository.listOpenByOrder(orderId, { session });
    if (
      open.some(
        (row) =>
          row.caseType === rule.caseType &&
          (!row.source || row.source === 'LEGACY' || (row.source === 'SYSTEM' && !row.reasonCode)) &&
          (!row.orderItemId || same(row.orderItemId, orderItemId)),
      )
    )
      return result('REVIEW');
  }
  const effect = decide(last, signal);
  if (mode === 'shadow') return result(effect, last);
  if (!['ACTIVE', 'CLEARED', 'OBSOLETE'].includes(input.state)) return result('UNCHANGED', last);
  if (effect === 'UNCHANGED') {
    if (!humanOnly.has(reasonCode) && input.state !== 'ACTIVE' && (!last || +evidenceAt > +last.evidenceAt)) {
      await repository.remember(key, signal, session);
      if (last?.resolvedSource === 'MANUAL' && !last.recoveredAt)
        await repository.update(last._id, { recoveredAt: evidenceAt }, { session });
    }
    return result(effect, last);
  }
  await repository.remember(key, signal, session);
  const patch = {
    evidenceAt,
    eventId: signal.eventId,
    lastDetectedAt: evidenceAt,
    errorCode: safeCode(input.errorCode),
  };
  if (signal.incidentId) patch.incidentId = signal.incidentId;
  let row;
  if (effect === 'OPENED') {
    row = await repository.create(
      {
        ...patch,
        orderId,
        shopId,
        scopeType,
        scopeId,
        orderItemId,
        vendorSubmissionId,
        shipmentId,
        vendorId: scope.vendorId,
        source: 'SYSTEM',
        reasonCode,
        deduplicationKey: key,
        caseType: rule.caseType,
        blocking: rule.blocking,
        title: reasonCode.split('_').join(' '),
        severity: rule.blocking ? 'HIGH' : 'MEDIUM',
        status: 'OPEN',
        firstDetectedAt: evidenceAt,
        runId: options.runId || input.runId,
      },
      { session },
    );
  } else if (effect === 'REFRESHED') {
    await repository.update(last._id, patch, { session, expectedStatus: 'OPEN' });
    return result(effect, last);
  } else {
    const close =
      effect === 'CANCELLED'
        ? { cancelledAt: new Date(), cancelReason: 'No outstanding fulfillment obligation' }
        : { resolvedAt: new Date() };
    row = await repository.update(
      last._id,
      {
        ...close,
        evidenceAt,
        eventId: signal.eventId,
        status: effect,
        resolvedSource: 'SYSTEM',
        resolutionNote: effect === 'CANCELLED' ? 'Obligation cancelled' : 'Recovery confirmed by source',
      },
      { session, expectedStatus: 'OPEN' },
    );
    if (!row) throw new Error('Concurrent Auto Case update');
  }
  const authContext = { system: true };
  await appendCaseTimeline(row, 'ORDER_CASE_' + effect, authContext, session);
  await recordOrderOperation({
    action: 'ORDER_CASE_' + (effect === 'OPENED' ? 'CREATED' : effect),
    entityType: 'ORDER_CASE',
    entityId: row._id,
    shopId,
    authContext,
    session,
    metadata: { reasonCode, runId: options.runId || null },
  });
  changes.push({ row, effect });
  return result(effect, row);
}

async function reconcileOrderCases(signals, options = {}) {
  const enabled = signals.filter(
    (s) =>
      s &&
      rules[s.reasonCode] &&
      (options.mode ?? getAutoCaseMode(s.reasonCode, s.shopId)) !== 'off' &&
      s.state !== 'UNKNOWN',
  );
  if (!enabled.length)
    return Object.assign(
      signals.map(() => result('UNCHANGED')),
      { afterCommit: async () => {} },
    );
  const { orderId } = enabled[0];
  if (enabled.some((s) => !same(s.orderId, orderId)))
    throw new Error('An Auto Case batch must belong to one order');
  async function run(session) {
    const changes = [];
    const order = await orders.findById(orderId, { session });
    const effects = [];
    for (const s of signals)
      effects.push(
        enabled.includes(s) ? await reconcileOne(order, s, session, options, changes) : result('UNCHANGED'),
      );
    if (changes.length) await syncOrderCaseStatus(orderId, session);
    let done = false;
    effects.afterCommit = async () => {
      if (done || !changes.length) return;
      done = true;
      const blocking = changes.filter((c) => c.row.blocking);
      if (blocking.length && order.status !== 'CANCELLED') {
        const existingOnly = blocking.every((c) => c.effect === 'OPENED');
        const ids = new Set(blocking.map((c) => String(c.row.orderItemId || '')));
        try {
          await recheckProductionForOrder(orderId, { system: true }, 'AUTO_CASE', {
            existingOnly,
            onlyItemIds: ids.has('') ? null : ids,
          });
        } catch (err) {
          logger.warn('Auto Case production recheck failed', { orderId, code: err.code });
        }
      }
      if (options.runId || options.silent) return;
      const notified = new Set();
      for (const { row, effect } of changes) {
        if (['SHIP_BY_OVERDUE', 'TRACKING_DELAYED'].includes(row.reasonCode)) {
          const key = [row.scopeType, row.scopeId, effect].join(':');
          if (notified.has(key)) continue;
          notified.add(key);
        }
        try {
          await notifications.notifyAssignedStaff({
            order,
            type: 'ORDER_CASE_' + (effect === 'OPENED' ? 'CREATED' : effect),
            title: 'Order case ' + effect.toLowerCase(),
            message: row.title,
            deduplicationScope: String(row._id),
          });
        } catch (err) {
          logger.warn('Auto Case notification failed', { caseId: row._id, code: err.code });
        }
      }
    };
    return effects;
  }
  if (options.session) return run(options.session);
  if (enabled.every((s) => (options.mode ?? getAutoCaseMode(s.reasonCode, s.shopId)) === 'shadow'))
    return run(null);
  for (let retry = 0; ; retry += 1) {
    try {
      const effects = await withOrderOperation(run);
      await effects.afterCommit();
      return effects;
    } catch (err) {
      if (err.code !== 11000 || retry >= 2) throw err;
    }
  }
}

async function reconcileOrderCase(signal, options) {
  const batch = await reconcileOrderCases([signal], options);
  return Object.assign(batch[0], { afterCommit: batch.afterCommit });
}

async function cancelOperationalCases(orderId, options = {}) {
  if (!options.mode && !Object.keys(rules).some((reason) => getAutoCaseMode(reason) !== 'off')) return [];
  const open = await repository.listOpenByOrder(orderId, options);
  const signals = open
    .filter(
      (row) =>
        row.source === 'SYSTEM' &&
        row.reasonCode &&
        !humanOnly.has(row.reasonCode) &&
        (!options.orderItemId || same(row.orderItemId, options.orderItemId)),
    )
    .map((row) => ({ ...row, state: 'OBSOLETE', evidenceAt: new Date(), eventId: 'cancel-' + row._id }));
  return reconcileOrderCases(signals, options);
}
module.exports = {
  reconcileOrderCase,
  reconcileOrderCases,
  cancelOperationalCases,
  hasBlockingOrderCase,
  blocksItem,
  getAutoCaseMode,
  getTrackingCaseContext,
};
