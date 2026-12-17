const { normalizeForAmazon } = require('../../../src/modules/shipment/services/amazonCarrierNormalization.service');
const { SUPPORTED_TRACKING_PROVIDERS } = require('../../../src/modules/shipment/constants/shipment.constants');

describe('Amazon tracking normalization', () => {
  const input = {
    trackingNumber: 'UUS6C41260683407764',
    reportedShippedAt: new Date('2026-11-18T08:00:00Z'),
  };
  const options = { now: new Date('2026-11-18T12:00:00Z') };

  it.each([
    ['UniUni Standard', 'UniUni'],
    ['UPS Mail Innovations', 'UPS Mail Innovations'],
    ['USPS Ground Advantage', 'USPS'],
    ['USPS Priority Mail', 'USPS'],
  ])('preserves the explicit service %s', (shipMethod, carrierCode) => {
    expect(normalizeForAmazon({ ...input, carrier: shipMethod }, options)).toMatchObject({
      carrierCode, shipMethod, shipDate: '2026-11-18', trackingNumber: input.trackingNumber,
    });
  });

  it.each([
    ['ups', '2nd Day Air', 'UPS', 'UPS 2nd Day Air'],
    ['FedEx', 'FEDEX_HOME_DELIVERY', 'FedEx', 'FedEx Home Delivery'],
    ['usps', 'Priority Mail Express', 'USPS', 'USPS Priority Mail Express'],
    ['UniUni', 'Standard', 'UniUni', 'UniUni Standard'],
    ['dhl express', 'DHL Express Worldwide', 'DHL', 'DHL Express Worldwide'],
    ['DHL eCommerce', 'DHL Parcel Plus Ground', 'DHL eCommerce', 'DHL Parcel Plus Ground'],
    ['YunExpress', 'YunExpress Standard Express', 'Yun Express', 'YunExpress Standard Express'],
    ['Canada Post', 'Tracked Packet USA', 'Canada Post', 'Canada Post Tracked Packet USA'],
    ['SF Express', 'SF Standard Express', 'SF Express', 'SF Standard Express'],
    ['OnTrac', 'Express', 'OnTrac', 'OnTrac Express'],
    ['UPS', 'SurePost', 'UPS', 'UPS Ground Saver'],
    ['4px', 'Standard', '4PX', ''],
    ['Other', 'Standard', '', ''],
    ['supplier', 'Ground', '', ''],
  ])('normalizes the US shipping pair %s / %s without guessing a service', (carrier, vendorShipMethod, carrierCode, shipMethod) => {
    expect(normalizeForAmazon({ carrier, vendorShipMethod }, options))
      .toMatchObject({ carrierCode, carrierName: '', shipMethod, carrierMethodMismatch: false });
  });

  it.each([
    ['9205590000000000000002', 'USPS Priority Mail'],
    ['9212490123456700000010', 'USPS Priority Mail'],
    ['9305890000000000000002', 'USPS Priority Mail'],
    ['9470190000000000000006', 'USPS Priority Mail Express'],
    ['9249090000000000000001', 'USPS Media Mail'],
    ['9235990374015300614928', 'USPS Ground Advantage'],
    ['9234690384072901271339', 'USPS Ground Advantage'],
    ['9299990000000000000009', ''],
    ['9201990000000000000004', ''],
    ['9205590000000000000003', ''],
  ])('checks USPS service codes and check digits on %s', (trackingNumber, shipMethod) => {
    expect(normalizeForAmazon({ provider: 'MERCHIZE', carrier: 'USPS', trackingNumber }, {
      ...options, allowBacklogTrackingFallback: true,
    })).toMatchObject({ carrierCode: 'USPS', shipMethod, trackingFallbackApplied: Boolean(shipMethod) });
  });

  it('does not transform a partner carrier number based on a USPS last-mile barcode', () => {
    const row = { provider: 'MERCHIZE', carrier: 'UPS Mail Innovations', trackingNumber: '92612903108421543475001234' };
    expect(normalizeForAmazon(row, { ...options, allowBacklogTrackingFallback: true }))
      .toMatchObject({ carrierCode: row.carrier, trackingNumber: row.trackingNumber, trackingCarrierMismatch: false });
  });

  it('accepts every configured service only with a recognized carrier and a TSV-safe name', () => {
    const { AMAZON_CARRIER_CODES, AMAZON_SHIPPING_SERVICES } = require('../../../src/modules/shipment/constants/shipment.constants');
    for (const [shipMethod, carrierCode] of Object.entries(AMAZON_SHIPPING_SERVICES)) {
      expect(AMAZON_CARRIER_CODES).toContain(carrierCode);
      expect(shipMethod).toMatch(/^[A-Za-z0-9 ]{1,50}$/);
      expect(normalizeForAmazon({ carrier: carrierCode, vendorShipMethod: shipMethod }, options))
        .toMatchObject({ carrierCode, shipMethod, carrierMethodMismatch: false });
    }
  });

  it('does not treat a raw carrier placeholder as a US carrier code', () => {
    for (const carrier of ['FASTUS', 'supplier', 'VIETTEL_POST', 'GKE_LOGISTICS', 'Other']) {
      expect(normalizeForAmazon({ carrier, vendorShipMethod: 'Standard' }, options))
        .toMatchObject({ carrierCode: '', shipMethod: '' });
    }
  });

  it.each(SUPPORTED_TRACKING_PROVIDERS)(
    'keeps the carrier separate from service resolution for %s', provider => {
      const row = { provider, carrier: ' usps ', trackingNumber: 'TRACK123' };
      const backlog = { ...options, allowBacklogTrackingFallback: true };
      expect(normalizeForAmazon(row, backlog)).toMatchObject({ carrierCode: 'USPS', shipMethod: '' });
      expect(normalizeForAmazon({ ...row, trackingNumber: '9214490123456700000018' }, backlog))
        .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage' });
      expect(normalizeForAmazon({ ...row, vendorShipMethod: 'usps priority mail' }, backlog))
        .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Priority Mail', trackingFallbackApplied: false });
    },
  );

  const twinkl = { provider: 'TWINKLPRINT', carrier: 'TWINKLPRINT', vendorShipMethod: 'Standard',
    trackingNumber: '9214490123456700000018', firstSeen: '2026-11-17T01:00:00Z' };
  const fallbackOptions = { ...options, allowBacklogTrackingFallback: true };
  it.each([
    ['9214490123456700000018', 'USPS Ground Advantage'],
    ['9205590000000000000002', 'USPS Priority Mail'],
  ])('uses the USPS service on %s for the TwinklPrint Priority package', (trackingNumber, shipMethod) => {
    const row = { ...twinkl, carrier: 'USPS', vendorShipMethod: ' Priority ', trackingNumber };
    expect(normalizeForAmazon(row, fallbackOptions)).toMatchObject({
      shipMethod, trackingMethodMismatch: false, trackingFallbackApplied: true, shipDate: '',
    });
    expect(normalizeForAmazon(row, options).shipMethod).toBe('');
  });

  it('keeps carrier, service and barcode checks outside the TwinklPrint Priority exception', () => {
    const row = { ...twinkl, carrier: 'USPS', vendorShipMethod: 'Priority' };
    const parse = overrides => normalizeForAmazon({ ...row, ...overrides }, fallbackOptions);
    expect(parse({ provider: 'MERCHIZE' })).toMatchObject({ shipMethod: '', trackingMethodMismatch: true });
    expect(parse({ vendorShipMethod: 'Priority Mail' })).toMatchObject({ shipMethod: 'USPS Priority Mail', trackingMethodMismatch: true });
    expect(parse({ carrier: 'UPS' })).toMatchObject({ shipMethod: '', trackingCarrierMismatch: true });
    expect(parse({ trackingNumber: '9214490123456700000019' })).toMatchObject({ trackingNumber: '', shipMethod: '' });
    expect(parse({ trackingNumber: '9299990000000000000009' }).shipMethod).toBe('');
    expect(parse({ carrier: 'UniUni', trackingNumber: 'UUS6C41260683407764' })).toMatchObject({ shipMethod: '', trackingMethodMismatch: true });
  });

  it.each(['9214490123456700000018', '9235990374015300614928'])(
    'maps TwinklPrint Standard %s without treating a label as dispatch', trackingNumber => {
      const row = { ...twinkl, trackingNumber, vendorShipDate: '2026-11-17' };
      expect(normalizeForAmazon(row, fallbackOptions)).toMatchObject({
        carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', trackingFallbackApplied: true, shipDate: '',
      });
      expect(normalizeForAmazon({ ...row, reportedShippedAt: input.reportedShippedAt }, fallbackOptions))
        .toMatchObject({ shipDate: '2026-11-18' });
      expect(normalizeForAmazon(row, options)).toMatchObject({ carrierCode: '', shipMethod: '' });
    },
  );

  it.each(['UniUni', 'USPS', 'UPS', 'FedEx'])('preserves the carrier %s without a service', carrier => {
    expect(normalizeForAmazon({ carrier }, options)).toMatchObject({ carrierCode: carrier, shipMethod: '' });
  });

  it.each(['9299990000000000000009', '9214490123456700000019'])('keeps Mangotee USPS without guessing a service for %s', trackingNumber => {
    expect(normalizeForAmazon({ provider: 'MANGOTEE', carrier: 'USPS', trackingNumber }, {
      ...options, allowBacklogTrackingFallback: true,
    })).toMatchObject({ carrierCode: 'USPS', shipMethod: '', trackingFallbackApplied: false });
  });

  it.each([null, 'GKE_LOGISTICS', 'Unrecognized carrier'])(
    'does not derive a carrier or service for %s from UUS',
    carrier => {
      expect(normalizeForAmazon({ ...input, carrier }, options)).toMatchObject({ carrierCode: '', shipMethod: '' });
    },
  );

  it.each([
    ['9214490374008505485044', 'VIETTEL_POST', 'USPS', 'USPS Ground Advantage'],
    ['UUS6C41260683407764', 'GKE_LOGISTICS', 'UniUni', 'UniUni Standard'],
  ])('allows the selected backlog rule for %s', (trackingNumber, carrier, code, service) => {
    expect(normalizeForAmazon({ ...input, provider: 'LNG_GROUP', carrier, trackingNumber }, {
      ...options, allowBacklogTrackingFallback: true,
    })).toMatchObject({ carrierCode: code, shipMethod: service, trackingFallbackApplied: true });
  });

  it.each(['BURGERPRINTS', 'MERCHIZE'])('maps vendor-reported USPS for %s', provider => {
    expect(normalizeForAmazon({
      provider,
      reportedShippedAt: '2026-12-04T10:45:18.965Z',
      carrier: 'usps',
      trackingNumber: '9200190384072911791856',
      shippedAt: '2026-12-04T10:45:18.965Z',
    }, { now: new Date('2026-12-05T12:00:00Z'), allowBacklogTrackingFallback: true }))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', shipDate: '2026-12-04' });
  });

  it('maps Mangotee FASTUS with a valid USPS Ground Advantage Global Direct Entry barcode', () => {
    const row = { ...input, provider: 'MANGOTEE', carrier: 'FASTUS', trackingNumber: '9214490123456700000018' };
    expect(normalizeForAmazon(row, { ...options, allowBacklogTrackingFallback: true }))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', trackingFallbackApplied: true });
    expect(normalizeForAmazon(row, options)).toMatchObject({ carrierCode: '', shipMethod: '' });
  });

  it.each(['9214490123456700000018', '4201234567899214490123456700000018'])(
    'maps Mangotee supplier with a valid USPS service 144 barcode %s',
    trackingNumber => {
      const row = { ...input, provider: 'MANGOTEE', carrier: 'supplier', trackingNumber };
      expect(normalizeForAmazon(row, { ...options, allowBacklogTrackingFallback: true })).toMatchObject({
        carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage',
        trackingNumber: '9214490123456700000018', trackingFallbackApplied: true,
      });
      expect(normalizeForAmazon(row, options)).toMatchObject({ carrierCode: '', trackingNumber });
    },
  );

  it.each([...SUPPORTED_TRACKING_PROVIDERS, 'FUTURE_VENDOR'])('resolves each field independently for %s', provider => {
    const row = { provider, carrier: 'supplier', vendorShipMethod: 'Standard', trackingNumber: '9214490123456700000018' };
    for (const vendorShipMethod of ['', 'Standard', 'N/A', 'unknown']) {
      expect(normalizeForAmazon({ ...row, vendorShipMethod }, fallbackOptions)).toMatchObject({
        carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', trackingFallbackApplied: true,
      });
    }
    expect(normalizeForAmazon({ ...row, trackingNumber: '4201234567899212490123456700000010' }, fallbackOptions))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Priority Mail', trackingNumber: '9212490123456700000010' });
    expect(normalizeForAmazon({ ...row, trackingNumber: '9299990000000000000009' }, fallbackOptions))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: '' });
    expect(normalizeForAmazon({ ...row, vendorShipMethod: 'Priority Mail' }, fallbackOptions))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Priority Mail', trackingMethodMismatch: true });
    expect(normalizeForAmazon({ ...row, carrier: 'UPS' }, fallbackOptions))
      .toMatchObject({ carrierCode: 'UPS', shipMethod: '', trackingCarrierMismatch: true });
    expect(normalizeForAmazon({ ...row, vendorShipMethod: 'Express' }, fallbackOptions))
      .toMatchObject({ shipMethod: '', trackingMethodMismatch: true });
    expect(normalizeForAmazon({ ...row, carrier: 'USPS', vendorShipMethod: 'UPS Ground' }, fallbackOptions))
      .toMatchObject({ carrierCode: 'USPS', shipMethod: 'UPS Ground', carrierMethodMismatch: true });
    expect(normalizeForAmazon(row, options)).toMatchObject({ carrierCode: '', shipMethod: '' });
  });

  it.each(['9214490123456700000019', '4201234567899214490123456700000019', '0000000000', 'pending'])(
    'blocks invalid tracking %s even with a vendor method', trackingNumber => {
      expect(normalizeForAmazon({ trackingNumber, carrier: 'USPS Ground Advantage' }, fallbackOptions))
        .toMatchObject({ trackingNumber: '', shipMethod: 'USPS Ground Advantage' });
    });

  it.each(SUPPORTED_TRACKING_PROVIDERS)('requires dispatch evidence for %s', provider => {
    const row = { provider, status: 'SHIPPED', firstSeen: '2026-11-17T01:00:00Z',
      vendorShipDate: '2026-11-17', shippedAt: input.reportedShippedAt };
    expect(normalizeForAmazon(row, fallbackOptions).shipDate).toBe('');
    row.observedDispatchedAt = '2026-11-18T01:00:00Z';
    expect(normalizeForAmazon(row, fallbackOptions)).toMatchObject({ shipDate: '2026-11-17', shipDateEstimated: true });
    expect(normalizeForAmazon({ ...row, reportedShippedAt: input.reportedShippedAt }, fallbackOptions).shipDate).toBe('2026-11-18');
    expect(normalizeForAmazon({ ...row, reportedShippedAt: 'invalid' }, fallbackOptions).shipDate).toBe('2026-11-17');
    expect(normalizeForAmazon({ ...row, observedDispatchedAt: '2099-01-01' }, fallbackOptions).shipDate).toBe('');
  });

  it.each([...SUPPORTED_TRACKING_PROVIDERS, 'FUTURE_VENDOR'])(
    'caps estimates to today in Pacific time and never releases label-only %s tracking', provider => {
      const opts = { now: new Date('2026-12-15T03:00:00Z'), allowBacklogTrackingFallback: true };
      const row = { provider, trackingNumber: '9214490123456700000018', firstSeen: '2026-12-15T02:00:00Z' };
      for (const vendorShipDate of [undefined, 'invalid', '2026-12-15', '2026-12-16T11:00:00Z']) {
        expect(normalizeForAmazon({ ...row, vendorShipDate }, opts)).toMatchObject({
          previewDate: '2026-12-14', shipDateEstimated: true, shipDate: '',
        });
      }
      expect(normalizeForAmazon({ ...row, vendorShipDate: '2026-12-13' }, opts))
        .toMatchObject({ previewDate: '2026-12-13', shipDate: '' });
      expect(normalizeForAmazon({ ...row, firstSeen: '2026-12-17T02:00:00Z' }, opts))
        .toMatchObject({ previewDate: '2026-12-14', shipDate: '' });
      expect(normalizeForAmazon({ ...row, reportedShippedAt: '2026-12-15T03:01:00Z' }, opts).shipDate).toBe('');
      expect(normalizeForAmazon({ ...row, firstSeen: null, shippedAt: '2026-12-10' }, opts).previewDate).toBeUndefined();
      expect(normalizeForAmazon({ ...row, vendorShipDate: '2026-12-13', reportedShippedAt: '2026-12-15T02:30:00Z' }, opts))
        .toMatchObject({ shipDate: '2026-12-14' });
    });

  it('does not infer a ship date or override an explicit service in backlog mode', () => {
    const backlog = { ...options, allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon({
      ...input, provider: 'LNG_GROUP', carrier: 'GKE_LOGISTICS', reportedShippedAt: null,
    }, backlog)).toMatchObject({ carrierCode: 'UniUni', shipDate: '' });
    expect(normalizeForAmazon({
      ...input, provider: 'LNG_GROUP', carrier: 'USPS Priority Mail',
    }, backlog)).toMatchObject({ carrierCode: 'USPS', shipMethod: 'USPS Priority Mail', trackingFallbackApplied: false });
  });

  it.each([undefined, 'invalid', '2026-02-30', '2026-11-19'])('does not substitute a ship date for %s', reportedShippedAt => {
    expect(normalizeForAmazon({ ...input, shippedAt: input.reportedShippedAt, reportedShippedAt }, options).shipDate).toBe('');
  });

  it('checks a confirmed date-only dispatch against the current Pacific calendar day', () => {
    const shipment = {
      ...input, provider: 'LNG_GROUP', carrier: 'GKE_LOGISTICS', reportedShippedAt: null,
      vendorShipDate: '2026-12-04', reportedShippedAt: new Date('2026-12-04T00:00:00Z'),
    };
    const opts = { now: new Date('2026-12-04T01:00:00Z'), allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon(shipment, opts).shipDate).toBe('');
    opts.now = new Date('2026-12-05T01:00:00Z');
    expect(normalizeForAmazon(shipment, opts).shipDate).toBe('2026-12-04');
    expect(normalizeForAmazon({ ...shipment, vendorShipDate: '2026-12-05', reportedShippedAt: new Date('2026-12-05T00:00:00Z') }, opts).shipDate).toBe('');
  });

  it('prioritizes actual dispatch over the LNG Group label date', () => {
    const shipment = {
      ...input, provider: 'LNG_GROUP', carrier: 'USPS Ground Advantage',
      vendorShipDate: '2026-11-17', shippedAt: '2026-11-18T01:00:00Z',
    };
    expect(normalizeForAmazon(shipment, options).shipDate).toBe('2026-11-18');
    expect(normalizeForAmazon({ ...shipment, vendorShipDate: null, reportedShippedAt: null }, {
      ...options, allowBacklogTrackingFallback: true,
    }).shipDate).toBe('');
  });

  it.each(['UUS\t123', 'UUS123\n'])('does not rewrite the malformed tracking number %j', trackingNumber => {
    expect(normalizeForAmazon({ ...input, trackingNumber }, options).trackingNumber).toBe('');
  });
});
