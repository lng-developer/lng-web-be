const orderTrackingDeadlineScanner = require('../../src/modules/order/services/orderTrackingDeadlineScanner.service');
const orderRepository = require('../../src/modules/order/repositories/order.repository');
const orderItemRepository = require('../../src/modules/order/repositories/orderItem.repository');
const notificationPublic = require('../../src/modules/notification/public');
const organizationPublic = require('../../src/modules/organization/public');

jest.mock('../../src/modules/order/repositories/order.repository');
jest.mock('../../src/modules/notification/public');
jest.mock('../../src/modules/order/repositories/orderItem.repository');
jest.mock('../../src/modules/organization/public');

jest.mock('../../src/modules/order/public', () => ({ getAutoCaseMode: jest.fn() }));
jest.mock('../../src/modules/vendorSubmission/public', () => ({ findTrackingDeadlineCandidates: jest.fn() }));
jest.mock('../../src/modules/shipment/public', () => ({
  reconcileTrackingDeadlines: jest.fn(),
  listTrackingForCaseOrders: jest.fn(),
  validTrackingNumber: require('../../src/modules/shipment/services/amazonCarrierNormalization.service').validTrackingNumber,
}));

describe('OrderTrackingDeadlineScanner', () => {
  const baseTime = new Date('2026-11-17T12:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    orderRepository.findByIds.mockResolvedValue([]);
    orderItemRepository.findFullyFulfilledOrderIds.mockResolvedValue([]);
  });

  it('skips complete shipped orders in both deadline sources and retains partial shipments and open cases', async () => {
    const orders = require('../../src/modules/order/public');
    const vendors = require('../../src/modules/vendorSubmission/public');
    const shipments = require('../../src/modules/shipment/public');
    orders.getAutoCaseMode.mockReturnValue('live');
    const ids = ['complete', 'missing', 'open'];
    const shipped = ids.map(_id => ({ _id, status: 'SHIPPED', caseStatus: _id === 'open' ? 'OPEN' : 'NONE' }));
    orderRepository.findByIds.mockResolvedValue(shipped);
    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([]);
    orderItemRepository.caseItems.mockResolvedValue(ids.map(orderId => ({ _id: orderId + '-item', orderId, status: 'SHIPPED' })));
    shipments.listTrackingForCaseOrders.mockResolvedValue([
      ...ids.map(orderId => ({ orderId, orderItemId: orderId + '-item', status: 'SHIPPED', vendorSubmissionId: orderId + '-sub', trackingNumber: 'ABC123456' })),
      { orderId: 'missing', orderItemId: 'missing-item', status: 'TRACKING_PENDING' },
    ]);
    vendors.findTrackingDeadlineCandidates.mockResolvedValue(ids.map(orderId => ({ orderId, _id: orderId + '-sub' })));
    const deadlines = require('../../src/modules/order/repositories/trackingDeadlineCandidates.repository');
    const lookup = jest.spyOn(deadlines, 'findOverdueOrders').mockResolvedValue(shipped);
    try {
      await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });
      expect(shipments.reconcileTrackingDeadlines.mock.calls.map(([id]) => id)).toEqual(['missing', 'open']);
    } finally {
      orders.getAutoCaseMode.mockReset();
      orderRepository.findByIds.mockReset();
      lookup.mockRestore();
    }
  });

  it('scans submissions with no Ship By or recipients using a past cutoff', async () => {
    const orders = require('../../src/modules/order/public');
    const vendors = require('../../src/modules/vendorSubmission/public');
    const shipments = require('../../src/modules/shipment/public');
    orders.getAutoCaseMode.mockReturnValue('live');
    vendors.findTrackingDeadlineCandidates.mockResolvedValue([{ orderId: 'unassigned', submittedAt: new Date(+baseTime - 48 * 3600000) }]);
    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([]);
    const deadlines = require('../../src/modules/order/repositories/trackingDeadlineCandidates.repository');
    const lookup = jest.spyOn(deadlines, 'findOverdueOrders').mockResolvedValue([]);
    try {
      await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });
      expect(vendors.findTrackingDeadlineCandidates).toHaveBeenCalledWith(expect.objectContaining({ cutoff: new Date('2026-11-15T12:00:00Z') }));
      expect(shipments.reconcileTrackingDeadlines).toHaveBeenCalledWith('unassigned', { now: baseTime });
      expect(notificationPublic.notify).not.toHaveBeenCalled();
    } finally {
      orders.getAutoCaseMode.mockReset();
      lookup.mockRestore();
    }
  });

  it('leaves overdue notices to live case transitions and retains the existing approaching-deadline alert', async () => {
    const orders = require('../../src/modules/order/public');
    const vendors = require('../../src/modules/vendorSubmission/public');
    orders.getAutoCaseMode.mockReturnValue('live');
    vendors.findTrackingDeadlineCandidates.mockResolvedValue([]);
    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([
      { _id: 'late', shopId: 'live', shipByDate: baseTime, assignedStaffIds: ['tester'] },
      { _id: 'early', shopId: 'live', shipByDate: new Date(+baseTime + 30 * 3600000), assignedStaffIds: ['tester'] },
    ]);
    notificationPublic.notify.mockResolvedValue({ delivered: true });
    const deadlines = require('../../src/modules/order/repositories/trackingDeadlineCandidates.repository');
    const lookup = jest.spyOn(deadlines, 'findOverdueOrders').mockResolvedValue([]);
    try {
      await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });
      expect(notificationPublic.notify).toHaveBeenCalledTimes(1);
      expect(notificationPublic.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'ORDER_TRACKING_DUE_48H' }));
    } finally {
      orders.getAutoCaseMode.mockReset();
      lookup.mockRestore();
    }
  });

  it('scans candidate orders and sends 48h alert to sellers only', async () => {
    const orderIn36h = {
      _id: 'order-48h',
      externalOrderId: 'AMZ-48H',
      status: 'IN_PRODUCTION',
      shipByDate: new Date('2026-11-18T20:00:00.000Z'), // ~32 hours ahead (between 24h and 48h)
      assignedStaffIds: ['staff-1'],
      orderItems: [{ fulfillmentStatus: 'PENDING' }],
    };

    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([orderIn36h]);
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'noti-1' });

    const result = await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });

    expect(result.scanned).toBe(1);
    expect(result.due48h).toBe(1);
    expect(result.due24h).toBe(0);
    expect(result.overdue).toBe(0);
    expect(result.notified).toBe(1);

    // Organization leaders should NOT be resolved for 48h alert
    expect(organizationPublic.listLeadersForAccountIds).not.toHaveBeenCalled();

    expect(notificationPublic.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientAccountId: 'staff-1',
        type: 'ORDER_TRACKING_DUE_48H',
        title: expect.stringContaining('due in 48h'),
        deduplicationKey: expect.stringContaining('ORDER_TRACKING_DUE_48H:order-48h:staff-1:2026-11-17'),
      }),
    );
  });

  it('scans candidate orders and sends 24h alert to both sellers and their team leaders', async () => {
    const orderIn12h = {
      _id: 'order-24h',
      externalOrderId: 'AMZ-24H',
      status: 'IN_PRODUCTION',
      shipByDate: new Date('2026-11-18T00:00:00.000Z'), // 12 hours ahead (< 24h)
      assignedStaffIds: ['staff-1'],
      orderItems: [{ fulfillmentStatus: 'PENDING' }],
    };

    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([orderIn12h]);
    organizationPublic.listLeadersForAccountIds.mockResolvedValue(['leader-1']);
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'noti-1' });

    const result = await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });

    expect(result.due24h).toBe(1);
    expect(result.notified).toBe(2);

    expect(organizationPublic.listLeadersForAccountIds).toHaveBeenCalledWith(['staff-1']);

    expect(notificationPublic.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientAccountId: 'staff-1',
        type: 'ORDER_TRACKING_DUE_24H',
        title: expect.stringContaining('due in 24h'),
      }),
    );

    expect(notificationPublic.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientAccountId: 'leader-1',
        type: 'ORDER_TRACKING_DUE_24H',
        title: expect.stringContaining('due in 24h'),
      }),
    );
  });

  it('scans candidate orders and sends OVERDUE alert to both sellers and leaders', async () => {
    const overdueOrder = {
      _id: 'order-overdue',
      externalOrderId: 'AMZ-OVERDUE',
      status: 'IN_PRODUCTION',
      shipByDate: new Date('2026-11-16T10:00:00.000Z'), // Past shipByDate
      assignedStaffIds: ['staff-2'],
      orderItems: [{ fulfillmentStatus: 'PENDING' }],
    };

    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([overdueOrder]);
    organizationPublic.listLeadersForAccountIds.mockResolvedValue(['leader-2']);
    notificationPublic.notify.mockResolvedValue({ delivered: true, id: 'noti-1' });

    const result = await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });

    expect(result.overdue).toBe(1);
    expect(result.notified).toBe(2);

    expect(notificationPublic.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientAccountId: 'staff-2',
        type: 'ORDER_TRACKING_OVERDUE',
        title: expect.stringContaining('overdue'),
        deduplicationKey: expect.stringContaining('ORDER_TRACKING_OVERDUE:order-overdue:staff-2:2026-11-17'),
      }),
    );

    expect(notificationPublic.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientAccountId: 'leader-2',
        type: 'ORDER_TRACKING_OVERDUE',
        title: expect.stringContaining('overdue'),
      }),
    );
  });

  it('skips orders where all items are already fulfilled', async () => {
    const fulfilledOrder = {
      _id: 'order-fulfilled',
      externalOrderId: 'AMZ-FULFILLED',
      status: 'IN_PRODUCTION',
      shipByDate: new Date('2026-11-16T10:00:00.000Z'),
      assignedStaffIds: ['staff-1'],
      orderItems: [{ fulfillmentStatus: 'FULFILLED' }, { fulfillmentStatus: 'FULFILLED' }],
    };

    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([fulfilledOrder]);
    orderItemRepository.findFullyFulfilledOrderIds.mockResolvedValue([fulfilledOrder._id]);

    const result = await orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });

    expect(result.scanned).toBe(1);
    expect(result.notified).toBe(0);
    expect(notificationPublic.notify).not.toHaveBeenCalled();
  });

  it('skips confirmed deliveries and item reads but picks up new leaders, stages, staff and UTC days', async () => {
    const order = { _id: 'order-transition', shipByDate: new Date('2026-11-18T13:00:00Z'), assignedStaffIds: ['s1'] };
    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([order]);
    organizationPublic.listLeadersForAccountIds.mockResolvedValue(['leader']);
    notificationPublic.notify.mockResolvedValue({ delivered: true });
    const scan = now => orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now });
    await expect(scan(baseTime)).resolves.toMatchObject({ notified: 1, due48h: 1 });
    orderItemRepository.findFullyFulfilledOrderIds.mockClear();
    await expect(scan(baseTime)).resolves.toMatchObject({ notified: 0, alreadyDelivered: 1 });
    expect(orderItemRepository.findFullyFulfilledOrderIds).not.toHaveBeenCalled();
    await expect(scan('2026-11-17T13:00:00Z')).resolves.toMatchObject({ notified: 2, due24h: 1 });
    organizationPublic.listLeadersForAccountIds.mockResolvedValue(['leader', 'new-leader']);
    order.assignedStaffIds.push('s2');
    await expect(scan('2026-11-17T13:15:00Z')).resolves.toMatchObject({ notified: 2, alreadyDelivered: 2 });
    await expect(scan('2026-11-18T00:00:00Z')).resolves.toMatchObject({ notified: 4 });
  });

  it('shares successful leader lookups for equal staff groups only within the scan and retries failed deliveries', async () => {
    const order = { _id: 'retry-order', shipByDate: baseTime, assignedStaffIds: ['a', 'b'] };
    orderRepository.findTrackingDeadlineCandidates.mockResolvedValue([order, { ...order, _id: 'second-order', assignedStaffIds: ['b', 'a'] }]);
    organizationPublic.listLeadersForAccountIds.mockResolvedValue(['lead']);
    notificationPublic.notify.mockResolvedValue({ delivered: true }).mockResolvedValueOnce({ delivered: false });
    const scan = () => orderTrackingDeadlineScanner.scanOrderTrackingDeadlines({ now: baseTime });
    await expect(scan()).resolves.toMatchObject({ notified: 5 });
    expect(organizationPublic.listLeadersForAccountIds).toHaveBeenCalledTimes(1);
    await expect(scan()).resolves.toMatchObject({ notified: 1, alreadyDelivered: 5 });
    expect(organizationPublic.listLeadersForAccountIds).toHaveBeenCalledTimes(2);
    expect(orderItemRepository.findFullyFulfilledOrderIds).toHaveBeenLastCalledWith(['retry-order']);
  });
});
