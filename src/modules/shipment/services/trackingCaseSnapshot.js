const repository = require('../repositories/shipment.repository');
const polls = require('../repositories/vendorTrackingPoll.repository');
const { vendorSignals, carrierSignal, identityOf } = require('./trackingCaseSignals');
const { deadlineSignals } = require('./trackingCasePolicy');

async function getTrackingCaseSignals(order, items, submissions, { now = new Date(), session, deadlinesOnly = false } = {}) {
  const shipments = await repository.listCaseShipments(order._id, session);
  const signals = deadlineSignals(order, items, submissions, shipments, now);
  if (deadlinesOnly || order.deliveredAt || ['CANCELLED', 'REFUNDED'].includes(order.status)) return signals;
  const active = submissions.filter(sub => sub.status === 'SUBMITTED' && String(sub.orderId) === String(order._id)
    && String(sub.shopId) === String(order.shopId)
    && items.some(item => String(item._id) === String(sub.orderItemId) && !['CANCELLED', 'REFUNDED'].includes(item.status)));
  const evidence = await polls.findCaseEvidence(active.map(sub => sub._id), session);
  for (const sub of active) {
    const record = evidence.find(row => String(row._id) === String(sub._id));
    if (!record) continue;
    let identity;
    try { identity = identityOf(sub); } catch { continue; }
    if (record.vendorEvidence?.identity === identity) signals.push(...vendorSignals(sub, record.vendorEvidence));
    const carrier = record.carrierEvidence;
    if (carrier?.identity !== identity) continue;
    const shipment = shipments.find(row => String(row._id) === String(carrier.shipmentId)
      && String(row.vendorSubmissionId) === String(sub._id) && row.status !== 'CANCELLED');
    const signal = carrierSignal(shipment, carrier);
    if (signal) signals.push(signal);
  }
  if (shipments.some(row => row.marketplaceSubmissionId)) {
    const integration = require('../../integration/public');
    signals.push(...await integration.getAmazonUploadCaseSignals(order, items, shipments, { session }));
  }
  return signals;
}

async function reconcileTrackingDeadlines(orderId, { now = new Date(), guard } = {}) {
  const orders = require('../../order/public');
  const mode = orders.getAutoCaseMode?.('TRACKING_DELAYED');
  if (!mode || mode === 'off') return;
  const reconcile = async session => {
    const { order, items } = await orders.getTrackingCaseContext(orderId, session);
    if (!order || orders.getAutoCaseMode('TRACKING_DELAYED', order.shopId) === 'off') return;
    const submissions = await require('../../vendorSubmission/public').listCaseSubmissions(orderId, { session });
    const candidates = await getTrackingCaseSignals(order, items, submissions, { session, now, deadlinesOnly: true });
    const signals = await orders.filterCaseRecoveries(orderId, candidates, session);
    if (signals.length) return orders.reconcileOrderCases(signals, { session });
  };
  if (mode === 'shadow') return reconcile();
  const effects = await (guard?.write || repository.withTrackingWrite)(reconcile);
  await effects?.afterCommit?.();
  return effects;
}

module.exports = { getTrackingCaseSignals, reconcileTrackingDeadlines };
