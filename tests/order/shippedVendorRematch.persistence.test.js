const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { recoverForVendorRematch } = require('../../src/modules/order/services/vendorRematchRecovery.service');
const finance = require('../../src/modules/finance/public');
const shipments = require('../../src/modules/shipment/repositories/shipment.repository');
const { vendorRematchRecoverySchema } = require('../../src/modules/order/validators/order.validator');

jest.setTimeout(120000);
let db;
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
});
afterAll(async () => { await mongoose.disconnect(); await db?.stop(); });

test.each([false, true])('rollback, concurrent reset and new charge with prior refund review=%s', async reviewed => {
  const oid = () => new mongoose.Types.ObjectId();
  const collection = name => mongoose.connection.db.collection(name);
  const shopId = oid();
  const orderId = oid();
  const orderItemId = oid();
  const productionTaskId = oid();
  const vendorSubmissionId = oid();
  const shipmentId = oid();
  const identity = { shopId, orderId, orderItemId };
  const permissions = ['ORDERS:WRITE', 'PRODUCTION:WRITE', 'MAPPING:WRITE', 'VENDOR_SUBMISSIONS:WRITE', 'SHIPMENTS:WRITE'];
  const auth = { permissions, accountId: String(oid()) };
  const charge = { totalAmount: 770, currency: 'USD', capturedAt: new Date('2026-12-10'), source: 'MANGOTEE_ORDER_DETAIL', allocation: { vendorOrderId: 'old', orderItemIds: [String(orderItemId)] } };
  const source = { shopId, salesChannelCode: 'AMAZON', marketplaceCode: 'US', externalOrderId: String(orderId), status: 'SHIPPED' };
  const tracking = { ...identity, status: 'SHIPPED', trackingNumber: 'OLD', marketplaceConfirmationStatus: 'CONFIRMED' };
  await collection('orders').insertOne({ _id: orderId, ...source });
  await collection('orderitems').insertOne({ _id: orderItemId, ...source, orderId, quantity: 1 });
  await collection('orderworkbenchprojections').insertOne({ orderId, shopId, items: [{ orderItemId, tracking, item: source }] });
  await collection('fulfillmentplans').insertOne({ ...identity, status: 'READY', selectionMode: 'MANUAL',
    vendorProductId: oid(), vendorCostCenterId: oid(), snapshot: {} });
  await collection('productiontasks').insertOne({ ...identity, _id: productionTaskId, vendorSubmissionId, status: 'SENT_TO_VENDOR', qcStatus: 'PASSED' });
  await collection('vendorsubmissions').insertOne({ ...identity, _id: vendorSubmissionId, productionTaskId,
    provider: 'MANGOTEE', status: 'SUBMITTED', vendorExternalOrderId: 'old', vendorCost: charge });
  await collection('shipments').insertOne({ ...tracking, _id: shipmentId, vendorSubmissionId, provider: 'MANGOTEE' });
  await collection('financesnapshots').insertOne({ ...identity, shipmentId, actualVendorAllocation: charge.allocation,
    snapshotStatus: 'ESTIMATED', costStatus: 'PRESENT', financialStatus: 'ACTIVE',
    actualVendorCapturedAt: charge.capturedAt, actualVendorSource: charge.source,
    actualVendorTotalAmount: 770, actualVendorCurrency: 'USD', currency: 'USD', customerPaidAmount: 2765, feeAmount: 287 });
  const { value, error } = vendorRematchRecoverySchema.validate({
    reason: 'Cancelled before printing', externalCancellationConfirmed: true,
    shipped: { trackingNumber: 'OLD', shipmentId: String(shipmentId), notProducedConfirmed: true,
      currency: 'USD', expectedAmount: 770, refundAmount: 500 },
  });
  expect(error).toBeUndefined();
  const reset = () => recoverForVendorRematch(String(orderItemId), value, auth);
  await expect(reset()).rejects.toMatchObject({ statusCode: 403 });
  expect(await collection('shipments').findOne({ orderItemId })).toMatchObject({ status: 'SHIPPED' });
  expect(await collection('vendorsubmissions').findOne({ orderItemId })).toMatchObject({ status: 'SUBMITTED' });
  permissions.push('FINANCE:WRITE');
  if (reviewed) {
    const vendor = require('../../src/modules/vendorSubmission/public');
    const adjust = (revision, confirmed) => vendor.reviewVendorRefund(String(vendorSubmissionId),
      { provider: 'MANGOTEE', vendorExternalOrderId: 'old', vendorOrderStatus: 'CANCELLED' },
      { revision, confirmed, refundAmount: 500, reason: 'Vendor receipt' }, auth);
    const pending = await adjust(charge.capturedAt.toISOString(), false);
    Object.assign(value.shipped, { expectedAmount: 270, refundAmount: 0, refundRevision: pending.revision });
    await expect(reset()).rejects.toMatchObject({ statusCode: 409 });
    expect(await collection('shipments').findOne({ orderItemId })).toMatchObject({ status: 'SHIPPED' });
    expect(await collection('vendorsubmissions').findOne({ orderItemId })).toMatchObject({ status: 'SUBMITTED' });
    const approved = await adjust(pending.revision, true);
    await expect(adjust(pending.revision, false)).rejects.toMatchObject({ statusCode: 409 });
    value.shipped.refundRevision = approved.revision;
    expect(vendorRematchRecoverySchema.validate(value).error).toBeUndefined();
    await expect(recoverForVendorRematch(String(orderItemId), {
      ...value, shipped: { ...value.shipped, refundAmount: 100 },
    }, auth)).rejects.toMatchObject({ statusCode: 409 });
  }
  const results = await Promise.allSettled([reset(), reset()]);
  if (results.every(r => r.status === 'rejected')) throw results[0].reason;
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(await collection('orderitems').findOne({ _id: orderItemId })).toMatchObject({ status: 'MAPPING_PENDING' });
  expect(await collection('orders').findOne({ _id: orderId })).toMatchObject({ status: 'PROCESSING' });
  expect(await collection('productiontasks').findOne({ orderItemId })).toMatchObject({ status: 'CANCELLED', qcStatus: 'PASSED' });
  expect(await collection('fulfillmentplans').findOne({ orderItemId })).toMatchObject({ status: 'BLOCKED', vendorProductId: null });
  expect(await collection('shipments').findOne({ orderItemId })).toMatchObject({ trackingNumber: 'OLD', status: 'CANCELLED' });
  expect(await shipments.findByOrderItem(orderItemId)).toBeNull();
  const next = await shipments.create({ ...identity, vendorSubmissionId: oid(), provider: 'MANGOTEE', status: 'TRACKING_PENDING' });
  expect(next.trackingChanged).toBe(true);
  await finance.updateActualVendorCost(String(orderItemId), { totalAmount: 800, currency: 'USD', allocation: { vendorOrderId: 'new' } });
  expect(await collection('financesnapshots').findOne({ orderItemId })).toMatchObject({
    retainedVendorCostAmount: 270, actualVendorTotalAmount: 800, effectiveFulfillmentCostAmount: 1070, profitBeforeAdsAmount: 1408,
  });
});
