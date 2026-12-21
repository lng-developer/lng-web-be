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
  findTrackingOwners: jest.fn(), findById: jest.fn(), withTrackingWrite: jest.fn(), updateManualTracking: jest.fn(), findManualCandidates: jest.fn(),
}));
const repository = require('../../../src/modules/shipment/repositories/shipment.repository');
const submission = require('../../../src/modules/vendorSubmission/public');
const order = require('../../../src/modules/order/public');
const audit = require('../../../src/modules/audit/public');
const service = require('../../../src/modules/shipment/services/shipment.service');
const config = require('../../../src/config');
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
const confirmed = {
  ...shipment, ...label, status: 'SHIPPED', marketplaceConfirmationStatus: 'CONFIRMED',
  marketplaceConfirmedAt: updatedAt, marketplaceSubmissionId: 'upload-1', trackingUrl: 'https://old.example',
  note: 'Original note', __v: 4,
};
const correction = {
  replace: true, reopenConfirmed: true, shipDate: '2025-10-02', trackingNumber: '1Z1234567891', note: '  Wrong label  ',
};
const session = { type: 'session' };
const save = (patch, context = auth) => service.updateManualTracking(id, { ...input, ...patch }, context);
const preview = (rows, context = auth) => service.previewManualTracking({ rows }, context);
const apiShipment = { ...shipment, provider: 'PRINTWAY' };
const apiDetails = {
  ...details, provider: 'PRINTWAY', orderId: 'order1', vendorId: 'printer', vendorExternalOrderId: 'PO-1',
};

beforeEach(() => {
  jest.resetAllMocks();
  repository.findTrackingOwners.mockResolvedValue([]);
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

test('imports a provisional label on a submitted API order and keeps polling after dispatch', async () => {
  repository.findManualCandidates.mockResolvedValue([apiShipment]);
  repository.findById.mockResolvedValue(apiShipment);
  submission.listManualTrackingDetails.mockResolvedValue([apiDetails]);
  const row = { ...label, externalOrderId: 'US-1' };
  expect((await preview([row])).items[0]).toMatchObject({ issue: null, candidates: [{ id, sku: 'S1' }] });
  await save({});
  expect(repository.updateManualTracking).toHaveBeenCalledWith(apiShipment, expect.objectContaining({
    awaitingVendorTracking: true, status: 'TRACKING_PENDING', ...label,
  }), session);
  expect(submission.guardSubmittedTrackingWrite).toHaveBeenCalledWith('sub1', {
    provider: 'PRINTWAY', vendorExternalOrderId: 'PO-1',
  }, session);
  repository.findById.mockResolvedValue({ ...apiShipment, ...label, awaitingVendorTracking: true });
  const shipped = await save({ shipDate: '2025-10-02', replace: true });
  expect(shipped).toMatchObject({ provider: 'PRINTWAY', status: 'SHIPPED' });
  expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
    metadata: expect.objectContaining({ provider: 'PRINTWAY' }),
  }), { session });
});

test.each([
  { status: 'CANCELLED' }, { shopId: 'other' }, { orderId: 'other' }, { orderItemId: 'other' },
  { vendorId: null }, { vendorExternalOrderId: null }, { vendorExternalOrderId: 'PO-2' }, { provider: 'MANUAL' },
])('rejects API imports without matching submitted vendor identity %j', async change => {
  repository.findManualCandidates.mockResolvedValue([apiShipment]);
  repository.findById.mockResolvedValue(apiShipment);
  submission.listManualTrackingDetails.mockResolvedValue([{ ...apiDetails, ...change }]);
  expect((await preview([{ ...label, externalOrderId: 'US-1' }])).items[0].issue).toBe('NOT_FOUND');
  await expect(save({})).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('only a provisional API code may be edited, including confirmed corrections', async () => {
  submission.listManualTrackingDetails.mockResolvedValue([apiDetails]);
  const current = { ...confirmed, provider: 'PRINTWAY' };
  repository.findById.mockResolvedValue({ ...apiShipment, ...label });
  await expect(save({ ...label, replace: true })).rejects.toMatchObject({ statusCode: 409 });
  repository.findById.mockResolvedValue(current);
  await expect(save(correction)).rejects.toMatchObject({ statusCode: 409 });
  repository.findById.mockResolvedValue({ ...current, awaitingVendorTracking: true, marketplaceConfirmationStatus: 'SUBMITTED' });
  await expect(save(correction)).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
  repository.findById.mockResolvedValue({ ...current, awaitingVendorTracking: true });
  await save(correction);
  expect(repository.updateManualTracking).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    awaitingVendorTracking: true, marketplaceConfirmationStatus: 'PENDING', trackingChanged: true,
  }), session);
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

test('a confirmed correction resets upload identity and records the revision without repeating dispatch', async () => {
  repository.findById.mockResolvedValue(confirmed);
  const updated = await save(correction);
  expect(updated).toMatchObject({
    status: 'SHIPPED', trackingNumber: '1Z1234567891', trackingUrl: null, note: 'Original note',
    marketplaceConfirmationStatus: 'PENDING', marketplaceConfirmedAt: null, marketplaceSubmissionId: null,
  });
  expect(order.transitionItemStatus).not.toHaveBeenCalled();
  expect(order.updateOrderWorkbenchItem).toHaveBeenCalledWith('order1', 'item1', {
    tracking: expect.objectContaining({ trackingNumber: '1Z1234567891', marketplaceConfirmationStatus: 'PENDING' }),
  }, { source: 'SHIPMENT', session });
  expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
    actorAccountId: 'account', action: 'SHIPMENT_TRACKING_UPDATED',
    changes: expect.objectContaining({
      trackingNumber: { from: '1Z1234567890', to: '1Z1234567891' },
      marketplaceConfirmationStatus: { from: 'CONFIRMED', to: 'PENDING' },
    }),
    metadata: { provider: 'MANUAL', reasonProvided: true, previousMarketplaceSubmissionId: 'upload-1' },
  }), { session });
  expect(order.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
    eventType: 'TRACKING_AVAILABLE', actorId: 'account',
    metadata: { carrier: 'UPS', previousTrackingNumber: '1Z1234567890', trackingNumber: '1Z1234567891', reason: 'Wrong label' },
  }), { session });
  repository.findById.mockResolvedValue({ ...confirmed, __v: 8 });
  await save(correction);
  const [first, repeated] = order.appendTimelineOnce.mock.calls;
  expect(first[0].idempotencyKey).not.toEqual(repeated[0].idempotencyKey);
});

test.each([
  { marketplaceConfirmationStatus: 'SUBMITTED' }, { marketplaceConfirmationStatus: 'PENDING' },
  { marketplaceConfirmationStatus: 'FAILED' }, { status: 'TRACKING_PENDING' }, { status: 'DELIVERED' },
  { provider: 'PRINTWAY' }, { trackingNumber: null }, { updatedAt: new Date('2025-10-03') },
])('correction rejects mismatched shipment %j', async change => {
  repository.findById.mockResolvedValue({ ...confirmed, ...change });
  await expect(save(correction)).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('confirmed corrections require a different tracking number, replacement consent, date and reason', async () => {
  repository.findById.mockResolvedValue(confirmed);
  for (const change of [{ reopenConfirmed: false }, { replace: false }, { shipDate: '' }]) {
    await expect(save({ ...correction, ...change })).rejects.toMatchObject({ statusCode: 409 });
  }
  for (const change of [{ note: ' ' }, { trackingNumber: ' 1z1234567890 ' }, { carrier: 'FedEx' }, { shipDate: '2099-01-01' }]) {
    await expect(save({ ...correction, ...change })).rejects.toMatchObject({ statusCode: 400 });
  }
  repository.findManualCandidates.mockResolvedValue([confirmed]);
  expect((await preview([{ ...label, ...correction, externalOrderId: 'US-1' }])).items[0].issue).toBe('LOCKED');
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('confirmed corrections require auditing and never log a racing write', async () => {
  repository.findById.mockResolvedValue(confirmed);
  const previous = config.auditEventsEnabled;
  try {
    config.auditEventsEnabled = false;
    await expect(save(correction)).rejects.toMatchObject({ statusCode: 503 });
    expect(repository.updateManualTracking).not.toHaveBeenCalled();
  } finally {
    config.auditEventsEnabled = previous;
  }
  repository.updateManualTracking.mockResolvedValueOnce(null);
  await expect(save(correction)).rejects.toMatchObject({ statusCode: 409 });
  expect(audit.record).not.toHaveBeenCalled();
  expect(order.appendTimelineOnce).not.toHaveBeenCalled();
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

function packageItems(patch = {}) {
  const members = [1, 2, 3, 4].map(i => ({
    ...apiShipment, ...patch, _id: id.slice(0, -1) + i, vendorSubmissionId: 'sub' + i, orderItemId: 'item' + i,
  }));
  const sources = members.map(x => ({ ...apiDetails, id: x.vendorSubmissionId, orderItemId: x.orderItemId }));
  repository.findManualCandidates.mockResolvedValue(members);
  repository.findById.mockImplementation(async key => members.find(x => x._id === key));
  submission.listManualTrackingDetails.mockImplementation(async keys => sources.filter(x => keys.includes(x.id)));
  return members;
}

const packageRow = { ...label, externalOrderId: 'US-1' };
const siblings = members => members.slice(1).map(x => ({ id: x._id, expectedUpdatedAt: updatedAt }));

test('one spreadsheet row previews and writes four items in a single transaction', async () => {
  const members = packageItems();
  const { items } = await preview([packageRow]);
  expect(items[0]).toMatchObject({ issue: null, grouped: true });
  expect(items[0].candidates).toHaveLength(4);
  await save({ additionalShipments: siblings(members) });
  expect(repository.withTrackingWrite).toHaveBeenCalledTimes(1);
  expect(repository.updateManualTracking).toHaveBeenCalledTimes(4);
  for (const m of members) expect(repository.updateManualTracking).toHaveBeenCalledWith(m, expect.objectContaining(label), session);
});

test('an explicit import correction keeps all provisional codes out of auto upload', async () => {
  const members = packageItems({ ...label, awaitingVendorTracking: true, status: 'SHIPPED', marketplaceConfirmationStatus: 'PENDING' });
  const row = { ...packageRow, trackingNumber: correction.trackingNumber, shipDate: correction.shipDate };
  expect((await preview([row])).items[0].issue).toBe('LOCKED');
  const result = await service.previewManualTracking({ rows: [row], replaceExisting: true }, auth);
  expect(result.items[0]).toMatchObject({ issue: null, grouped: true, replace: true });
  await save({ ...correction, reopenConfirmed: false, importReplacement: true, additionalShipments: siblings(members) });
  expect(repository.updateManualTracking).toHaveBeenCalledTimes(4);
  for (const m of members) expect(repository.updateManualTracking).toHaveBeenCalledWith(m, expect.objectContaining({
    trackingNumber: correction.trackingNumber, trackingChanged: true, marketplaceConfirmationStatus: 'PENDING',
  }), session);
});

test.each([{ orderId: 'other' }, { trackingNumber: 'OTHER' }, { marketplaceConfirmationStatus: 'SUBMITTED' },
  { status: 'DELIVERED' }, { updatedAt: new Date(0) }])('never partially writes a stale or split group %j', async patch => {
  const members = packageItems();
  Object.assign(members[3], patch);
  await expect(save({ additionalShipments: siblings(members) })).rejects.toMatchObject({ statusCode: 409 });
  expect(repository.updateManualTracking).not.toHaveBeenCalled();
});

test('does not combine split packages and flags every overlapping spreadsheet row', async () => {
  const members = packageItems();
  const overlap = await preview([packageRow, { ...packageRow, shipmentId: members[2]._id }]);
  expect(overlap.items.map(x => x.issue)).toEqual(['DUPLICATE', 'DUPLICATE']);
  members[3].trackingNumber = 'OTHER';
  expect((await preview([packageRow])).items[0].issue).toBe('AMBIGUOUS');
});

test('confirmed imports ask to reopen and flag a number used by another order without disclosing its ID', async () => {
  repository.findManualCandidates.mockResolvedValue([confirmed]);
  repository.findTrackingOwners.mockResolvedValue([{ shopId: 'shop1', orderId: 'other', trackingNumber: correction.trackingNumber }]);
  const row = { ...packageRow, trackingNumber: correction.trackingNumber, shipDate: correction.shipDate };
  const { items } = await service.previewManualTracking({ rows: [row], replaceExisting: true }, auth);
  expect(items[0]).toMatchObject({ issue: null, replace: true, reopenConfirmed: true, trackingInUse: true });
  expect(JSON.stringify(items)).not.toContain('other');
});
