const { getAmazonTrackingOutcomes, getShipmentOutcomes, terminalStatuses } = require('./amazonTrackingReport');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const logger = require('../../../../shared/utils/logger');

function uploadSignal(outcome) {
  if (outcome === 'FAILED') return 'ACTIVE';
  if (outcome === 'CONFIRMED') return 'CLEARED';
  return 'UNKNOWN';
}

const same = (a, b) => Boolean(a && b && String(a) === String(b));

function matchesCurrentRow(row, shipment, item, normalized) {
  return same(row.shipmentId, shipment._id) && same(row.orderId, shipment.orderId)
    && same(item?.orderId, shipment.orderId) && same(item._id, shipment.orderItemId)
    && same(row.externalOrderId, item.replacementOfOrderItemId ? item.marketplaceExternalOrderId : shipment.externalOrderId)
    && same(row.externalItemId, item.replacementOfOrderItemId ? item.marketplaceExternalItemId : item.externalItemId)
    && same(row.trackingNumber, normalized.trackingNumber) && same(row.carrierCode, normalized.carrierCode)
    && !normalized.trackingCarrierMismatch && !normalized.carrierMethodMismatch && !normalized.trackingMethodMismatch;
}

function shipmentUploadSignals(batch, shipments, items) {
  if (!terminalStatuses.includes(batch.status) || !batch.completedAt) return [];
  const { rows, outcomes, hasCompleteReportCounts } = getAmazonTrackingOutcomes(batch);
  const { confirmed, failed } = getShipmentOutcomes(batch, rows, outcomes);
  const hasReport = Boolean(batch.result?.processingReport);
  // A failed command is not proof of rejection. Only identify deterministic failures for a single package.
  const failedBeforeUpload = !hasReport && batch.status === 'FAILED' && !batch.submittedAt && !batch.amazonBatchId
    && batch.shipmentIds.length === 1 && batch.rowCount === 1 && batch.rows?.length === 1
    && /^(?:feed validation failed|invalid feed|invalid tracking file|missing tracking file)(?:$|:)/i.test(batch.errorMessage || '');
  const signals = [];
  for (const shipment of shipments) {
    if (!same(batch.shopId, shipment.shopId) || !same(batch._id, shipment.marketplaceSubmissionId)
      || !batch.shipmentIds.some(id => same(id, shipment._id)) || shipment.status === 'CANCELLED') continue;
    const item = items.find(row => same(row._id, shipment.orderItemId));
    const snapshots = batch.rows?.filter(row => same(row.shipmentId, shipment._id)) || [];
    const normalized = require('../../../shipment/public').normalizeTrackingForAmazon(shipment, { allowBacklogTrackingFallback: true });
    const linked = snapshots.length && snapshots.every(snapshot => matchesCurrentRow(snapshot, shipment, item, normalized)
      && rows.some(row => same(row.externalOrderId, snapshot.externalOrderId)
        && (!row.externalItemId || same(row.externalItemId, snapshot.externalItemId))
        && same(row.trackingNumber, snapshot.trackingNumber) && same(row.carrierCode, snapshot.carrierCode)));
    let outcome;
    if (linked && (failedBeforeUpload || (hasReport && failed.some(id => same(id, shipment._id))))) outcome = 'FAILED';
    else if (linked && hasReport && hasCompleteReportCounts && confirmed.some(id => same(id, shipment._id))) outcome = 'CONFIRMED';
    signals.push({
      shopId: shipment.shopId, orderId: shipment.orderId, orderItemId: shipment.orderItemId,
      shipmentId: shipment._id, vendorSubmissionId: shipment.vendorSubmissionId, marketplaceSubmissionId: batch._id,
      scopeType: 'SHIPMENT', scopeId: shipment._id, reasonCode: 'AMAZON_UPLOAD_FAILED',
      state: uploadSignal(outcome), evidenceAt: batch.completedAt,
      errorCode: outcome === 'FAILED' ? (failedBeforeUpload ? 'FEED_VALIDATION_FAILED' : 'AMAZON_ROW_ERROR') : null,
      eventId: ['amazon', batch._id, shipment._id, outcome || 'UNKNOWN'].join(':'),
    });
  }
  return signals;
}

async function getAmazonUploadCaseSignals(order, items, shipments, { session } = {}) {
  const matching = shipments.filter(row => same(row.orderId, order._id) && same(row.shopId, order.shopId) && row.marketplaceSubmissionId);
  const ids = [...new Set(matching.map(row => String(row.marketplaceSubmissionId)))];
  const batches = await repository.findCaseReports(ids, order.shopId, session);
  return batches.flatMap(batch => shipmentUploadSignals(batch, matching, items));
}

async function reconcileUploadCases(batch) {
  const orders = require('../../../order/public');
  const mode = orders.getAutoCaseMode?.('AMAZON_UPLOAD_FAILED', batch.shopId);
  if (!mode || mode === 'off') return;
  try {
    const shipments = await require('../../../shipment/public').findByIds(batch.shipmentIds);
    const orderIds = new Set(shipments.filter(row => same(row.shopId, batch.shopId)
      && same(row.marketplaceSubmissionId, batch._id)).map(row => String(row.orderId)));
    for (const orderId of orderIds) {
      const { order, items } = await orders.getTrackingCaseContext(orderId);
      if (!same(order?.shopId, batch.shopId) || ['CANCELLED', 'REFUNDED'].includes(order.status)) continue;
      const signals = shipmentUploadSignals(batch, shipments.filter(row => same(row.orderId, orderId)), items);
      if (signals.some(signal => signal.state === 'UNKNOWN')) {
        logger.warn('amazon_tracking_case_review', { submissionId: batch._id, orderId });
      }
      if (signals.length) await orders.reconcileOrderCases(signals);
    }
  } catch (error) {
    // A failed Case write must never cause another upload. The snapshot scanner retries from the stored report.
    logger.warn('amazon_tracking_case_failed', { submissionId: batch._id, code: error.code });
  }
}

module.exports = { uploadSignal, shipmentUploadSignals, getAmazonUploadCaseSignals, reconcileUploadCases };
