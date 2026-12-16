jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  listManualTrackingDetails: jest.fn(), guardSubmittedTrackingWrite: jest.fn(),
}));
jest.mock('../../../src/modules/order/public', () => ({
  assertMarketplaceAllowsFulfillment: jest.fn(), personalSellerItemIds: jest.fn(), findItemById: jest.fn(), findOrdersByIds: jest.fn(),
  appendTimelineOnce: jest.fn(), transitionItemStatus: jest.fn(), updateOrderWorkbenchItem: jest.fn(),
}));
jest.mock('../../../src/modules/auth/public', () => ({ canAccessScope: jest.fn(), isScopeActive: () => true }));
jest.mock('../../../src/modules/vendor/public', () => ({}));
jest.mock('../../../src/modules/notification/public', () => ({}));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));
jest.mock('../../../src/modules/shipment/repositories/shipment.repository', () => ({
  findById: jest.fn(), withTrackingWrite: jest.fn(), updateManualTracking: jest.fn(), findManualCandidates: jest.fn(),
}));
const repository = require('../../../src/modules/shipment/repositories/shipment.repository');
const submission = require('../../../src/modules/vendorSubmission/public');
const order = require('../../../src/modules/order/public');
const audit = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/shipment/services/shipment.service');
const { normalizeForAmazon } = require('../../../src/modules/shipment/services/amazonCarrierNormalization.service');

const id = '618000000000000000000001';
const auth = { accountId: 'account', permissions: ['SHIPMENTS:WRITE', 'VENDOR_SUBMISSIONS:READ'] };
const updatedAt = new Date('2025-10-02T10:00:00.000Z');
const shipment = {
  _id: id, vendorSubmissionId: 'sub1', orderItemId: 'item1', orderId: 'order1', shopId: 'shop1',
  provider: 'MANUAL', externalOrderId: 'US-1', vendorExternalOrderId: 'PO-1',
  status: 'TRACKING_PENDING', updatedAt, trackingNumber: null,
};
const details = { id: 'sub1', orderItemId: 'item1', shopId: 'shop1', status: 'SUBMITTED', provider: 'MANUAL', sku: 'S1' };
const label = { trackingNumber: '1Z1234567890', carrier: 'UPS', vendorShipMethod: 'UPS Ground' };
const input = { ...label, expectedUpdatedAt: updatedAt };
const session = { type: 'session' };
const save = (patch, context = auth) => service.updateManualTracking(id, { ...input, ...patch }, context);
const preview = (rows, context = auth) => service.previewManualTracking({ rows }, context);

beforeEach(() => {
  jest.resetAllMocks();
  order.findItemById.mockResolvedValue({ status: 'TRACKING_PENDING' });
  order.findOrdersByIds.mockResolvedValue([{ _id: 'order1', orderedAt: new Date('2025-10-01') }]);
  order.assertMarketplaceAllowsFulfillment.mockResolvedValue({ orderedAt: new Date('2025-10-01') });
  repository.findById.mockResolvedValue(shipment);
  repository.withTrackingWrite.mockImplementation(fn => fn(session));
  repository.updateManualTracking.mockImplementation(async (current, patch) => ({ ...current, ...patch }));
  repository.findManualCandidates.mockResolvedValue([shipment]);
  submission.listManualTrackingDetails.mockResolvedValue([details]);
  submission.guardSubmittedTrackingWrite.mockResolvedValue(true);
});

test('label is pending, and confirmed Pacific date survives marketplace normalization', async () => {
  const pending = await save({});
  expect(pending).toMatchObject({ status: 'TRACKING_PENDING', shippedAt: null, reportedShippedAt: null, ...label });
  expect(order.transitionItemStatus).not.toHaveBeenCalled();
  expect(order.appendTimelineOnce).not.toHaveBeenCalled();
  repository.findById.mockResolvedValue({ ...shipment, ...label });
  await expect(save({ shipDate: '2025-10-02' })).rejects.toMatchObject({ statusCode: 409 });
  const shipped = await save({ shipDate: '2025-10-02', replace: true });
  expect(shipped.status).toBe('SHIPPED');
  expect(normalizeForAmazon(shipped)).toMatchObject({ shipDate: '2025-10-02', shipMethod: 'UPS Ground' });
  expect(order.transitionItemStatus).toHaveBeenCalledWith('item1', 'SHIPPED', { source: 'SHIPMENT', session });
  expect(order.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'TRACKING_AVAILABLE' }), { session });
  expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
    actorAccountId: 'account', changes: expect.objectContaining({ trackingNumber: { from: null, to: label.trackingNumber } }),
  }), { session });
});

test.each([{ status: 'CANCELLED' }, { status: 'DELIVERED' }, { status: 'RETURNED' }, { status: 'EXCEPTION' },
  { status: 'SHIPPED' }, { provider: 'PRINTWAY' }, { marketplaceConfirmationStatus: 'SUBMITTED' },
  { marketplaceConfirmationStatus: 'CONFIRMED' }, { updatedAt: new Date() }])('locks %j', async change => {
  repository.findById.mockResolvedValue({ ...shipment, ...change });
  await expect(save({})).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('manual shipments cannot bypass dispatch confirmation through generic update or vendor recheck', async () => {
  await expect(service.updateTracking(id, label, auth)).rejects.toMatchObject({ statusCode: 409 });
  expect(await service.recheckShipment(id, auth)).toMatchObject({ applied: false });
});

test('requires shop access, seller ownership and a current handoff at write time', async () => {
  await expect(save({}, { permissions: [] })).rejects.toMatchObject({ statusCode: 403 });
  order.personalSellerItemIds.mockResolvedValueOnce([]);
  await expect(save({})).rejects.toMatchObject({ statusCode: 403 });
  submission.guardSubmittedTrackingWrite.mockResolvedValueOnce(false);
  await expect(save({})).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
  repository.updateManualTracking.mockResolvedValueOnce(null);
  await expect(save({})).rejects.toMatchObject({ statusCode: 409 });
  expect(order.updateOrderWorkbenchItem).not.toHaveBeenCalled();
});

test.each([['INVALID_SERVICE', { carrier: 'FedEx' }], ['INVALID_SERVICE', { vendorShipMethod: '' }],
  ['INVALID_DATE', { shipDate: '2025-02-29' }], ['INVALID_DATE', { shipDate: '2099-01-01' }],
  ['INVALID_DATE', { shipDate: '2025-09-01' }],
  ['INVALID_TRACKING', { trackingNumber: '000000000000' }]])('same preview and save validation %s', async (issue, values) => {
  const { items } = await preview([{ ...label, externalOrderId: 'US-1', ...values }]);
  expect(items[0].issue).toBe(issue);
  await expect(save(values)).rejects.toMatchObject({ statusCode: 400 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('preview only matches exact identifiers and requires explicit allocation for multiple items', async () => {
  const other = { ...shipment, _id: 'other', vendorSubmissionId: 'sub2', orderItemId: 'item2' };
  repository.findManualCandidates.mockResolvedValue([shipment, other]);
  submission.listManualTrackingDetails.mockResolvedValue([details, { ...details, id: 'sub2', orderItemId: 'item2' }]);
  const row = { ...label, externalOrderId: 'US-1' };
  const { items } = await preview([row, { ...row, shipmentId: id }, { ...row, vendorExternalOrderId: 'PO-2' }, label]);
  expect(items.map(item => item.issue)).toEqual(['AMBIGUOUS', null, 'NOT_FOUND', 'MISSING_ORDER']);
  expect(items[1].candidates).toEqual([expect.objectContaining({ id, sku: 'S1', updatedAt })]);
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('duplicate, already tracked and cancelled submission rows cannot apply', async () => {
  const row = { ...label, vendorExternalOrderId: 'PO-1' };
  expect((await preview([row, row])).items.map(item => item.issue)).toEqual(['DUPLICATE', 'DUPLICATE']);
  repository.findManualCandidates.mockResolvedValueOnce([{ ...shipment, ...label }]);
  expect((await preview([row])).items[0].issue).toBe('ALREADY_TRACKED');
  submission.listManualTrackingDetails.mockResolvedValueOnce([{ ...details, status: 'CANCELLED' }]);
  expect((await preview([row])).items[0].candidates).toEqual([]);
});

test('does not expose items outside write scopes or submission metadata without read rights', async () => {
  const row = { ...label, vendorExternalOrderId: 'PO-1' };
  await expect(preview([row], { permissions: [] })).rejects.toMatchObject({ statusCode: 403 });
  expect(repository.findManualCandidates).not.toHaveBeenCalled();
  const result = await preview([row], { permissions: ['SHIPMENTS:WRITE'] });
  expect(result.items[0].candidates[0].sku).toBeNull();
});
