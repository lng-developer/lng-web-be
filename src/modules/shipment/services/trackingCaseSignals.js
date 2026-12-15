const { createHash } = require('crypto');
const { caseEvidence, parseVendorTime } = require('./vendorTrackingNormalizer.service');
const { deriveTrackingIdentity } = require('./shipmentIdentity.service');

const idOf = row => row._id || row.id;
function identityOf(submission) {
  const { vendorId, provider, vendorExternalOrderId, shopId, orderId, orderItemId } = deriveTrackingIdentity(submission);
  return createHash('sha256').update(JSON.stringify([vendorId, provider, vendorExternalOrderId, shopId, orderId, orderItemId])).digest('hex');
}
const dispatch = ['IN_TRANSIT', 'SHIPPED', 'CARRIER_HANDOFF_CONFIRMED', 'DELIVERED'];

function vendorIssue(input) {
  const { vendorStatus, productionStatus } = caseEvidence(input);
  if (productionStatus === 'FAILED' || vendorStatus === 'PRODUCTION_FAILED') return 'VENDOR_PRODUCTION_FAILED';
  if (['HOLD', 'ON_HOLD'].includes(vendorStatus)) return 'VENDOR_ON_HOLD';
  return null;
}

function vendorSignals(submission, evidence) {
  if (!evidence?.evidenceAt || submission.status !== 'SUBMITTED') return [];
  const { vendorStatus, productionStatus, reasonCode } = caseEvidence(evidence);
  const issue = vendorIssue(evidence);
  const vendorSubmissionId = idOf(submission);
  const signal = (reason, state) => ({
    orderId: submission.orderId, shopId: submission.shopId, orderItemId: submission.orderItemId,
    vendorSubmissionId, vendorId: submission.vendorId, scopeType: 'SUBMISSION', scopeId: vendorSubmissionId,
    reasonCode: reason, state, errorCode: reasonCode, evidenceAt: evidence.evidenceAt,
    eventId: 'vendor:' + vendorSubmissionId + ':' + +new Date(evidence.evidenceAt) + ':' + reason,
  });
  if (issue) return [signal(issue, 'ACTIVE')];
  const complete = dispatch.includes(vendorStatus) || vendorStatus === 'PRODUCTION_COMPLETED'
    || ['COMPLETED', 'SUCCESS'].includes(productionStatus);
  const resumed = complete || [vendorStatus, productionStatus].includes('IN_PRODUCTION');
  return [
    ...(resumed ? [signal('VENDOR_ON_HOLD', 'CLEARED')] : []),
    ...(complete ? [signal('VENDOR_PRODUCTION_FAILED', 'CLEARED')] : []),
  ];
}

function carrierSignal(shipment, input) {
  if (!shipment || !input?.evidenceAt || !shipment.trackingNumber || !shipment.carrier
    || input.trackingNumber !== shipment.trackingNumber
    || typeof input.carrier !== 'string' || input.carrier.toLowerCase() !== shipment.carrier.toLowerCase()) return null;
  const { vendorStatus } = caseEvidence(input);
  const exception = ['EXCEPTION', 'DELIVERY_EXCEPTION'].includes(vendorStatus);
  if (!exception && !dispatch.includes(vendorStatus)) return null;
  const shipmentId = idOf(shipment);
  return {
    orderId: shipment.orderId, shopId: shipment.shopId, orderItemId: shipment.orderItemId,
    vendorSubmissionId: shipment.vendorSubmissionId, shipmentId, scopeType: 'SHIPMENT', scopeId: shipmentId,
    state: exception ? 'ACTIVE' : 'CLEARED', reasonCode: 'SHIPMENT_EXCEPTION', evidenceAt: input.evidenceAt,
    eventId: 'carrier:' + shipmentId + ':' + +new Date(input.evidenceAt),
  };
}

async function observeTracking(submission, tracking, guard, { webhook = false } = {}) {
  const orders = require('../../order/public');
  const mode = reason => orders.getAutoCaseMode?.(reason, submission.shopId) || 'off';
  if (submission.status !== 'SUBMITTED'
    || ['VENDOR_ON_HOLD', 'VENDOR_PRODUCTION_FAILED', 'SHIPMENT_EXCEPTION'].every(code => mode(code) === 'off')) return;
  const identity = deriveTrackingIdentity(submission);
  if ((tracking.vendorExternalOrderId && tracking.vendorExternalOrderId !== identity.vendorExternalOrderId)
    || (tracking.orderItemId && String(tracking.orderItemId) !== identity.orderItemId)) return;
  // A poll observes the current state. A delayed webhook must prove when its event occurred.
  if (webhook && !parseVendorTime(tracking.evidenceAt)) return;
  const evidence = !webhook && tracking.caseEvidence ? tracking.caseEvidence : caseEvidence(tracking);
  const vendor = vendorSignals(submission, evidence);
  if (!vendor.length && !['EXCEPTION', 'DELIVERY_EXCEPTION', ...dispatch].includes(evidence.vendorStatus)) return;
  const polls = require('../repositories/vendorTrackingPoll.repository');
  const shipments = require('../repositories/shipment.repository');
  const applicable = signal => signal && mode(signal.reasonCode) !== 'off';
  const run = async session => {
    const { order, items } = await orders.getTrackingCaseContext(submission.orderId, session);
    if (!order || ['CANCELLED', 'REFUNDED'].includes(order.status) || order.deliveredAt
      || !items.some(item => String(idOf(item)) === identity.orderItemId && !['CANCELLED', 'REFUNDED'].includes(item.status))) return;
    const shipment = await shipments.findActiveByVendorSubmission(idOf(submission), session);
    if (['CANCELLED', 'DELIVERED', 'RETURNED'].includes(shipment?.status)) return;
    const carrier = carrierSignal(shipment, { ...tracking, ...evidence });
    const signals = [];
    for (const [field, candidates] of [['vendorEvidence', vendor], ['carrierEvidence', [carrier]]]) {
      const relevant = candidates.filter(applicable);
      if (!relevant.length) continue;
      const saved = { ...evidence, identity: identityOf(submission) };
      if (field === 'carrierEvidence') Object.assign(saved, {
        shipmentId: idOf(shipment), trackingNumber: shipment.trackingNumber, carrier: shipment.carrier,
      });
      if (relevant.some(signal => mode(signal.reasonCode) === 'live')
        && !await polls.saveCaseEvidence(idOf(submission), field, saved, session)) continue;
      signals.push(...relevant);
    }
    if (signals.length) return orders.reconcileOrderCases(signals, { session });
  };
  const write = ['VENDOR_ON_HOLD', 'VENDOR_PRODUCTION_FAILED', 'SHIPMENT_EXCEPTION'].some(code => mode(code) === 'live');
  const effects = write ? await guard.write(run) : await run();
  await effects?.afterCommit?.();
}

module.exports = { vendorIssue, vendorSignals, carrierSignal, observeTracking, identityOf };
