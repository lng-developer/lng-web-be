const { normalizeForAmazon } = require('../../../src/modules/shipment/services/amazonCarrierNormalization.service');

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

  it.each([null, 'GKE_LOGISTICS', 'UniUni', 'USPS', 'Unrecognized carrier'])(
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

  it.each([
    ['MANGOTEE', 'FASTUS', '9212490123456700000010'],
    ['MANGOTEE', 'FASTUS', '9214490123456700000019'],
    ['MANGOTEE', 'supplier', '9214490123456700000018'],
    ['MERCHIZE', 'FASTUS', '9214490123456700000018'],
  ])('keeps %s / %s / %s outside the FASTUS mapping', (provider, carrier, trackingNumber) => {
    expect(normalizeForAmazon({ ...input, provider, carrier, trackingNumber }, {
      ...options, allowBacklogTrackingFallback: true,
    })).toMatchObject({ carrierCode: '', shipMethod: '', trackingFallbackApplied: false });
  });

  it.each(['MERCHIZE', 'MANGOTEE', 'LENFUL', 'PRINTWAY', 'MERCHFOX'])('uses tracking evidence for %s', provider => {
    const row = { provider, firstSeen: '2026-11-17T01:00:00Z', vendorShipDate: '2026-11-17' };
    const backlog = { ...options, allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon(row, backlog).shipDate).toBe('2026-11-17');
    expect(normalizeForAmazon({ ...row, reportedShippedAt: input.reportedShippedAt }, backlog).shipDate).toBe('2026-11-18');
    expect(normalizeForAmazon({ ...row, vendorShipDate: null }, options).shipDate).toBe('');
  });

  it('prefers the actual BurgerPrints handoff and falls back to the Pacific label date', () => {
    const row = { provider: 'BURGERPRINTS', carrier: 'usps', trackingNumber: '9235990374015300614928',
      vendorShipDate: '2026-11-18T01:00:00Z' };
    const backlog = { ...options, allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon(row, backlog).shipDate).toBe('2026-11-17');
    expect(normalizeForAmazon({ ...row, reportedShippedAt: input.reportedShippedAt }, backlog).shipDate).toBe('2026-11-18');
  });

  it('never exports a legacy BurgerPrints SLA as the ship date, even after it passes', () => {
    const row = { carrier: 'usps', trackingNumber: '9234690384072901271339', shippedAt: input.reportedShippedAt };
    const backlog = { ...options, allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon({ ...row, provider: 'BURGERPRINTS' }, backlog).shipDate).toBe('');
    expect(normalizeForAmazon({ ...row, provider: 'MERCHIZE' }, backlog).shipDate).toBe('2026-11-18');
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

  it('uses the LNG Group vendor date and formats it in Pacific time', () => {
    const shipment = {
      ...input, provider: 'LNG_GROUP', carrier: 'GKE_LOGISTICS', reportedShippedAt: null,
      vendorShipDate: '2026-11-18T01:36:47.065Z',
    };
    expect(normalizeForAmazon(shipment, options).shipDate).toBe('2026-11-17');
    expect(normalizeForAmazon(shipment, { ...options, allowBacklogTrackingFallback: true }))
      .toMatchObject({ shipDate: '2026-11-17', carrierCode: 'UniUni', shipMethod: 'UniUni Standard' });
  });

  it('checks a date-only label date against the current Pacific calendar day', () => {
    const shipment = {
      ...input, provider: 'LNG_GROUP', carrier: 'GKE_LOGISTICS', reportedShippedAt: null,
      vendorShipDate: '2026-12-04',
    };
    const opts = { now: new Date('2026-12-04T01:00:00Z'), allowBacklogTrackingFallback: true };
    expect(normalizeForAmazon(shipment, opts).shipDate).toBe('');
    opts.now = new Date('2026-12-05T01:00:00Z');
    expect(normalizeForAmazon(shipment, opts).shipDate).toBe('2026-12-04');
    expect(normalizeForAmazon({ ...shipment, vendorShipDate: '2026-12-05' }, opts).shipDate).toBe('');
  });

  it('uses the LNG Group label date even with an explicit shipping service, without guessing a missing date', () => {
    const shipment = {
      ...input, provider: 'LNG_GROUP', carrier: 'USPS Ground Advantage',
      vendorShipDate: '2026-11-17', shippedAt: '2026-11-18T01:00:00Z',
    };
    expect(normalizeForAmazon(shipment, options).shipDate).toBe('2026-11-17');
    expect(normalizeForAmazon({ ...shipment, vendorShipDate: null, reportedShippedAt: null }, {
      ...options, allowBacklogTrackingFallback: true,
    }).shipDate).toBe('');
  });

  it.each(['UUS\t123', 'UUS123\n'])('does not rewrite the malformed tracking number %j', trackingNumber => {
    expect(normalizeForAmazon({ ...input, trackingNumber }, options).trackingNumber).toBe('');
  });
});
