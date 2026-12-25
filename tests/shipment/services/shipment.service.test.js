jest.mock('../../../src/modules/finance/public', () => ({ assertVendorRefundAccess: jest.fn() }));

jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  getById: jest.fn(),
  listTrackingSiblingIds: jest.fn(),
  guardSubmittedTrackingWrite: jest.fn(),
  recordVendorOrderCode: jest.fn(),
  listSubmittedForTracking: jest.fn(),
  cancelAfterExternalCancellation: jest.fn(),
  reviewVendorRefund: jest.fn(),
}));

jest.mock('../../../src/modules/vendor/public', () => ({
  getVendorIntegrationAssignment: jest.fn(),
  getVendorIntegrationCredential: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  personalSellerItemIds: jest.fn(),
  appendTimeline: jest.fn(),
  appendTimelineOnce: jest.fn(),
  findById: jest.fn(),
  findItemById: jest.fn(),
  canTransitionItemStatus: jest.fn(),
  listItemsByOrder: jest.fn(),
  markOrderDelivered: jest.fn(),
  transitionItemStatus: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/notification/public', () => ({
  notify: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn(),
}));

jest.mock('../../../src/shared/utils/logger', () => ({
  warn: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/repositories/shipment.repository', () => ({
  create: jest.fn(),
  withTrackingWrite: jest.fn(),
  reconcileVendorTracking: jest.fn(),
  recordVendorOrderIdentity: jest.fn(),
  findActiveByVendorSubmission: jest.fn(),
  findById: jest.fn(),
  findByIds: jest.fn(),
  findByOrderItem: jest.fn(),
  list: jest.fn(),
  listByOrderItemIds: jest.fn(),
  summarizeShippedByOrderItemIds: jest.fn(),
  updateById: jest.fn(),
  updateStatusIfCurrent: jest.fn(),
  updateMarketplaceConfirmationIfCurrent: jest.fn(),
  updateTrackingIfNotDelivered: jest.fn(),
  updateVendorShipDateIfCurrent: jest.fn(),
  touchLastCheckedAtByVendorSubmission: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service', () => ({
  getTrackingAdapter: jest.fn(),
}));

const vendorSubmissionPublic = require('../../../src/modules/vendorSubmission/public');
const vendorPublic = require('../../../src/modules/vendor/public');
const orderPublic = require('../../../src/modules/order/public');
const financePublic = require('../../../src/modules/finance/public');
const authPublic = require('../../../src/modules/auth/public');
const notificationPublic = require('../../../src/modules/notification/public');
const auditPublic = require('../../../src/modules/audit/public');
const logger = require('../../../src/shared/utils/logger');
const repository = require('../../../src/modules/shipment/repositories/shipment.repository');
const { getTrackingAdapter } = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const service = require('../../../src/modules/shipment/services/shipment.service');

describe('shipment.service', () => {
  test('manual marketplace status requires shop access and audits the change', async () => {
    const current = { ...shipment, marketplaceConfirmationStatus: 'FAILED' };
    repository.findById.mockResolvedValue(current);
    authPublic.canAccessScope.mockReturnValue(false);
    await expect(service.updateMarketplaceConfirmationStatus(shipmentId, { status: 'CONFIRMED', expectedStatus: 'FAILED' }, { permissions: [] })).rejects.toMatchObject({ statusCode: 403 });
    expect(repository.updateMarketplaceConfirmationIfCurrent).not.toHaveBeenCalled();
    authPublic.canAccessScope.mockReturnValue(true);
    repository.updateMarketplaceConfirmationIfCurrent.mockResolvedValue({ ...current, marketplaceConfirmationStatus: 'CONFIRMED' });
    await service.updateMarketplaceConfirmationStatus(shipmentId, { status: 'CONFIRMED', expectedStatus: 'FAILED' }, { permissions: [] });
    expect(repository.updateMarketplaceConfirmationIfCurrent).toHaveBeenCalledWith(shipmentId, 'FAILED', expect.objectContaining({ marketplaceConfirmationStatus: 'CONFIRMED', marketplaceConfirmedAt: expect.any(Date) }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MARKETPLACE_CONFIRMATION_MANUALLY_UPDATED', changes: { marketplaceConfirmationStatus: { from: 'FAILED', to: 'CONFIRMED' } } }), {});
  });

  test('manual marketplace status rejects a stale update', async () => {
    repository.findById.mockResolvedValue({ ...shipment, marketplaceConfirmationStatus: 'CONFIRMED' });
    await expect(service.updateMarketplaceConfirmationStatus(shipmentId, { status: 'FAILED', expectedStatus: 'SUBMITTED' }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.updateMarketplaceConfirmationIfCurrent).not.toHaveBeenCalled();
  });

  test('BeeFul ships on a printed label and accepts later pickup updates', async () => {
    let row = { ...shipment, provider: 'BEEFUL' };
    repository.findActiveByVendorSubmission.mockImplementation(async () => row);
    repository.findById.mockImplementation(async () => row);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => (row = { ...row, ...patch }));
    const tracking = { provider: 'BEEFUL', trackingNumber: '9234690384072900026671', carrier: 'USPS' };
    await service.applyTrackingUpdate(vendorSubmissionId, tracking, { system: true });
    expect(row).toMatchObject({ status: 'SHIPPED', trackingNumber: tracking.trackingNumber, shippedAt: expect.any(Date) });
    expect(service.shouldSkipShipment(row)).toBe(true);
    await service.applyTrackingUpdate(vendorSubmissionId, { ...tracking, shipmentStatus: 'SHIPPED',
      reportedShippedAt: '2025-06-17T17:00:00Z', shippedAt: '2025-06-17T17:00:00Z' }, { system: true });
    expect(row).toMatchObject({ status: 'SHIPPED', reportedShippedAt: new Date('2025-06-17T17:00:00Z') });
  });

  test('ships a pending LNG Group package when its tracking and label date are present', async () => {
    const existing = {
      ...shipment, provider: 'LNG_GROUP', status: 'TRACKING_PENDING',
      carrier: 'VIETTEL_POST', trackingNumber: '9214490374008505426733', trackingUrl: null, shippedAt: null,
    };
    const vendorShipDate = '2026-12-05T03:03:21.222Z';
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.findById.mockResolvedValue(existing);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => ({ ...existing, ...patch }));

    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: 'LNG_GROUP', shipmentStatus: 'TRACKING_PENDING', carrier: existing.carrier,
      trackingNumber: existing.trackingNumber, vendorShipDate,
    }, { system: true });

    expect(result.shipment).toMatchObject({ status: 'SHIPPED', vendorShipDate });
    expect(repository.updateVendorShipDateIfCurrent).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      status: 'SHIPPED', shippedAt: new Date(vendorShipDate),
    }));
  });

  test.each([null, 'invalid', '2099-01-01'])('uses a Pacific fallback for LNG Group when label date is %s', async vendorShipDate => {
    const existing = { ...shipment, provider: 'LNG_GROUP', status: 'TRACKING_PENDING' };
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.findById.mockResolvedValue(existing);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => ({ ...existing, ...patch }));
    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: 'LNG_GROUP', shipmentStatus: 'TRACKING_PENDING', carrier: 'GKE_LOGISTICS',
      trackingNumber: '9214490374008505426733', vendorShipDate,
    }, { system: true });
    expect(result.shipment).toMatchObject({ status: 'SHIPPED', carrier: 'USPS', shippedAt: expect.any(Date) });
    expect(result.shipment.shippedAt.getUTCFullYear()).toBeLessThan(2099);
    expect(service.shouldSkipShipment(result.shipment)).toBe(true);
  });

  test('counts an already pending submission without tracking as skipped on every poll', async () => {
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([submittedSubmission]);
    repository.findActiveByVendorSubmission.mockResolvedValue(shipment);
    getTrackingAdapter().fetchTrackingByExternalOrderId.mockResolvedValue({ trackingNumber: '', vendorStatus: 'IN_PRODUCTION' });
    const result = await service.recheckSubmittedVendorTracking({}, { system: true });
    expect(result).toMatchObject({ checked: 1, skipped: 1, applied: 0, failed: 0,
      items: [{ status: 'SKIPPED', reason: 'TRACKING_NOT_FOUND' }] });
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).toHaveBeenCalled();
  });

  test('LNG Group dispatch without a label date still records a trusted observation', async () => {
    const existing = { ...shipment, provider: 'LNG_GROUP', carrier: 'USPS', trackingNumber: '9214490374008505426733' };
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.findById.mockResolvedValue(existing);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => ({ ...existing, ...patch }));
    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: existing.provider, carrier: existing.carrier, trackingNumber: existing.trackingNumber, shipmentStatus: 'SHIPPED',
    }, { system: true });
    expect(result).toMatchObject({ applied: true, shipment: { status: 'SHIPPED' } });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId,
      expect.objectContaining({ observedDispatchedAt: expect.any(Date), reportedShippedAt: null }));
  });

  test('reports an actual label-date-only write as applied', async () => {
    const existing = { ...shipment, provider: 'MERCHIZE', status: 'SHIPPED', carrier: 'USPS', trackingNumber: '940000000001' };
    const vendorShipDate = '2026-01-20';
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.updateVendorShipDateIfCurrent.mockResolvedValue({ ...existing, vendorShipDate });
    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: existing.provider, carrier: existing.carrier, trackingNumber: existing.trackingNumber, vendorShipDate,
    }, { system: true });
    expect(result).toMatchObject({ applied: true, shipment: { vendorShipDate } });
    expect(repository.updateVendorShipDateIfCurrent).toHaveBeenCalledWith(existing, vendorShipDate, new Date(vendorShipDate));
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('stores Merchize code and submitted reference even before tracking is available', async () => {
    repository.findActiveByVendorSubmission.mockResolvedValue(shipment);
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
      vendorOrderCode: 'RY-123', trackingNumber: '', vendorStatus: 'IN_PRODUCTION',
    }) });
    await service.recheckVendorTracking({ vendorSubmissionId }, { permissions: ['SHIPMENTS:WRITE'] });
    expect(vendorSubmissionPublic.recordVendorOrderCode).toHaveBeenCalledWith(
      vendorSubmissionId, shopId, submittedSubmission.vendorExternalOrderId, 'RY-123');
    expect(repository.recordVendorOrderIdentity).toHaveBeenCalledWith(
      vendorSubmissionId, shopId, submittedSubmission.vendorExternalOrderId, 'RY-123', submittedSubmission.externalOrderId);
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('retains submitted reference when code lookup is unavailable', async () => {
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({ trackingNumber: '', vendorStatus: 'PENDING' }) });
    await service.recheckVendorTracking({ vendorSubmissionId }, { permissions: ['SHIPMENTS:WRITE'] });
    expect(repository.recordVendorOrderIdentity).toHaveBeenCalledWith(
      vendorSubmissionId, shopId, submittedSubmission.vendorExternalOrderId, null, submittedSubmission.externalOrderId);
    expect(vendorSubmissionPublic.recordVendorOrderCode).not.toHaveBeenCalled();
  });

  test('refuses a conflicting persisted shipment identity before applying tracking', async () => {
    repository.recordVendorOrderIdentity.mockResolvedValue(null);
    repository.findActiveByVendorSubmission.mockResolvedValue(shipment);
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({ vendorOrderCode: 'RY-123', trackingNumber: '9400' }) });
    await expect(service.recheckVendorTracking({ vendorSubmissionId }, { permissions: ['SHIPMENTS:WRITE'] }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('Seller reads own shipment but not another item in the same shop', async () => {
    orderPublic.personalSellerItemIds.mockResolvedValue(['660000000000000000130004']);
    repository.findById.mockResolvedValue({ _id: '660000000000000000130001', orderItemId: '660000000000000000130004', shopId: 'same-shop' });
    const auth = { accountId: 'seller-a', permissions: ['SHIPMENTS:READ'] };
    expect(await service.getShipment('660000000000000000130001', auth)).toMatchObject({ orderItemId: '660000000000000000130004' });
    repository.findById.mockResolvedValue({ _id: '660000000000000000130001', orderItemId: 'other-item', shopId: 'same-shop' });
    await expect(service.getShipment('660000000000000000130001', auth)).rejects.toMatchObject({ statusCode: 403 });
    orderPublic.personalSellerItemIds.mockReset();
  });
  const shipmentId = '660000000000000000130001';
  const vendorSubmissionId = '660000000000000000130002';
  const orderId = '660000000000000000130003';
  const orderItemId = '660000000000000000130004';
  const shopId = '660000000000000000130005';
  const actorId = '660000000000000000130006';
  const assignedStaffId = '660000000000000000130007';
  const vendorId = '660000000000000000130009';

  const submittedSubmission = {
    id: vendorSubmissionId,
    orderId,
    orderItemId,
    shopId,
    status: 'SUBMITTED',
    provider: 'MERCHIZE',
    externalOrderId: '112-1234567-1234567',
    vendorExternalOrderId: '112-7237034-7096265',
    payloadSnapshot: {
      vendorProduct: { vendor: { id: vendorId, providerKey: 'MERCHIZE' } },
    },
  };

  const item = {
    _id: orderItemId,
    orderId,
    shopId,
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'AMAZON_US',
    status: 'SENT_TO_VENDOR',
  };

  const shipment = {
    _id: shipmentId,
    vendorSubmissionId,
    orderId,
    orderItemId,
    shopId,
    status: 'TRACKING_PENDING',
    carrier: null,
    trackingNumber: null,
  };

  test('archives confirmed tracking only for the reviewed shipment', async () => {
    const session = {};
    const current = { ...shipment, status: 'SHIPPED', trackingNumber: 'TRACK', marketplaceConfirmationStatus: 'CONFIRMED' };
    repository.findActiveByVendorSubmission.mockResolvedValue(current);
    repository.updateStatusIfCurrent.mockImplementation(async (_, __, patch) => ({ ...current, ...patch }));
    const cancel = () => service.cancelShippedForVendorRematch(vendorSubmissionId, orderItemId,
      { shipmentId, trackingNumber: 'TRACK' }, 'vendor cancelled', { system: true }, session);
    for (const patch of [{ trackingNumber: 'NEW' }, { status: 'DELIVERED' }, { marketplaceConfirmationStatus: 'SUBMITTED' },
      { observedDispatchedAt: new Date() }, { orderItemId: 'other' }]) {
      repository.findActiveByVendorSubmission.mockResolvedValueOnce({ ...current, ...patch });
      await expect(cancel()).rejects.toThrow();
    }
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
    await cancel();
    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED',
      { status: 'CANCELLED', note: 'vendor cancelled', vendorRematched: true }, session);
    expect(vendorSubmissionPublic.cancelAfterExternalCancellation).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    vendorSubmissionPublic.listTrackingSiblingIds.mockResolvedValue([]);
    authPublic.canAccessScope.mockReturnValue(true);
    vendorSubmissionPublic.getById.mockResolvedValue(submittedSubmission);
    vendorSubmissionPublic.guardSubmittedTrackingWrite.mockResolvedValue(true);
    repository.withTrackingWrite.mockImplementation(mutate => mutate());
    vendorPublic.getVendorIntegrationCredential.mockResolvedValue({
      baseUrl: 'https://vendor.test', accessToken: 'vendor-token',
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'MERCHIZE', status: 'CONNECTED' });
    orderPublic.findById.mockResolvedValue({ _id: orderId, assignedStaffIds: [assignedStaffId] });
    orderPublic.findItemById.mockResolvedValue(item);
    orderPublic.canTransitionItemStatus.mockReturnValue(true);
    orderPublic.listItemsByOrder.mockResolvedValue([{ _id: orderItemId, status: 'SHIPPED' }]);
    orderPublic.markOrderDelivered.mockResolvedValue({});
    orderPublic.transitionItemStatus.mockResolvedValue({});
    orderPublic.appendTimeline.mockResolvedValue({});
    orderPublic.appendTimelineOnce.mockResolvedValue({});
    repository.findActiveByVendorSubmission.mockResolvedValue(null);
    repository.findByOrderItem.mockResolvedValue(null);
    repository.create.mockResolvedValue(shipment);
    repository.recordVendorOrderIdentity.mockResolvedValue(shipment);
    repository.findById.mockResolvedValue(shipment);
    repository.listByOrderItemIds.mockResolvedValue([{ ...shipment, status: 'DELIVERED' }]);
    repository.summarizeShippedByOrderItemIds.mockResolvedValue({ [orderItemId]: 1 });
    repository.updateById.mockImplementation(async (_id, patch) => ({ ...shipment, ...patch }));
    repository.updateStatusIfCurrent.mockImplementation(async (_id, _currentStatus, patch) => ({ ...shipment, ...patch }));
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => ({ ...shipment, ...patch }));
    repository.touchLastCheckedAtByVendorSubmission.mockResolvedValue(shipment);
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'notification-1' });
    getTrackingAdapter.mockReturnValue({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        externalOrderId: '112-7237034-7096265',
        carrier: 'USPS',
        trackingNumber: '9214490411375403131206',
        trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=9214490411375403131206',
        vendorStatus: 'PRE_TRANSIT',
        rawStatus: 'fulfilled',
      }),
    });
  });

  test('reuses a BurgerPrints order lookup across its shipments and isolates other vendor orders', async () => {
    const ids = [shipmentId, '660000000000000000130010', '660000000000000000130012'];
    const refs = [vendorSubmissionId, '660000000000000000130011', '660000000000000000130013'];
    const rows = ids.map((_id, i) => ({ ...shipment, _id, vendorSubmissionId: refs[i] }));
    repository.findByIds.mockResolvedValue(rows);
    repository.findActiveByVendorSubmission.mockImplementation(async id => rows[refs.indexOf(id)]);
    vendorSubmissionPublic.getById.mockImplementation(async id => ({
      ...submittedSubmission, id, provider: 'BURGERPRINTS', vendorExternalOrderId: id === refs[2] ? 'B2' : 'B1',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty: 1,
        bundledSubmissionIds: id === refs[2] ? [id] : refs.slice(0, 2) },
    }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    fetch.mockImplementation(async id => ({ trackingNumber: id === 'B1' ? '940000000001' : '940000000002', carrier: 'USPS' }));
    const result = await service.recheckSelectedShipments(ids, { system: true });
    expect(result.items.map(row => row.status)).toEqual(['APPLIED', 'APPLIED', 'APPLIED']);
    expect(fetch.mock.calls.map(([id]) => id)).toEqual(['B1', 'B2']);
    expect(repository.updateTrackingIfNotDelivered.mock.calls.map(([, patch]) => patch.trackingNumber))
      .toEqual(['940000000001', '940000000001', '940000000002']);
  });

  test.each(['single', 'cron'])('%s recheck updates bundled siblings only within one vendor account', async mode => {
    const sibling = '660000000000000000130011';
    const foreign = '660000000000000000130013';
    const ids = [vendorSubmissionId, sibling, foreign];
    const rows = ids.map((id, index) => ({
      ...submittedSubmission, id, provider: 'BURGERPRINTS',
      orderItemId: id,
      payloadSnapshot: { fulfillQty: 1,
        vendorProduct: { vendor: { id: index === 2 ? 'other-vendor' : vendorId } } },
    }));
    vendorSubmissionPublic.getById.mockImplementation(async id => rows.find(row => row.id === id));
    vendorSubmissionPublic.listTrackingSiblingIds.mockResolvedValue(ids);
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue(rows);
    repository.findActiveByVendorSubmission.mockImplementation(async id => ({ ...shipment, _id: id, vendorSubmissionId: id }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    fetch.mockResolvedValue({ carrier: 'USPS', trackingNumber: '940000000001' });
    if (mode === 'single') await service.recheckShipment(shipmentId, { system: true });
    else await service.recheckSubmittedVendorTracking({ provider: 'BURGERPRINTS' }, { system: true });
    expect(fetch).toHaveBeenCalledTimes(mode === 'single' ? 1 : 2);
    expect(repository.updateTrackingIfNotDelivered.mock.calls.map(([id]) => id))
      .toEqual(mode === 'single' ? ids.slice(0, 2) : ids);
  });

  test('an unchanged primary still supplies tracking to a pending bundle member', async () => {
    const sibling = '660000000000000000130011';
    const number = '940000000001';
    vendorSubmissionPublic.getById.mockImplementation(async id => ({
      ...submittedSubmission, id, provider: 'BURGERPRINTS',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty: 1 },
    }));
    vendorSubmissionPublic.listTrackingSiblingIds.mockResolvedValue([sibling]);
    repository.findActiveByVendorSubmission.mockImplementation(async id => ({
      ...shipment, _id: id, vendorSubmissionId: id, ...(id === vendorSubmissionId && {
        status: 'SHIPPED', carrier: 'USPS', trackingNumber: number,
      }),
    }));
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    fetch.mockResolvedValue({ carrier: 'USPS', trackingNumber: number });
    await expect(service.recheckVendorTracking({ vendorSubmissionId }, { system: true }))
      .resolves.toMatchObject({ applied: false, reason: 'TRACKING_UNCHANGED' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(repository.updateTrackingIfNotDelivered.mock.calls.map(([id]) => id)).toEqual([sibling]);
  });

  test('requires review for a BurgerPrints submission with unknown quantity', async () => {
    vendorSubmissionPublic.getById.mockResolvedValue({ ...submittedSubmission, provider: 'BURGERPRINTS',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, bundledSubmissionIds: [vendorSubmissionId, 'other'] } });
    await expect(service.recheckShipment(shipmentId, { system: true })).resolves.toMatchObject({
      applied: false,
      reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED',
      shipment: { id: shipmentId, status: 'TRACKING_PENDING', trackingNumber: null },
    });
    expect(getTrackingAdapter).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
  });

  test('vendor batch skips stale status and mismatched provider before polling', async () => {
    const otherId = '660000000000000000130010';
    repository.findByIds.mockResolvedValue([
      { ...shipment, provider: 'MERCHIZE', status: 'SHIPPED' },
      { ...shipment, _id: otherId, provider: 'PRINTWAY', status: 'TRACKING_PENDING' },
    ]);
    const result = await service.recheckSelectedShipments([shipmentId, otherId], { system: true }, 'MERCHIZE');
    expect(result.items.map(item => item.status)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(getTrackingAdapter).not.toHaveBeenCalled();
  });

  test('selected recheck preflights every shop before rechecking any shipment', async () => {
    const otherId = '660000000000000000130010';
    repository.findByIds.mockResolvedValue([shipment, {
      ...shipment, _id: otherId, shopId: '660000000000000000130011',
    }]);
    authPublic.canAccessScope.mockImplementation((_auth, _permission, scope) => scope.scopeId === shopId);

    await expect(service.recheckSelectedShipments([shipmentId, otherId], { permissions: [], scopes: [] }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(vendorSubmissionPublic.getById).not.toHaveBeenCalled();
    expect(getTrackingAdapter).not.toHaveBeenCalled();
  });

  test('selected recheck reports provider failures and BurgerPrints manual review by shipment', async () => {
    const manualId = '660000000000000000130010';
    const appliedId = '660000000000000000130012';
    const manualSubmissionId = '660000000000000000130011';
    const appliedSubmissionId = '660000000000000000130013';
    const selection = [shipmentId, manualId, appliedId];
    const appliedShipment = { ...shipment, _id: appliedId, vendorSubmissionId: appliedSubmissionId };
    repository.findByIds.mockResolvedValue([
      appliedShipment,
      { ...shipment, _id: manualId, vendorSubmissionId: manualSubmissionId },
      shipment,
    ]);
    repository.findActiveByVendorSubmission.mockResolvedValue(appliedShipment);
    repository.findById.mockResolvedValue(appliedShipment);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => ({ ...appliedShipment, ...patch }));
    vendorSubmissionPublic.getById.mockImplementation(async id => id === manualSubmissionId
      ? { ...submittedSubmission, provider: 'BURGERPRINTS', payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty: null } }
      : { ...submittedSubmission, id, vendorExternalOrderId: id });
    const adapter = getTrackingAdapter();
    getTrackingAdapter.mockClear();
    adapter.fetchTrackingByExternalOrderId.mockRejectedValueOnce(new Error('vendor credential detail'));
    const result = await service.recheckSelectedShipments(selection, { permissions: ['SHIPMENTS:WRITE'] });

    expect(result).toEqual({ items: [
      { shipmentId, status: 'FAILED', reason: 'TRACKING_RECHECK_FAILED' },
      { shipmentId: manualId, status: 'SKIPPED', reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' },
      { shipmentId: appliedId, status: 'APPLIED' },
    ] });
    expect(repository.findByIds).toHaveBeenCalledWith(selection);
    expect(vendorSubmissionPublic.getById.mock.calls).toEqual(
      [vendorSubmissionId, manualSubmissionId, appliedSubmissionId].map(id => [id, undefined, { forTracking: true }]),
    );
    expect(adapter.fetchTrackingByExternalOrderId).toHaveBeenCalledTimes(2);
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledTimes(1);
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(appliedId, expect.any(Object));
  });

  test('selected recheck does not follow a cancelled shipment to another shipment with the same vendor submission', async () => {
    repository.findByIds.mockResolvedValue([{ ...shipment, status: 'CANCELLED' }]);
    await expect(service.recheckSelectedShipments([shipmentId], { permissions: ['SHIPMENTS:WRITE'] }))
      .resolves.toEqual({ items: [{ shipmentId, status: 'SKIPPED', reason: 'SHIPMENT_CANCELLED' }] });
    expect(vendorSubmissionPublic.getById).not.toHaveBeenCalled();
  });

  test('reports ambiguous tracking to the worker after looking up BurgerPrints', async () => {
    vendorSubmissionPublic.getById.mockResolvedValue({ ...submittedSubmission, provider: 'BURGERPRINTS',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty: 2 } });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    getTrackingAdapter().fetchTrackingByExternalOrderId.mockRejectedValue(Object.assign(new Error(), { manualAllocation: true }));
    await expect(service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, {}))
      .resolves.toMatchObject({ applied: false, reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' });
  });

  test.each([1, 2])('rechecks BurgerPrints tracking for %i units', async fulfillQty => {
    vendorSubmissionPublic.getById.mockResolvedValue({ ...submittedSubmission, provider: 'BURGERPRINTS',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty } });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    await service.recheckVendorTracking({ vendorSubmissionId }, { system: true });
    expect(getTrackingAdapter).toHaveBeenCalledWith('BURGERPRINTS');
    expect(getTrackingAdapter().fetchTrackingByExternalOrderId).toHaveBeenCalled();
  });

  test('manual recheck honors the shared client quota before calling the vendor', async () => {
    const config = require('../../../src/config');
    const redis = require('../../../src/config/redis');
    const client = { eval: jest.fn().mockResolvedValue(-53000) };
    const mock = jest.spyOn(redis, 'getRedisClient').mockReturnValue(client);
    const previous = config.shipment.trackingQueueEnabled;
    config.shipment.trackingQueueEnabled = true;
    try {
      await expect(service.recheckVendorTracking({ vendorSubmissionId }, { permissions: ['SHIPMENTS:WRITE'] }))
        .rejects.toMatchObject({ trackingBusy: true, retryMs: 53000 });
      expect(getTrackingAdapter().fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
      config.shipment.trackingQueueEnabled = previous;
    }
  });

  test.each(['CONFIRMED', 'FAILED'])('replays provisional tracking only after Amazon returns %s', async status => {
    let current = {
      ...shipment, provider: 'MERCHIZE', status: 'SHIPPED', trackingNumber: '1Z1234567890', carrier: 'UPS',
      awaitingVendorTracking: true, marketplaceConfirmationStatus: 'SUBMITTED', reportedShippedAt: new Date('2025-01-01'),
    };
    const poll = { renew: async () => true, write: mutate => mutate({}),
      remember: async update => { poll.pending = update; return true; } };
    const fetch = jest.fn().mockResolvedValue({ carrier: 'UPS', trackingNumber: '1Z1234567891', vendorShipMethod: 'UPS Ground' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    repository.findActiveByVendorSubmission.mockImplementation(async () => current);
    repository.reconcileVendorTracking.mockImplementation(async (_, patch) => {
      current = { ...current, ...patch };
      return current;
    });
    const check = () => service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);
    await expect(check()).resolves.toMatchObject({ reason: 'AWAITING_MARKETPLACE_RESULT' });
    await expect(check()).resolves.toMatchObject({ reason: 'AWAITING_MARKETPLACE_RESULT' });
    expect(repository.reconcileVendorTracking).not.toHaveBeenCalled();
    current.marketplaceConfirmationStatus = status;
    await expect(check()).resolves.toMatchObject({ applied: true, shipment: {
      trackingNumber: '1Z1234567891', trackingChanged: true, marketplaceConfirmationStatus: 'PENDING',
    } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(repository.reconcileVendorTracking).toHaveBeenCalledTimes(1);
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledTimes(1);
  });

  test.each(['SHIPPED', 'DELIVERED'])('replays committed %s shipment effects without another vendor request', async status => {
    let current = { ...shipment, status: status === 'DELIVERED' ? 'SHIPPED' : 'TRACKING_PENDING' };
    const auth = { system: true };
    const poll = { renew: async () => true, write: mutate => mutate(null),
      remember: async update => { poll.pending = update; return true; } };
    const fetch = jest.fn().mockResolvedValue({ shipmentStatus: status, carrier: 'USPS', trackingNumber: 'recovery' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    repository.findByOrderItem.mockImplementation(async () => current);
    repository.findById.mockImplementation(async () => current);
    repository.findActiveByVendorSubmission.mockImplementation(async () => current);
    const commit = async (...args) => { current = { ...current, ...args[args.length - 2] }; return current; };
    repository.updateTrackingIfNotDelivered.mockImplementation(commit);
    repository.updateStatusIfCurrent.mockImplementation(commit);
    if (status === 'DELIVERED') {
      current.carrier = 'USPS';
      current.trackingNumber = null;
      orderPublic.markOrderDelivered.mockRejectedValueOnce(new Error('interrupted'));
    } else {
      orderPublic.transitionItemStatus.mockRejectedValueOnce(new Error('interrupted'));
    }
    await expect(service.recheckVendorTracking({ vendorSubmissionId }, auth, poll)).rejects.toThrow('interrupted');
    expect(current.status).toBe(status);
    await service.recheckVendorTracking({ vendorSubmissionId }, auth, poll);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledTimes(status === 'DELIVERED' ? 3 : 2);
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: status === 'DELIVERED' ? 'SHIPMENT_CONFIRMED' : 'TRACKING_AVAILABLE',
    }));
  });

  test('replays projection and cancellation effects when cancellation committed before projection failed', async () => {
    let current = { ...shipment };
    repository.findActiveByVendorSubmission.mockImplementation(async () => current);
    repository.findById.mockImplementation(async () => current);
    repository.updateStatusIfCurrent.mockImplementation(async (_id, _oldStatus, patch) => {
      current = { ...current, ...patch };
      return current;
    });
    orderPublic.updateOrderWorkbenchItem.mockRejectedValueOnce(new Error('projection interrupted'));
    const fetch = jest.fn().mockResolvedValue({ shipmentStatus: 'CANCELLED' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    const poll = { renew: async () => true, write: mutate => mutate(null),
      remember: async update => { poll.pending = update; return true; } };
    const check = () => service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);

    await expect(check()).rejects.toThrow('projection interrupted');
    expect(current.status).toBe('CANCELLED');
    expect(vendorSubmissionPublic.cancelAfterExternalCancellation).not.toHaveBeenCalled();

    await expect(check()).resolves.toMatchObject({ reason: 'NO_LONGER_ELIGIBLE' });
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledTimes(2);
    expect(vendorSubmissionPublic.cancelAfterExternalCancellation).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a replay respects the manual client lock and preserves a newer carrier and URL', async () => {
    const config = require('../../../src/config');
    const evalRedis = jest.fn().mockResolvedValue(2);
    const redis = jest.spyOn(require('../../../src/config/redis'), 'getRedisClient').mockReturnValue({ eval: evalRedis });
    const previous = config.shipment.trackingQueueEnabled;
    config.shipment.trackingQueueEnabled = true;
    let current = { ...shipment };
    repository.findById.mockImplementation(async () => current);
    repository.findByOrderItem.mockImplementation(async () => current);
    repository.findActiveByVendorSubmission.mockImplementation(async () => current);
    repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => { current = { ...current, ...patch }; return current; });
    orderPublic.transitionItemStatus.mockRejectedValueOnce(new Error('interrupted'));
    const fetch = jest.fn().mockResolvedValue({ shipmentStatus: 'SHIPPED', trackingNumber: 'SAME1234',
      carrier: 'old', trackingUrl: 'https://old.example', raw: { secret: 'private' } });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    const poll = { renew: async () => true, write: mutate => mutate(null),
      remember: async update => { poll.pending = update; return true; } };
    const check = () => service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);
    try {
      await expect(check()).rejects.toThrow('interrupted');
      expect(poll.pending).not.toHaveProperty('raw');
      current = { ...current, carrier: 'new', trackingUrl: 'https://new.example' };
      evalRedis.mockResolvedValueOnce(0);
      await expect(check()).rejects.toMatchObject({ trackingBusy: true });
      expect((await check()).reason).toBe('NO_LONGER_ELIGIBLE');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledTimes(1);
      expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
        metadata: { carrier: 'new', trackingNumber: 'SAME1234' },
      }));
    } finally {
      redis.mockRestore();
      config.shipment.trackingQueueEnabled = previous;
    }
  });

  test('manual refresh can advance marketplace-ready SHIPPED to DELIVERED in queued mode', async () => {
    const config = require('../../../src/config');
    const mock = jest.spyOn(require('../../../src/config/redis'), 'getRedisClient').mockReturnValue({
      eval: jest.fn().mockResolvedValue(2),
    });
    const previous = config.shipment.trackingQueueEnabled;
    config.shipment.trackingQueueEnabled = true;
    const ready = { ...shipment, status: 'SHIPPED', carrier: 'USPS', trackingNumber: 'ready', shippedAt: new Date() };
    repository.findById.mockResolvedValue(ready);
    repository.findByOrderItem.mockResolvedValue(ready);
    repository.findActiveByVendorSubmission.mockResolvedValue(ready);
    const fetch = jest.fn().mockResolvedValue({ shipmentStatus: 'DELIVERED', trackingNumber: 'ready', carrier: 'USPS' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    try {
      const result = await service.recheckShipment(shipmentId, { permissions: ['SHIPMENTS:WRITE'] });
      expect(result.shipment.status).toBe('DELIVERED');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
      config.shipment.trackingQueueEnabled = previous;
    }
  });

  test('worker drops a stale vendor response before mutating a shipment', async () => {
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, {
      renew: jest.fn().mockResolvedValue(false),
    });
    expect(result.reason).toBe('LEASE_LOST');
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test.each(['batch', 'worker'])('the %s polls a replacement when the older shipment is cancelled', async mode => {
    const oldShipment = { ...shipment, vendorSubmissionId: '660000000000000000130019', status: 'CANCELLED' };
    repository.findByOrderItem.mockResolvedValue(oldShipment);
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([submittedSubmission]);
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    const poll = { renew: async () => true, remember: async () => true, write: mutate => mutate(null) };

    const result = mode === 'batch'
      ? (await service.recheckSubmittedVendorTracking({}, { system: true })).items[0]
      : await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject(mode === 'batch' ? { status: 'APPLIED' } : { applied: true });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ vendorSubmissionId }), ...(mode === 'worker' ? [null] : []));
    expect(repository.findByOrderItem).not.toHaveBeenCalled();
  });

  test.each(['batch', 'worker'])('the %s cannot persist tracking if cancellation wins after the vendor call', async mode => {
    vendorSubmissionPublic.guardSubmittedTrackingWrite.mockResolvedValue(false);
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([submittedSubmission]);
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    const poll = { renew: async () => true, remember: async () => true, write: mutate => mutate({}) };

    const result = mode === 'batch'
      ? (await service.recheckSubmittedVendorTracking({}, { system: true })).items[0]
      : await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reason: 'NO_LONGER_ELIGIBLE' });
    expect(vendorSubmissionPublic.guardSubmittedTrackingWrite).toHaveBeenCalledWith(
      vendorSubmissionId, expect.objectContaining({ provider: 'MERCHIZE' }), mode === 'worker' ? {} : undefined,
    );
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
  });

  test.each(['batch', 'worker', 'manual'])('the %s skips an order cancelled after tracking discovery', async mode => {
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([submittedSubmission]);
    orderPublic.findById.mockResolvedValue({ _id: orderId, status: 'CANCELLED' });
    const poll = { renew: async () => true, remember: async () => true, write: mutate => mutate(null) };
    const result = mode === 'batch'
      ? (await service.recheckSubmittedVendorTracking({}, { system: true })).items[0]
      : await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, mode === 'worker' ? poll : null);

    expect(result.reason).toBe('NO_LONGER_ELIGIBLE');
    expect(getTrackingAdapter().fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
  });

  test('discards tracking if only the order was cancelled while the vendor request was in flight', async () => {
    orderPublic.findById.mockResolvedValueOnce({ _id: orderId, status: 'PROCESSING' })
      .mockResolvedValue({ _id: orderId, status: 'CANCELLED' });
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true });
    expect(getTrackingAdapter().fetchTrackingByExternalOrderId).toHaveBeenCalledTimes(1);
    expect(result.reason).toBe('NO_LONGER_ELIGIBLE');
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
  });

  test('worker skips a tracked shipment without carrier, dispatch or marketplace confirmation', async () => {
    orderPublic.findById.mockResolvedValue({ _id: orderId, status: 'SHIPPED' });
    const row = { ...shipment, status: 'SHIPPED', trackingNumber: '9214490123456700000018' };
    repository.findActiveByVendorSubmission.mockResolvedValue(row);
    const fetch = getTrackingAdapter().fetchTrackingByExternalOrderId;
    fetch.mockResolvedValue({ trackingNumber: '', vendorStatus: 'PENDING' });
    const poll = { renew: async () => true, remember: async () => true, write: mutate => mutate(null) };
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);
    expect(result.reason).toBe('NO_LONGER_ELIGIBLE');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('worker checks the vendor instead of treating an imported label as vendor confirmation', async () => {
    const row = { ...shipment, provider: 'MERCHIZE', trackingNumber: '9214490123456700000018', awaitingVendorTracking: true };
    repository.findActiveByVendorSubmission.mockResolvedValue(row);
    const fetch = jest.fn().mockResolvedValue({ trackingNumber: '', vendorStatus: 'PENDING' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId: fetch });
    const poll = { renew: async () => true, remember: async () => true, write: mutate => mutate(null) };
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(false);
    expect(repository.reconcileVendorTracking).not.toHaveBeenCalled();
  });

  test.each([
    ['MERCHIZE', undefined],
    ['TWINKLPRINT', 'Priority'],
  ])('worker ships a saved %s label locally without another vendor call', async (provider, vendorShipMethod) => {
    vendorSubmissionPublic.getById.mockResolvedValue({ ...submittedSubmission, provider });
    const row = { ...shipment, provider, vendorShipMethod, trackingNumber: '9214490123456700000018' };
    repository.findActiveByVendorSubmission.mockResolvedValue(row);
    repository.findById.mockResolvedValue(row);
    const poll = { renew: async () => true, remember: jest.fn().mockResolvedValue(true), write: mutate => mutate(null) };
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, poll);
    expect(result.shipment).toMatchObject({ status: 'SHIPPED', carrier: 'USPS' });
    expect(poll.remember).toHaveBeenCalledWith(expect.objectContaining({
      carrier: 'USPS', vendorShipMethod: 'USPS Ground Advantage',
    }));
    expect(service.shouldSkipShipment(result.shipment)).toBe(true);
    expect(getTrackingAdapter().fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
  });

  test.each(require('../../../src/modules/shipment/constants/shipment.constants').SUPPORTED_TRACKING_PROVIDERS)(
    '%s ships valid tracking once, parsing carrier, method and label date without dispatch evidence', async provider => {
      const row = { ...shipment, provider };
      repository.findActiveByVendorSubmission.mockResolvedValue(row);
      repository.findById.mockResolvedValue(row);
      const result = await service.applyTrackingUpdate(vendorSubmissionId, {
        provider, trackingNumber: '9214490123456700000018', vendorShipDate: '2025-12-10', vendorShipMethod: 'Standard',
      }, { system: true });
      expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
        status: 'SHIPPED', carrier: 'USPS', vendorShipMethod: 'USPS Ground Advantage',
        shippedAt: new Date('2025-12-10'), reportedShippedAt: null, observedDispatchedAt: null,
      }));
      expect(service.shouldSkipShipment(result.shipment)).toBe(true);
    });

  test('stores the USPS barcode service when TwinklPrint reports its Priority package', async () => {
    const row = { ...shipment, provider: 'TWINKLPRINT' };
    repository.findActiveByVendorSubmission.mockResolvedValue(row);
    repository.findById.mockResolvedValue(row);
    await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: row.provider, carrier: 'USPS', trackingNumber: '9214490123456700000018', vendorShipMethod: 'Priority',
    }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      carrier: 'USPS', vendorShipMethod: 'USPS Ground Advantage', reportedShippedAt: null,
    }));
  });

  test('actual shipment date takes priority over label and SLA even on the first check', async () => {
    const actual = new Date('2025-12-12T10:00:00Z');
    await service.updateTracking(shipmentId, {
      carrier: 'USPS', trackingNumber: '9214490123456700000018', vendorShipDate: '2025-12-10',
      reportedShippedAt: actual, shippedAt: '2025-12-08',
    }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId,
      expect.objectContaining({ shippedAt: actual, reportedShippedAt: actual }));
  });

  test('falls back to the Pacific day for a valid label without any date or SLA', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-16T03:00:00Z'));
    try {
      const result = await service.updateTracking(shipmentId, {
        carrier: 'GKE_LOGISTICS', trackingNumber: 'UUS6C41260683407764',
      }, { system: true });
      expect(result).toMatchObject({
        status: 'SHIPPED', carrier: 'UniUni', shippedAt: new Date('2026-12-15T23:59:59.999Z'),
      });
      expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId,
        expect.objectContaining({ vendorShipMethod: 'UniUni Standard' }));
    } finally { jest.useRealTimers(); }
  });

  test('worker skips a completed shipment before an outbound request', async () => {
    repository.findActiveByVendorSubmission.mockResolvedValue({ status: 'DELIVERED' });
    const result = await service.recheckVendorTracking({ vendorSubmissionId }, { system: true }, {});
    expect(result.reason).toBe('NO_LONGER_ELIGIBLE');
    expect(getTrackingAdapter().fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
  });

  test('rejects rematch if tracking was attached to its shipment before cancellation', async () => {
    const session = {};
    repository.findActiveByVendorSubmission.mockResolvedValue({ ...shipment, trackingNumber: 'SHIP-ALREADY' });

    await expect(service.cancelUntrackedForVendorRematch(vendorSubmissionId, 'Vendor declined', { system: true }, session))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(repository.findActiveByVendorSubmission).toHaveBeenCalledWith(vendorSubmissionId, session);
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
  });

  test('creates tracking pending shipment from submitted vendor submission', async () => {
    const result = await service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId,
      provider: 'MERCHIZE',
      externalOrderId: '112-1234567-1234567',
      vendorExternalOrderId: '112-7237034-7096265',
      status: 'TRACKING_PENDING',
    }));
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'TRACKING_PENDING', {
      source: 'SHIPMENT',
    });
    expect(result).toMatchObject({ id: shipmentId, status: 'TRACKING_PENDING' });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'SHIPMENT_CREATED',
      actorType: 'ACCOUNT',
      actorAccountId: actorId,
      metadata: expect.objectContaining({ vendorSubmissionId, provider: null }),
    }), {});
  });

  test('persists legacy MangoTee tracking identity when creating the shipment', async () => {
    vendorSubmissionPublic.getById.mockResolvedValueOnce({
      ...submittedSubmission,
      provider: null,
      vendorExternalOrderId: null,
      payloadSnapshot: {
        orderItem: { externalOrderId: '111-7258289-0765048' },
        vendorProduct: { vendor: { id: vendorId, code: 'MANGOTEE' } },
      },
    });

    await service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'MANGOTEE',
      vendorExternalOrderId: '111-7258289-0765048',
    }));
  });

  test('records shipment tracking updates as account-scoped events without tracking data', async () => {
    await service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '940011189922385',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'ACCOUNT',
      actorAccountId: actorId,
      action: 'SHIPMENT_TRACKING_UPDATED',
      entityType: 'SHIPMENT',
      entityId: shipmentId,
      scopeType: 'SHOP',
      scopeId: shopId,
      source: 'HTTP',
    }), {});
    expect(JSON.stringify(auditPublic.record.mock.calls[0][0])).not.toContain('940011189922385');
  });

  test('create from non-submitted vendor submission returns conflict', async () => {
    vendorSubmissionPublic.getById.mockResolvedValueOnce({ ...submittedSubmission, status: 'READY' });

    await expect(service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('recheck uses only the persisted vendor identity and scoped credential', async () => {
    const adapter = getTrackingAdapter();

    await service.recheckVendorTracking({ vendorSubmissionId }, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(vendorPublic.getVendorIntegrationCredential)
      .toHaveBeenCalledWith(vendorId, 'MERCHIZE');
    expect(adapter.fetchTrackingByExternalOrderId).toHaveBeenCalledWith(
      '112-7237034-7096265',
      expect.objectContaining({
        credential: { baseUrl: 'https://vendor.test', accessToken: 'vendor-token' },
      }),
    );
  });

  test('recheck rejects caller identity mismatch before vendor request', async () => {
    await expect(service.recheckVendorTracking({
      vendorSubmissionId,
      provider: 'PRINTWAY',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(getTrackingAdapter).not.toHaveBeenCalled();
  });

  test('repeated tracking-pending create repairs the order item transition', async () => {
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shipment);

    const result = await service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(repository.create).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'TRACKING_PENDING', {
      source: 'SHIPMENT',
    });
    expect(result).toMatchObject({ id: shipmentId });
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('keeps a created shipment when its best-effort audit write fails', async () => {
    auditPublic.record.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).resolves.toMatchObject({ id: shipmentId, status: 'TRACKING_PENDING' });

    expect(repository.create).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('shipment_audit_write_failed', expect.objectContaining({
      action: 'SHIPMENT_CREATED',
      entityId: shipmentId,
    }));
  });

  test('returns the duplicate shipment after a unique-index create race', async () => {
    repository.create.mockRejectedValueOnce({ code: 11000 });
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(null).mockResolvedValueOnce(shipment);

    await expect(service.createFromVendorSubmission(vendorSubmissionId, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).resolves.toMatchObject({ id: shipmentId });
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'TRACKING_PENDING', {
      source: 'SHIPMENT',
    });
  });

  test('scoped user cannot access another shop shipment', async () => {
    authPublic.canAccessScope.mockReturnValueOnce(false);

    await expect(service.getShipment(shipmentId, { permissions: [], scopes: [] }))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test('listShipments applies scoped shop ids before querying repository', async () => {
    repository.list.mockResolvedValueOnce({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
    });

    await service.listShipments({ page: 1, limit: 20 }, {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['SHIPMENTS:READ'],
      }],
    });

    expect(repository.list).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
      shopIds: [shopId],
    });
  });

  test('tracking update marks shipment shipped and transitions order item', async () => {
    const result = await service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '940011189922385',
      trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=940011189922385',
      note: 'Vendor tracking',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      carrier: 'USPS',
      trackingNumber: '940011189922385',
      status: 'SHIPPED',
      shippedAt: expect.any(Date),
    }));
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'SHIPPED', {
      source: 'SHIPMENT',
    });
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TRACKING_AVAILABLE',
      source: 'SHIPMENT',
      idempotencyKey: expect.stringMatching(new RegExp(`^SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:`)),
      metadata: {
        carrier: 'USPS',
        trackingNumber: '940011189922385',
      },
    }));
    expect(result.status).toBe('SHIPPED');
  });

  test.each(['', 'pending', '000000000', 'invalid-number', '9214490123456700000019'])(
    'retains the saved tracking when the vendor returns %j and records the first observed dispatch', async trackingNumber => {
      let row = { ...shipment, status: 'SHIPPED', provider: 'MERCHIZE', carrier: 'USPS',
        trackingNumber: '9214490123456700000018', trackingUrl: 'https://tracking.test/same' };
      repository.findActiveByVendorSubmission.mockImplementation(async () => row);
      repository.findById.mockImplementation(async () => row);
      repository.updateTrackingIfNotDelivered.mockImplementation(async (_id, patch) => (row = { ...row, ...patch }));
      const update = { provider: row.provider, vendorShipMethod: 'USPS Ground Advantage', trackingNumber,
        rawStatus: 'In Transit', shipmentStatus: 'SHIPPED' };
      await service.applyTrackingUpdate(vendorSubmissionId, update, { system: true });
      expect(row).toMatchObject({ trackingNumber: '9214490123456700000018', carrier: 'USPS',
        vendorShipMethod: 'USPS Ground Advantage', observedDispatchedAt: expect.any(Date), reportedShippedAt: null });
      await service.applyTrackingUpdate(vendorSubmissionId, update, { system: true });
      expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledTimes(1);
    });

  test('a date recheck cannot replace the existing BurgerPrints tracking number', async () => {
    const existing = { ...shipment, provider: 'BURGERPRINTS', status: 'SHIPPED',
      trackingNumber: '9234690384072901271339', carrier: 'usps', shippedAt: new Date('2025-02-10') };
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    vendorSubmissionPublic.getById.mockResolvedValue({ ...submittedSubmission, provider: 'BURGERPRINTS',
      payloadSnapshot: { ...submittedSubmission.payloadSnapshot, fulfillQty: 1 } });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'BURGERPRINTS', status: 'CONNECTED' });
    await expect(service.recheckShipment(shipmentId, { system: true }))
      .resolves.toMatchObject({ applied: false, reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('records a service arriving later and clears it when tracking changes', async () => {
    const existing = { ...shipment, status: 'SHIPPED', provider: 'PRINTWAY', carrier: 'FedEx',
      trackingNumber: 'TRACK1234', trackingUrl: 'https://example.com/track', shippedAt: new Date('2025-12-08') };
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.findById.mockResolvedValue(existing);
    await service.applyTrackingUpdate(vendorSubmissionId, {
      provider: 'PRINTWAY', trackingNumber: 'TRACK1234', vendorShipMethod: 'FedEx Ground',
    }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId,
      expect.objectContaining({ carrier: 'FedEx', vendorShipMethod: 'FedEx Ground', trackingUrl: existing.trackingUrl }));
    repository.findById.mockResolvedValue({ ...existing, vendorShipMethod: 'FedEx Ground' });
    await service.updateTracking(shipmentId, { carrier: 'FedEx', trackingNumber: 'TRACK5678' }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenLastCalledWith(shipmentId,
      expect.objectContaining({ vendorShipMethod: null }));
  });

  test.each([
    ['new label', false, '2025-12-09', '2025-12-09'],
    ['unchanged pending label', true, null, '2025-12-08'],
  ])('TwinklPrint uses the label or shared ship date for %s without asserting dispatch', async (_, stored, vendorShipDate, expected) => {
    const label = { provider: 'TWINKLPRINT', trackingNumber: '9214490123456700000018', vendorShipMethod: 'Standard' };
    const pending = { ...shipment, provider: label.provider, ...(stored && { ...label, carrier: label.provider }) };
    repository.findActiveByVendorSubmission.mockResolvedValue(pending);
    repository.findById.mockResolvedValue(pending);
    orderPublic.findById.mockResolvedValue({ shipByDate: '2025-12-08' });
    await service.applyTrackingUpdate(vendorSubmissionId, { ...label, rawStatus: 'InfoReceived', vendorShipDate }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      status: 'SHIPPED', shippedAt: new Date(expected), reportedShippedAt: null, observedDispatchedAt: null,
    }));
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'TRACKING_AVAILABLE' }));
  });

  test.each(['9214490123456700000019', '', '00000000', 'unassigned'])(
    'requires valid incoming tracking %j before estimating a ship date', async trackingNumber => {
      const pending = { ...shipment, provider: 'TWINKLPRINT' };
      repository.findActiveByVendorSubmission.mockResolvedValue(pending);
      repository.findById.mockResolvedValue(pending);
      await service.applyTrackingUpdate(vendorSubmissionId, {
        provider: pending.provider, trackingNumber,
      }, { system: true });
      expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
      expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    });

  test('stops automatic TwinklPrint checks but accepts a later reported dispatch time', async () => {
    const pending = { ...shipment, provider: 'TWINKLPRINT' };
    const label = { provider: pending.provider, trackingNumber: '9214490123456700000018', vendorShipMethod: 'Standard' };
    const legacy = { ...pending, ...label, carrier: pending.provider, status: 'SHIPPED', shippedAt: new Date('2025-12-09') };
    expect(service.shouldSkipShipment(legacy)).toBe(true);
    expect(service.shouldSkipShipment({ ...legacy, marketplaceConfirmationStatus: 'CONFIRMED' })).toBe(true);
    repository.findActiveByVendorSubmission.mockResolvedValue(legacy);
    repository.findById.mockResolvedValue(legacy);
    const reportedShippedAt = new Date('2025-12-10T10:00:00Z');
    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      ...label, shipmentStatus: 'SHIPPED', reportedShippedAt,
    }, { system: true });
    expect(result.shipment).toMatchObject({ shippedAt: reportedShippedAt, reportedShippedAt });
    expect(service.shouldSkipShipment(result.shipment)).toBe(true);
  });

  test('backfills a matching BurgerPrints label without recording an actual handoff', async () => {
    const existing = { ...shipment, status: 'SHIPPED', provider: 'BURGERPRINTS', carrier: 'usps',
      trackingNumber: '9235990374015300614928', trackingUrl: null, shippedAt: new Date('2025-12-08') };
    repository.findActiveByVendorSubmission.mockResolvedValue(existing);
    repository.findById.mockResolvedValue(existing);
    const vendorShipDate = '2025-12-06T13:43:03.000Z';
    repository.updateVendorShipDateIfCurrent.mockResolvedValue({ ...existing, vendorShipDate, shippedAt: new Date(vendorShipDate) });
    await service.applyTrackingUpdate(vendorSubmissionId, { provider: 'BURGERPRINTS',
      trackingNumber: existing.trackingNumber, carrier: existing.carrier, vendorShipDate }, { system: true });
    expect(repository.updateVendorShipDateIfCurrent).toHaveBeenCalledWith(existing, vendorShipDate, new Date(vendorShipDate));
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('BurgerPrints stops polling and accepts an explicit correction to a legacy SLA', async () => {
    const existing = { ...shipment, provider: 'BURGERPRINTS', status: 'SHIPPED',
      trackingNumber: '9234690384072901271339', carrier: 'usps', shippedAt: new Date('2025-02-10') };
    repository.findById.mockResolvedValue(existing);
    expect(service.shouldSkipShipment(existing)).toBe(true);
    const reportedShippedAt = new Date('2025-02-09T18:00:00Z');
    await service.updateTracking(shipmentId, { ...existing, reportedShippedAt }, { system: true });
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId,
      expect.objectContaining({ shippedAt: reportedShippedAt, reportedShippedAt }));
  });

  test('tracking update resolves safe shippedAt from order SLA shipByDate when vendor provides no date', async () => {
    const pastSlaDate = new Date('2026-11-10T12:00:00.000Z');
    if (typeof orderPublic.findById === 'function') {
      orderPublic.findById.mockResolvedValueOnce({
        _id: orderId,
        orderedAt: new Date('2026-11-08T10:00:00.000Z'),
        shipByDate: pastSlaDate,
      });
    }

    await service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '940011189922385',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      carrier: 'USPS',
      trackingNumber: '940011189922385',
      shippedAt: pastSlaDate,
    }));
  });

  test('tracking update requires carrier and tracking number', async () => {
    await expect(service.updateTracking(shipmentId, {
      carrier: '',
      trackingNumber: ' ',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  test('rejects a stale item before changing shipment tracking', async () => {
    const cancelled = { ...item, status: 'CANCELLED' };
    orderPublic.findItemById.mockResolvedValueOnce(cancelled);
    orderPublic.canTransitionItemStatus.mockReturnValueOnce(false);
    await expect(service.updateTracking(shipmentId, {
      carrier: 'USPS', trackingNumber: '940011189999',
    }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(orderPublic.canTransitionItemStatus).toHaveBeenCalledWith('CANCELLED', 'SHIPPED', { source: 'SHIPMENT' }, cancelled);
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
  });

  test('does not overwrite a delivered shipment when conditional tracking update loses a race', async () => {
    const deliveredShipment = {
      ...shipment,
      status: 'DELIVERED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    };
    repository.findById
      .mockResolvedValueOnce(shipment)
      .mockResolvedValueOnce(deliveredShipment);
    repository.updateTrackingIfNotDelivered.mockResolvedValueOnce(null);

    await expect(service.updateTracking(shipmentId, {
      carrier: 'UPS',
      trackingNumber: '1Z999AA10123456784',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.findById).toHaveBeenCalledTimes(2);
  });

  test('returns delivered tracking when conditional tracking update loses a race with the same tracking', async () => {
    const deliveredShipment = {
      ...shipment,
      status: 'DELIVERED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    };
    repository.findById
      .mockResolvedValueOnce(shipment)
      .mockResolvedValueOnce(deliveredShipment);
    repository.updateTrackingIfNotDelivered.mockResolvedValueOnce(null);

    await expect(service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).resolves.toMatchObject({
      id: shipmentId,
      status: 'DELIVERED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    });
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'SHIPPED', {
      source: 'SHIPMENT',
    });
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TRACKING_AVAILABLE',
      idempotencyKey: expect.stringMatching(new RegExp(`^SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:`)),
    }));
  });

  test('delivered status sets deliveredAt and marks parent order delivered', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });

    const result = await service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED', expect.objectContaining({
      status: 'DELIVERED',
      deliveredAt: expect.any(Date),
    }));
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalledWith(orderItemId, 'DELIVERED', expect.anything());
    expect(orderPublic.markOrderDelivered).toHaveBeenCalledWith(orderId, expect.any(Date), {
      source: 'SHIPMENT',
    });
    expect(orderPublic.updateOrderWorkbenchItem).toHaveBeenCalledWith(
      orderId,
      orderItemId,
      { tracking: expect.objectContaining({ status: 'DELIVERED' }) },
      { source: 'SHIPMENT' },
    );
    expect(result.status).toBe('DELIVERED');
  });

  test('records only non-content status reason metadata', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });

    await service.updateStatus(shipmentId, { status: 'EXCEPTION', note: 'Carrier exception' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'SHIPMENT_STATUS_UPDATED',
      changes: expect.objectContaining({ reasonProvided: true }),
    }), {});
  });

  test('keeps a shipment note in domain state but excludes credential, PII, and tracking sentinels from audit', async () => {
    const note = 'token=shipment_secret_SENTINEL buyer=shipment.person@example.test tracking=TRACK-SHIP-6655';
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });

    await service.updateStatus(shipmentId, { status: 'EXCEPTION', note }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED', expect.objectContaining({ note }));
    const auditPayload = JSON.stringify(auditPublic.record.mock.calls[0][0]);
    expect(auditPayload).not.toContain('shipment_secret_SENTINEL');
    expect(auditPayload).not.toContain('shipment.person@example.test');
    expect(auditPayload).not.toContain('TRACK-SHIP-6655');
  });

  test('distinguishes same-millisecond shipment writes and reuses the key for exact persisted replay', async () => {
    const before = { ...shipment, status: 'SHIPPED' };
    const updatedAt = new Date('2026-07-29T04:00:00.000Z');
    repository.findById.mockResolvedValue(before);
    repository.updateStatusIfCurrent
      .mockResolvedValueOnce({ ...shipment, status: 'EXCEPTION', updatedAt, __v: 6 })
      .mockResolvedValueOnce({ ...shipment, status: 'EXCEPTION', updatedAt, __v: 7 })
      .mockResolvedValueOnce({ ...shipment, status: 'EXCEPTION', updatedAt, __v: 7 });

    await service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'], worker: true,
    });
    await service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'], worker: true,
    });
    await service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'], worker: true,
    });

    const keys = auditPublic.record.mock.calls.map(([event]) => event.deduplicationKey);
    expect(keys).toHaveLength(3);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe(keys[2]);
  });

  test('delivered status marks parent order delivered when every item shipment is delivered', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    const otherOrderItemId = '660000000000000000130007';
    orderPublic.listItemsByOrder.mockResolvedValueOnce([
      { _id: orderItemId, status: 'SHIPPED' },
      { _id: otherOrderItemId, status: 'SHIPPED' },
    ]);
    repository.listByOrderItemIds.mockResolvedValueOnce([
      { ...shipment, orderItemId, status: 'DELIVERED' },
      { ...shipment, _id: '660000000000000000130008', orderItemId: otherOrderItemId, status: 'DELIVERED' },
    ]);

    await service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(orderPublic.markOrderDelivered).toHaveBeenCalledWith(orderId, expect.any(Date), {
      source: 'SHIPMENT',
    });
  });

  test('ignores cancelled sibling items when checking parent-order delivery', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    const cancelledItemId = '660000000000000000130007';
    orderPublic.listItemsByOrder.mockResolvedValueOnce([
      { _id: orderItemId, status: 'SHIPPED' },
      { _id: cancelledItemId, status: 'CANCELLED' },
    ]);
    repository.listByOrderItemIds.mockResolvedValueOnce([
      { ...shipment, orderItemId, status: 'DELIVERED' },
    ]);

    await service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.listByOrderItemIds).toHaveBeenCalledWith([orderItemId]);
    expect(orderPublic.markOrderDelivered).toHaveBeenCalledWith(orderId, expect.any(Date), {
      source: 'SHIPMENT',
    });
  });

  test('does not mark an order delivered while a non-cancelled sibling shipment is pending', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    const otherOrderItemId = '660000000000000000130007';
    orderPublic.listItemsByOrder.mockResolvedValueOnce([
      { _id: orderItemId, status: 'SHIPPED' },
      { _id: otherOrderItemId, status: 'SHIPPED' },
    ]);
    repository.listByOrderItemIds.mockResolvedValueOnce([
      { ...shipment, orderItemId, status: 'DELIVERED' },
      { ...shipment, _id: '660000000000000000130008', orderItemId: otherOrderItemId, status: 'TRACKING_PENDING' },
    ]);

    await service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(orderPublic.markOrderDelivered).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalledWith(orderItemId, 'DELIVERED', expect.anything());
  });

  test('rejects direct delivery from tracking pending', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'TRACKING_PENDING' });

    await expect(service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
  });

  test('replaying the same tracking on a delivered shipment repairs order side effects', async () => {
    const deliveredShipment = {
      ...shipment,
      status: 'DELIVERED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    };
    repository.findById.mockResolvedValueOnce(deliveredShipment);

    const result = await service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(result).toMatchObject({ id: shipmentId, status: 'DELIVERED' });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'SHIPPED', {
      source: 'SHIPMENT',
    });
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TRACKING_AVAILABLE',
      idempotencyKey: expect.stringMatching(new RegExp(`^SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:`)),
    }));
  });

  test('rejects changed tracking on a delivered shipment', async () => {
    repository.findById.mockResolvedValueOnce({
      ...shipment,
      status: 'DELIVERED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    });

    await expect(service.updateTracking(shipmentId, {
      carrier: 'UPS',
      trackingNumber: '1Z999AA10123456784',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('does not change a tracking-pending shipment when carrier or tracking is incomplete', async () => {
    await expect(service.updateTracking(shipmentId, {
      carrier: 'USPS',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
  });

  test('replaying the same shipped tracking repairs side effects without a tracking write', async () => {
    repository.findById.mockResolvedValueOnce({
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    });

    await service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'SHIPPED', {
      source: 'SHIPMENT',
    });
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TRACKING_AVAILABLE',
      idempotencyKey: expect.stringMatching(new RegExp(`^SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:`)),
    }));
  });

  test('replaying delivered status is a no-op', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'DELIVERED' });

    const result = await service.updateStatus(shipmentId, { status: 'DELIVERED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(result).toMatchObject({ id: shipmentId, status: 'DELIVERED' });
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('rejects direct exception from tracking pending', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'TRACKING_PENDING' });

    await expect(service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
  });

  test('transitions shipped shipment to returned and appends one returned timeline event', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });

    const result = await service.updateStatus(shipmentId, { status: 'RETURNED' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(result.status).toBe('RETURNED');
    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED', expect.objectContaining({
      status: 'RETURNED',
    }));
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'SHIPMENT_RETURNED',
      idempotencyKey: `SHIPMENT_STATUS:${shipmentId}:RETURNED`,
    }));
  });

  test('transitions shipped shipment to exception and appends one exception timeline event', async () => {
    const updatedAt = new Date('2026-07-28T07:00:00.000Z');
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    repository.updateStatusIfCurrent.mockImplementationOnce(async (_id, _currentStatus, patch) => ({
      ...shipment,
      ...patch,
      updatedAt,
    }));

    const result = await service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(result.status).toBe('EXCEPTION');
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'SHIPMENT_EXCEPTION',
      idempotencyKey: `SHIPMENT_STATUS:${shipmentId}:EXCEPTION`,
    }));
    expect(notificationPublic.notify).toHaveBeenCalledWith({
      recipientAccountId: assignedStaffId,
      type: 'SHIPMENT_EXCEPTION',
      title: 'Shipment exception',
      message: 'A shipment for your order has an exception and needs attention.',
      relatedResource: { type: 'shipment', id: shipmentId },
      deduplicationKey: `SHIPMENT_EXCEPTION:${shipmentId}:${assignedStaffId}:${updatedAt.toISOString()}`,
    });
  });

  test('replaying shipment exception does not notify again', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'EXCEPTION' });

    await expect(service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
    })).resolves.toMatchObject({ status: 'EXCEPTION' });

    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  test('notifies every distinct assigned staff member once', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    orderPublic.findById.mockResolvedValueOnce({ _id: orderId, assignedStaffIds: [assignedStaffId, actorId, assignedStaffId] });
    await service.updateStatus(shipmentId, { status: 'EXCEPTION' }, { permissions: ['SHIPMENTS:WRITE'] });
    expect(notificationPublic.notify).toHaveBeenCalledTimes(2);
    expect(notificationPublic.notify.mock.calls.map(([payload]) => payload.recipientAccountId)).toEqual([assignedStaffId, actorId]);
  });

  test('skips shipment exception notification when the order has no assignee', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    orderPublic.findById.mockResolvedValueOnce({ _id: orderId, assignedStaffIds: [] });

    await expect(service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
    })).resolves.toMatchObject({ status: 'EXCEPTION' });

    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  test('keeps shipment exception persisted when owner lookup fails', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    orderPublic.findById.mockRejectedValueOnce(Object.assign(new Error('order unavailable'), { code: 'ORDER_UNAVAILABLE' }));

    await expect(service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
    })).resolves.toMatchObject({ status: 'EXCEPTION' });

    expect(logger.warn).toHaveBeenCalledWith('shipment_notification_failed', {
      shipmentId,
      errorCode: 'ORDER_UNAVAILABLE',
    });
  });

  test('keeps shipment exception persisted when notification delivery fails', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    notificationPublic.notify.mockResolvedValueOnce({ delivered: false, errorCode: 'INTERNAL_SERVER_ERROR' });

    await expect(service.updateStatus(shipmentId, { status: 'EXCEPTION' }, {
      permissions: ['SHIPMENTS:WRITE'],
    })).resolves.toMatchObject({ status: 'EXCEPTION' });
  });

  test('does not mutate returned shipment tracking and accepts same returned status', async () => {
    const returnedShipment = {
      ...shipment,
      status: 'RETURNED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    };
    repository.findById.mockResolvedValue(returnedShipment);

    await expect(service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    }, { permissions: ['SHIPMENTS:WRITE'] })).resolves.toMatchObject({
      id: shipmentId,
      status: 'RETURNED',
    });
    await expect(service.updateStatus(shipmentId, { status: 'RETURNED' }, {
      permissions: ['SHIPMENTS:WRITE'],
    })).resolves.toMatchObject({ id: shipmentId, status: 'RETURNED' });

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
  });

  test('does not reopen a cancelled shipment with tracking', async () => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'CANCELLED' });

    await expect(service.updateTracking(shipmentId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    });

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('reports a skipped update for a cancelled shipment', async () => {
    repository.findActiveByVendorSubmission.mockResolvedValueOnce({ ...shipment, status: 'CANCELLED' });
    await expect(service.applyTrackingUpdate(vendorSubmissionId, { carrier: 'USPS', trackingNumber: '9214490411375403131206' }, {})).resolves.toMatchObject({
      applied: false, reason: 'SHIPMENT_CANCELLED', shipment: { id: shipmentId, status: 'CANCELLED' },
    });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('rejects manual recheck for a cancelled shipment without reopening it', async () => {
    const cancelledShipment = { ...shipment, status: 'CANCELLED' };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(cancelledShipment);
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        carrier: 'USPS',
        trackingNumber: '9214490411375403131206',
        vendorStatus: 'shipped',
      }),
    });

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).rejects.toThrow('Shipment is cancelled; tracking was not updated');

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test.each(['DELIVERED', 'RETURNED'])('acknowledges a late vendor cancellation for terminal %s shipment', async (status) => {
    repository.findActiveByVendorSubmission.mockResolvedValueOnce({ ...shipment, status });
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        carrier: 'USPS',
        trackingNumber: '9214490411375403131206',
        vendorStatus: 'cancelled',
      }),
    });

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).resolves.toMatchObject({
      applied: false, reason: `SHIPMENT_${status}`,
      shipment: { id: shipmentId, status },
    });

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
  });

  test('applies returned canonical vendor tracking status after tracking update', async () => {
    repository.findById
      .mockResolvedValueOnce(shipment)
      .mockResolvedValueOnce({ ...shipment, status: 'SHIPPED' });
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        carrier: 'USPS',
        trackingNumber: '9214490411375403131206',
        vendorStatus: 'return_to_sender',
      }),
    });

    const result = await service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED', expect.objectContaining({
      status: 'RETURNED',
    }));
    expect(result.shipment.status).toBe('RETURNED');
  });

  test.each(['EXCEPTION', 'RETURNED', 'CANCELLED'])('rejects terminal delivery transition to %s', async (status) => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status: 'DELIVERED' });

    await expect(service.updateStatus(shipmentId, { status }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT_ERROR' });
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
  });

  test.each(['TRACKING_PENDING', 'SHIPPED', 'DELIVERED'])('local cancellation stops %s shipment without claiming remote cancellation', async (status) => {
    repository.findById.mockResolvedValueOnce({ ...shipment, status });
    repository.updateStatusIfCurrent.mockResolvedValueOnce({ ...shipment, status: 'CANCELLED' });
    const result = await service.updateStatus(shipmentId, { status: 'CANCELLED', note: 'Local cancellation' }, {
      system: true, localOrderCancellation: true,
    });
    expect(result.status).toBe('CANCELLED');
    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, status, expect.objectContaining({ status: 'CANCELLED' }));
    expect(vendorSubmissionPublic.cancelAfterExternalCancellation).not.toHaveBeenCalled();
    expect(getTrackingAdapter).not.toHaveBeenCalled();
  });

  test('summarizes shipped shipments by order item ids in one repository call', async () => {
    const result = await service.summarizeShippedByOrderItemIds([
      orderItemId,
      orderItemId,
    ]);

    expect(repository.summarizeShippedByOrderItemIds).toHaveBeenCalledWith([orderItemId]);
    expect(result).toEqual({ [orderItemId]: 1 });
  });

  test('rejects a scoped tracking probe without a submission before vendor fetch', async () => {
    const adapter = getTrackingAdapter.mock.results[0]?.value || {
      fetchTrackingByExternalOrderId: jest.fn(),
    };
    getTrackingAdapter.mockReturnValue(adapter);

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
    }, {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['SHIPMENTS:WRITE'],
      }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
    expect(adapter.fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
  });

  test('authorizes a submitted tracking probe before vendor fetch', async () => {
    const adapter = { fetchTrackingByExternalOrderId: jest.fn() };
    getTrackingAdapter.mockReturnValue(adapter);
    authPublic.canAccessScope.mockReturnValueOnce(false);

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, {
      permissions: [],
      scopes: [],
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
    expect(vendorSubmissionPublic.getById).toHaveBeenCalledWith(vendorSubmissionId, undefined, { forTracking: true });
    expect(adapter.fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
  });

  test('vendor tracking recheck without submission is rejected before vendor fetch', async () => {
    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      dateFrom: '2026-06-01T00:00:00.000Z',
      dateTo: '2026-07-17T23:59:59.999Z',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(getTrackingAdapter).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateById).not.toHaveBeenCalled();
  });

  test('vendor tracking recheck with submitted submission creates shipment and updates tracking', async () => {
    const result = await service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorSubmissionId,
      status: 'TRACKING_PENDING',
    }));
    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      carrier: 'USPS',
      trackingNumber: '9214490411375403131206',
      status: 'SHIPPED',
    }));
    expect(result).toMatchObject({
      applied: true,
      shipment: {
        id: shipmentId,
        status: 'SHIPPED',
        trackingNumber: '9214490411375403131206',
      },
    });
  });

  test('keeps a submitted shipment tracking pending when the vendor has no tracking yet', async () => {
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        externalOrderId: '112-7237034-7096265',
        carrier: null,
        trackingNumber: null,
        trackingUrl: null,
        vendorStatus: 'PROCESSING',
        rawStatus: 'processing',
      }),
    });

    const result = await service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      vendorSubmissionId,
      status: 'TRACKING_PENDING',
    }));
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).toHaveBeenCalledWith(orderItemId, 'TRACKING_PENDING', {
      source: 'SHIPMENT',
    });
    expect(result).toMatchObject({
      applied: false,
      reason: 'TRACKING_NOT_FOUND',
      shipment: { id: shipmentId, status: 'TRACKING_PENDING' },
    });
  });

  test('applies returned recheck status without new tracking only to an existing shipped shipment', async () => {
    const shippedShipment = {
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9214490411375403131206',
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shippedShipment);
    repository.findById.mockResolvedValueOnce(shippedShipment);
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        vendorStatus: 'return_to_sender',
        trackingNumber: null,
      }),
    });

    const result = await service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(shipmentId, 'SHIPPED', expect.objectContaining({
      status: 'RETURNED',
    }));
    expect(result).toMatchObject({ applied: true, shipment: { status: 'RETURNED' } });
  });

  test('applies a returned recheck from an exception shipment without replacing its tracking', async () => {
    const exceptionShipment = {
      ...shipment,
      status: 'EXCEPTION',
      carrier: 'USPS',
      trackingNumber: '9214490411375403131206',
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(exceptionShipment);
    repository.findById.mockResolvedValueOnce(exceptionShipment);
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        carrier: 'UPS',
        trackingNumber: '1Z999AA10123456784',
        vendorStatus: 'return_to_sender',
      }),
    });

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).resolves.toMatchObject({
      applied: true,
      shipment: { status: 'RETURNED' },
    });

    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('treats a no-tracking returned recheck as idempotent after return', async () => {
    const returnedShipment = { ...shipment, status: 'RETURNED' };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(returnedShipment);
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        provider: 'MERCHIZE',
        vendorStatus: 'return_to_sender',
        trackingNumber: null,
      }),
    });

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).resolves.toMatchObject({
      applied: false, reason: 'TRACKING_UNCHANGED',
      shipment: { status: 'RETURNED' },
    });

    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('updates a changed tracking number even when the vendor status remains shipped', async () => {
    const shippedShipment = {
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
      trackingUrl: 'https://tracking.test/old',
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shippedShipment);
    repository.findById.mockResolvedValueOnce(shippedShipment);
    repository.updateTrackingIfNotDelivered.mockImplementationOnce(async (_id, patch) => ({
      ...shippedShipment,
      ...patch,
    }));

    await service.applyTrackingUpdate(vendorSubmissionId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/new',
      shipmentStatus: 'SHIPPED',
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/new',
    }));
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: expect.stringMatching(new RegExp(`^SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:`)),
    }));
  });

  test('does not write shipment history when the tracking fingerprint is unchanged', async () => {
    const shippedShipment = {
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/same',
      observedDispatchedAt: new Date('2026-10-01'),
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shippedShipment);

    const result = await service.applyTrackingUpdate(vendorSubmissionId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/same',
      shipmentStatus: 'SHIPPED',
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(result).toMatchObject({ applied: false, reason: 'TRACKING_UNCHANGED', shipment: { id: shipmentId, status: 'SHIPPED' } });
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(orderPublic.appendTimelineOnce).not.toHaveBeenCalled();
  });

  test('updates a changed tracking URL even when the vendor status remains shipped', async () => {
    const shippedShipment = {
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/old',
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shippedShipment);
    repository.findById.mockResolvedValueOnce(shippedShipment);
    repository.updateTrackingIfNotDelivered.mockImplementationOnce(async (_id, patch) => ({
      ...shippedShipment,
      ...patch,
    }));

    await service.applyTrackingUpdate(vendorSubmissionId, {
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/new',
      shipmentStatus: 'SHIPPED',
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(repository.updateTrackingIfNotDelivered).toHaveBeenCalledWith(shipmentId, expect.objectContaining({
      trackingUrl: 'https://tracking.test/new',
    }));
  });

  test('creates a new timeline entry when the carrier changes with the same tracking number', async () => {
    const shippedShipment = {
      ...shipment,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/old',
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(shippedShipment);
    repository.findById.mockResolvedValueOnce(shippedShipment);
    repository.updateTrackingIfNotDelivered.mockImplementationOnce(async (_id, patch) => ({
      ...shippedShipment,
      ...patch,
    }));

    await service.applyTrackingUpdate(vendorSubmissionId, {
      carrier: 'UPS',
      trackingNumber: '9400111899223850000008',
      trackingUrl: 'https://tracking.test/old',
      shipmentStatus: 'SHIPPED',
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `SHIPMENT_TRACKING_AVAILABLE:${shipmentId}:3df3f467254ba35e60939aae9e817b42`,
    }));
  });

  test('records the last successful vendor tracking check on the shipment', async () => {
    await service.recheckVendorTracking({ vendorSubmissionId }, {
      permissions: ['SHIPMENTS:WRITE'],
      accountId: actorId,
    });

    expect(repository.touchLastCheckedAtByVendorSubmission)
      .toHaveBeenCalledWith(vendorSubmissionId, expect.any(Date));
  });

  test('does not recheck tracking when the vendor integration is missing', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce(null);

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(getTrackingAdapter).not.toHaveBeenCalled();
    expect(vendorPublic.getVendorIntegrationCredential).not.toHaveBeenCalled();
  });

  test('does not recheck tracking for a disconnected integration', async () => {
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce({
      providerKey: 'MERCHIZE', status: 'DISCONNECTED',
    });

    await expect(service.recheckVendorTracking({
      provider: 'MERCHIZE',
      externalOrderId: '112-7237034-7096265',
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId })).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(getTrackingAdapter).not.toHaveBeenCalled();
    expect(vendorPublic.getVendorIntegrationCredential).not.toHaveBeenCalled();
  });

  test('submitted vendor tracking batch applies eligible submissions and skips delivered shipments', async () => {
    const deliveredOrderItemId = '660000000000000000130010';
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([
      {
        id: vendorSubmissionId,
        provider: 'PRINTWAY',
        vendorExternalOrderId: '4095267035',
        orderItemId,
        shopId,
      },
      {
        id: '660000000000000000130009',
        provider: 'LENFUL',
        vendorExternalOrderId: '111-9039002-8646662',
        orderItemId: deliveredOrderItemId,
        shopId,
      },
      {
        id: '660000000000000000130011',
        provider: null,
        vendorExternalOrderId: null,
        orderItemId: '660000000000000000130012',
        shopId,
      },
    ]);
    vendorSubmissionPublic.getById.mockResolvedValue({
      ...submittedSubmission,
      provider: 'PRINTWAY',
      vendorExternalOrderId: '4095267035',
      payloadSnapshot: {
        vendorProduct: { vendor: { id: vendorId, providerKey: 'PRINTWAY' } },
      },
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'PRINTWAY', status: 'CONNECTED' });
    repository.findActiveByVendorSubmission.mockImplementation(async (id) => (
      id === '660000000000000000130009'
        ? { _id: '660000000000000000130013', status: 'DELIVERED', orderItemId: id }
        : null
    ));

    const result = await service.recheckSubmittedVendorTracking({ limit: 3 }, {
      system: true,
      source: 'SHIPMENT_TRACKING_RECHECK_BATCH',
      accountId: actorId,
    });

    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith({
      limit: 3,
    }, expect.objectContaining({
      system: true,
      source: 'SHIPMENT_TRACKING_RECHECK_BATCH',
    }));
    expect(result).toMatchObject({
      checked: 3,
      applied: 1,
      skipped: 2,
      failed: 0,
    });
    expect(result.items.map((row) => row.status)).toEqual(['APPLIED', 'SKIPPED', 'SKIPPED']);
  });

  test('submitted vendor tracking batch uses the marketplace order ID for LNG Group', async () => {
    const fetchTrackingByExternalOrderId = jest.fn().mockResolvedValue({
      provider: 'LNG_GROUP', carrier: 'VIETTEL_POST', trackingNumber: '9214490374008505030947', vendorStatus: 'IN_TRANSIT',
    });
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([{
      id: vendorSubmissionId,
      provider: 'LNG_GROUP',
      vendorExternalOrderId: 'cmwaifiok0001l5079uxdo0pr',
      orderItemId,
      shopId,
    }]);
    vendorSubmissionPublic.getById.mockResolvedValue({
      ...submittedSubmission,
      provider: 'LNG_GROUP',
      externalOrderId: '113-6964403-3922666',
      vendorExternalOrderId: 'cmwaifiok0001l5079uxdo0pr',
      payloadSnapshot: {
        orderItem: { externalOrderId: '113-6964403-3922666' },
        vendorProduct: { vendor: { id: vendorId, providerKey: 'LNG_GROUP' } },
      },
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: 'LNG_GROUP', status: 'CONNECTED' });
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId });

    const result = await service.recheckSubmittedVendorTracking({ provider: 'LNG_GROUP' }, { system: true });

    expect(result).toMatchObject({ checked: 1, applied: 1, failed: 0 });
    expect(fetchTrackingByExternalOrderId).toHaveBeenCalledWith('113-6964403-3922666', expect.any(Object));
  });

  test('submitted vendor tracking batch skips returned shipments', async () => {
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([{
      id: vendorSubmissionId,
      provider: 'PRINTWAY',
      vendorExternalOrderId: '4095267035',
      orderItemId,
      shopId,
    }]);
    repository.findActiveByVendorSubmission.mockResolvedValueOnce({
      _id: shipmentId,
      orderItemId,
      status: 'RETURNED',
    });

    const result = await service.recheckSubmittedVendorTracking({}, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(result).toMatchObject({ checked: 1, applied: 0, skipped: 1, failed: 0 });
    expect(result.items).toEqual([expect.objectContaining({
      status: 'SKIPPED',
      reason: 'SHIPMENT_RETURNED',
    })]);
  });

  test('submitted vendor tracking batch skips cancelled shipments without provider or update calls', async () => {
    const fetchTrackingByExternalOrderId = jest.fn();
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([{
      id: vendorSubmissionId,
      provider: 'PRINTWAY',
      vendorExternalOrderId: '4095267035',
      orderItemId,
      shopId,
    }]);
    repository.findActiveByVendorSubmission.mockResolvedValueOnce({
      _id: shipmentId,
      orderItemId,
      status: 'CANCELLED',
    });
    getTrackingAdapter.mockReturnValueOnce({ fetchTrackingByExternalOrderId });

    const result = await service.recheckSubmittedVendorTracking({}, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(result).toMatchObject({ checked: 1, applied: 0, skipped: 1, failed: 0 });
    expect(result.items).toEqual([expect.objectContaining({
      status: 'SKIPPED',
      reason: 'SHIPMENT_CANCELLED',
    })]);
    expect(fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
  });

  test('submitted vendor tracking batch skips already shipped or tracked shipments', async () => {
    const fetchTrackingByExternalOrderId = jest.fn();
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([{
      id: vendorSubmissionId,
      provider: 'PRINTWAY',
      vendorExternalOrderId: '4095267035',
      orderItemId,
      shopId,
    }]);
    repository.findActiveByVendorSubmission.mockResolvedValueOnce({
      _id: shipmentId,
      orderItemId,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
      reportedShippedAt: new Date(),
    });
    getTrackingAdapter.mockReturnValueOnce({ fetchTrackingByExternalOrderId });

    const result = await service.recheckSubmittedVendorTracking({}, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(result).toMatchObject({ checked: 1, applied: 0, skipped: 1, failed: 0 });
    expect(result.items).toEqual([expect.objectContaining({
      status: 'SKIPPED',
      reason: 'SHIPMENT_ALREADY_TRACKED',
    })]);
    expect(fetchTrackingByExternalOrderId).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
    expect(repository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('keeps processing remaining submissions after one vendor adapter failure', async () => {
    const validOrderItemId = '660000000000000000130014';
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([
      {
        id: vendorSubmissionId,
        provider: 'PRINTWAY',
        vendorExternalOrderId: '4095267035',
        orderItemId,
        shopId,
      },
      {
        id: '660000000000000000130015',
        provider: 'MERCHIZE',
        vendorExternalOrderId: 'MZ-ORDER-2',
        orderItemId: validOrderItemId,
        shopId,
      },
    ]);
    vendorSubmissionPublic.getById.mockImplementation(async (id) => ({
      ...submittedSubmission,
      id,
      orderItemId: id === vendorSubmissionId ? orderItemId : validOrderItemId,
      provider: id === vendorSubmissionId ? 'PRINTWAY' : 'MERCHIZE',
      vendorExternalOrderId: id === vendorSubmissionId ? '4095267035' : 'MZ-ORDER-2',
      payloadSnapshot: {
        vendorProduct: {
          vendor: { id: vendorId, providerKey: id === vendorSubmissionId ? 'PRINTWAY' : 'MERCHIZE' },
        },
      },
    }));
    vendorPublic.getVendorIntegrationAssignment
      .mockResolvedValueOnce({ providerKey: 'PRINTWAY', status: 'CONNECTED' })
      .mockResolvedValueOnce({ providerKey: 'MERCHIZE', status: 'CONNECTED' });
    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockRejectedValue(Object.assign(new Error('vendor down'), {
        vendorHttpStatus: 502,
      })),
    });

    const result = await service.recheckSubmittedVendorTracking({}, {
      permissions: ['SHIPMENTS:WRITE'],
    });

    expect(result).toMatchObject({
      checked: 2,
      applied: 1,
      skipped: 0,
      failed: 1,
    });
    expect(result.items.map((row) => row.status)).toEqual(['FAILED', 'APPLIED']);
  });

  test('submitted vendor tracking batch scopes submitted submissions by shop permissions', async () => {
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([]);

    await service.recheckSubmittedVendorTracking({}, {
      permissions: [],
      scopes: [{
        scopeType: 'shop',
        scopeId: shopId,
        permissions: ['SHIPMENTS:WRITE'],
      }],
    });

    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith({
      limit: 50,
      shopIds: [shopId],
    }, expect.objectContaining({
      system: true,
      source: 'SHIPMENT_TRACKING_RECHECK_BATCH',
    }));
  });

  test('vendor tracking recheck rejects unsupported provider', async () => {
    getTrackingAdapter.mockReturnValueOnce({});

    await expect(service.recheckVendorTracking({
      provider: 'ONOSPOD',
      externalOrderId: '112-7237034-7096265',
    }, { permissions: ['SHIPMENTS:WRITE'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  test.each([{}, { adjustment: { refundAmount: 100 } }])('denies another seller before vendor refund lookup (%j)', async refundReview => {
    const auth = { permissions: ['SHIPMENTS:WRITE', 'FINANCE:WRITE'], accountId: actorId };
    repository.findById.mockResolvedValue({ ...shipment, status: 'SHIPPED', provider: 'MERCHIZE' });
    authPublic.canAccessScope.mockReturnValue(true);
    orderPublic.personalSellerItemIds.mockResolvedValueOnce(['other-item']);
    await expect(service.recheckShipment(shipmentId, auth, { refundReview })).rejects.toMatchObject({ statusCode: 403 });
    expect(vendorSubmissionPublic.getById).not.toHaveBeenCalled();
    expect(vendorPublic.getVendorIntegrationAssignment).not.toHaveBeenCalled();
    financePublic.assertVendorRefundAccess.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
    await expect(service.recheckShipment(shipmentId, auth, { refundReview })).rejects.toMatchObject({ statusCode: 403 });
    expect(vendorPublic.getVendorIntegrationAssignment).not.toHaveBeenCalled();
  });

  test.each(['TWINKLPRINT', 'MERCHIZE', 'PRINTWAY', 'MANGOTEE', 'LENFUL', 'MERCHFOX', 'LNG_GROUP', 'BURGERPRINTS', 'BEEFUL'])(
    '%s manual shipped refund review reuses tracking lookup without changing shipment',
    async provider => {
    const shipped = { ...shipment, provider, status: 'SHIPPED', trackingNumber: 'OLD' };
    repository.findById.mockResolvedValue(shipped);
    repository.findActiveByVendorSubmission.mockResolvedValue(shipped);
    vendorSubmissionPublic.getById.mockResolvedValue({
      ...submittedSubmission, provider,
      payloadSnapshot: { vendorClientOrderId: submittedSubmission.externalOrderId, vendorProduct: { vendor: { id: vendorId, providerKey: provider } } },
    });
    vendorPublic.getVendorIntegrationAssignment.mockResolvedValue({ providerKey: provider, status: 'CONNECTED' });
    const tracking = { provider, externalOrderId: submittedSubmission.vendorExternalOrderId, vendorOrderStatus: 'Cancel', rawStatus: 'InfoReceived' };
    const fetchTrackingByExternalOrderId = jest.fn().mockResolvedValue(tracking);
    getTrackingAdapter.mockReturnValue({ fetchTrackingByExternalOrderId });
    vendorSubmissionPublic.reviewVendorRefund.mockResolvedValue({ canAdjust: true, originalAmount: 1110 });
    const auth = { permissions: ['SHIPMENTS:WRITE', 'FINANCE:WRITE'], accountId: actorId };
    const result = await service.recheckShipment(shipmentId, auth, { refundReview: {} });
    expect(fetchTrackingByExternalOrderId).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reason: 'VENDOR_REFUND_REVIEW', refund: { originalAmount: 1110 }, shipment: { status: 'SHIPPED' } });
    expect(vendorSubmissionPublic.reviewVendorRefund).toHaveBeenCalledWith(vendorSubmissionId, { ...tracking, vendorExternalOrderId: submittedSubmission.vendorExternalOrderId }, undefined, auth);
    expect(repository.updateStatusIfCurrent).not.toHaveBeenCalled();
    expect(repository.touchLastCheckedAtByVendorSubmission).not.toHaveBeenCalled();
    expect(financePublic.assertVendorRefundAccess).toHaveBeenCalledWith(String(shipped.orderItemId), shipped.shopId, auth);
    fetchTrackingByExternalOrderId.mockResolvedValueOnce({ ...tracking, externalOrderId: 'wrong-order' });
    await expect(service.recheckShipment(shipmentId, auth, { refundReview: {} })).rejects.toMatchObject({ statusCode: 409 });
    expect(vendorSubmissionPublic.reviewVendorRefund).toHaveBeenCalledTimes(1);
    authPublic.canAccessScope.mockReturnValue(false);
    await expect(service.recheckShipment(shipmentId, auth, { refundReview: {} })).rejects.toThrow();
    expect(fetchTrackingByExternalOrderId).toHaveBeenCalledTimes(2);
  });

  test('vendor tracking recheck applies CANCELLED status when vendor cancelled production', async () => {
    vendorSubmissionPublic.getById.mockResolvedValueOnce({
      ...submittedSubmission,
      orderExternalOrderId: '111-1735702-9483436',
    });

    vendorPublic.getVendorIntegrationAssignment.mockResolvedValueOnce({
      providerKey: 'MERCHIZE',
      status: 'CONNECTED',
    });
    vendorPublic.getVendorIntegrationCredential.mockResolvedValueOnce({
      apiKey: 'test-key',
    });

    getTrackingAdapter.mockReturnValueOnce({
      fetchTrackingByExternalOrderId: jest.fn().mockResolvedValue({
        rawStatus: 'cancelled_production',
        vendorStatus: 'cancelled_production',
        shipmentStatus: 'CANCELLED',
        trackingNumber: null,
        carrier: null,
      }),
    });

    const pendingShipment = {
      ...shipment,
      status: 'TRACKING_PENDING',
      trackingNumber: null,
      carrier: null,
    };
    repository.findActiveByVendorSubmission.mockResolvedValueOnce(pendingShipment);
    repository.findById.mockResolvedValueOnce(pendingShipment);
    repository.updateStatusIfCurrent.mockResolvedValueOnce({
      ...pendingShipment,
      status: 'CANCELLED',
    });

    const result = await service.recheckVendorTracking({
      vendorSubmissionId,
    }, { permissions: ['SHIPMENTS:WRITE'], accountId: actorId });

    expect(result.applied).toBe(true);
    expect(result.shipment.status).toBe('CANCELLED');
    expect(repository.updateStatusIfCurrent).toHaveBeenCalledWith(
      shipmentId,
      'TRACKING_PENDING',
      expect.objectContaining({
        status: 'CANCELLED',
      }),
    );
    expect(vendorSubmissionPublic.cancelAfterExternalCancellation).toHaveBeenCalledWith(
      vendorSubmissionId,
      expect.objectContaining({
        cancelReason: expect.stringMatching(/cancelled production/i),
      }),
      expect.anything(),
    );
    expect(orderPublic.appendTimelineOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `SHIPMENT_STATUS:${shipmentId}:CANCELLED`,
        eventType: 'SHIPMENT_CANCELLED',
      }),
    );
  });

  test('submitted vendor tracking batch with perVendor: true queries each supported provider with limit', async () => {
    vendorSubmissionPublic.listSubmittedForTracking.mockResolvedValue([]);

    const result = await service.recheckSubmittedVendorTracking({ limit: 25, perVendor: true }, { system: true });

    expect(result).toMatchObject({
      checked: 0,
      applied: 0,
      skipped: 0,
      failed: 0,
      items: [],
    });
    const { SUPPORTED_TRACKING_PROVIDERS } = require('../../../src/modules/shipment/constants/shipment.constants');
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledTimes(SUPPORTED_TRACKING_PROVIDERS.length);
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'BEEFUL', limit: 25 }), expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'TWINKLPRINT', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'LNG_GROUP', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'MERCHIZE', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'PRINTWAY', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'LENFUL', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'MERCHFOX', limit: 25 }),
      expect.anything(),
    );
    expect(vendorSubmissionPublic.listSubmittedForTracking).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'MANGOTEE', limit: 25 }),
      expect.anything(),
    );
  });
});
