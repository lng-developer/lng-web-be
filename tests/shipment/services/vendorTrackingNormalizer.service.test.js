const normalizer = require('../../../src/modules/shipment/services/vendorTrackingNormalizer.service');

describe('vendorTrackingNormalizer.service', () => {
  test.each(['Confirmed', 'Producing', 'Processing', 'accepted', 'TRACKING_PENDING', 'Label Created', 'completed'])(
    'does not mistake %s for dispatch', rawStatus => {
      expect(normalizer.dispatchObservation({ rawStatus, shipmentStatus: 'SHIPPED' })).toBeNull();
    });

  test('distinguishes a date-only dispatch from a label', () => {
    expect(normalizer.trackingDates({ shipped_at: '2025-12-10' })).toMatchObject({
      vendorShipDate: '2025-12-10', reportedShippedAt: '2025-12-10T00:00:00.000Z',
    });
    expect(normalizer.trackingDates({ create_tracking_date: '2025-12-10' })).toEqual({ vendorShipDate: '2025-12-10' });
  });

  test('normalizes provider aliases to current provider keys', () => {
    expect(normalizer.normalizeProviderKey('print way')).toBe('PRINTWAY');
    expect(normalizer.normalizeProviderKey('mango tee')).toBe('MANGOTEE');
    expect(normalizer.normalizeProviderKey('onos')).toBe('ONOSPOD');
  });

  test('extracts tracking from nested payload arrays', () => {
    const result = normalizer.normalizeVendorTrackingPayload('lenful', {
      data: {
        shipments: [{
          tracking: {
            trackingNumber: '9400111899223850000001',
            carrierName: 'USPS',
            shipping_method: 'USPS Priority Mail',
            url: 'https://tools.usps.com/track/9400111899223850000001',
          },
          status: 'shipped',
        }],
      },
    });

    expect(result).toMatchObject({
      provider: 'LENFUL',
      trackingNumber: '9400111899223850000001',
      carrier: 'USPS',
      vendorShipMethod: 'USPS Priority Mail',
      trackingUrl: 'https://tools.usps.com/track/9400111899223850000001',
      vendorStatus: 'shipped',
      shipped: true,
    });
  });

  test('marks delivered status', () => {
    const result = normalizer.normalizeVendorTrackingPayload('mangotee', {
      trackingNumber: '1Z999AA10123456784',
      status: 'delivered',
    });

    expect(result.delivered).toBe(true);
  });

  test.each([
    ['delivered', 'DELIVERED'],
    ['fulfilled', 'SHIPPED'],
    ['delivery_exception', 'EXCEPTION'],
    ['return_to_sender', 'RETURNED'],
    ['cancelled', 'CANCELLED'],
    ['canceled', 'CANCELLED'],
    ['cancelled_production', 'CANCELLED'],
    ['canceled_production', 'CANCELLED'],
    ['cancel_order', 'CANCELLED'],
    ['cancel', 'CANCELLED'],
  ])('maps %s to canonical shipment status %s', (status, shipmentStatus) => {
    const result = normalizer.normalizeVendorTrackingPayload('mangotee', {
      trackingNumber: '1Z999AA10123456784',
      status,
    });

    expect(result.shipmentStatus).toBe(shipmentStatus);
  });
});
