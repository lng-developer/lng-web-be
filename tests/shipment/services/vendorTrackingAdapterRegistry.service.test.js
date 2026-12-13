const {
  getTrackingAdapter,
  normalizeLenfulTracking,
  normalizePrintwayTracking,
} = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const printwayAdapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/printway.adapter');
const merchizeAdapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/merchize.adapter');
const mangoteeAdapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/mangotee.adapter');
const lngGroupAdapter = require('../../../src/modules/shipment/services/vendorTrackingAdapters/lngGroup.adapter');
const https = require('https');
const { EventEmitter } = require('events');

describe('vendorTrackingAdapterRegistry.service', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('reads label dates only from the selected tracking and preserves date-only values', () => {
    const data = [
      { order_number: 'B', number: '12345678', create_tracking_date: '2025-12-01' },
      { order_number: 'A', number: '87654321', create_tracking_date: '2025-12-07' },
    ];
    expect(normalizeLenfulTracking('A', { data })).toMatchObject({ vendorShipDate: '2025-12-07' });
    expect(normalizePrintwayTracking('A', { data: [{ order_name: 'A', trackings: [
      { trackingNumber: '87654321', createTrackingDate: '20251207T100149Z' },
    ] }] })).toMatchObject({ vendorShipDate: '2025-12-07T10:01:49.000Z' });
  });

  test('keeps service and carrier together on the selected tracking', () => {
    const row = { trackingNumber: 'TRACK001', carrier: 'FedEx', ship_method: 'FedEx Ground' };
    const expected = { carrier: 'FedEx', vendorShipMethod: 'FedEx Ground' };
    expect(normalizeLenfulTracking('A', { data: [{ ...row, company: 'FedEx', order_number: 'A' }] })).toMatchObject(expected);
    expect(normalizePrintwayTracking('A', { data: [{ order_name: 'A', trackings: [row] }] })).toMatchObject(expected);
    expect(merchizeAdapter.normalizeMerchizeTracking('A', { data: { ...row, external_number: 'A' } })).toMatchObject(expected);
    expect(lngGroupAdapter.normalizeLngGroupTracking('A', { data: { packages: [row] } })).toMatchObject(expected);
  });

  test('Merchize reports shipment time ahead of order creation', () => {
    const row = { external_number: 'A', tracking_number: '87654321', created: '2025-12-01',
      shipped_at: '2025-12-07T10:01:49Z' };
    expect(merchizeAdapter.normalizeMerchizeTracking('A', { data: row })).toMatchObject({
      reportedShippedAt: '2025-12-07T10:01:49.000Z',
    });
  });

  test('fetches MangoTee order detail and normalizes shipment tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: true,
        data: {
          order_id: 'AMZ-1',
          status: 'shipped',
          tracking_number: '9400111899',
          tracking_status: 'in_transit',
          tracking_provider: 'USPS',
          shipped_at: '2026-11-05T12:30:00Z',
        },
      }),
    });

    await expect(getTrackingAdapter('MANGOTEE').fetchTrackingByExternalOrderId('AMZ-1', {
      credential: {
        baseUrl: 'https://v3.mangoteeprints.com/api/public/v1',
        accessToken: 'api-key',
      },
    })).resolves.toMatchObject({
      provider: 'MANGOTEE',
      externalOrderId: 'AMZ-1',
      carrier: 'USPS',
      trackingNumber: '9400111899',
      vendorStatus: 'IN_TRANSIT',
      shippedAt: '2026-11-05T12:30:00Z',
    });
  });

  test('fetches LNG Group portal order tracking', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          externalOrderId: '113-6964403-3922666',
          orderStatus: 'RECEIVED',
          packages: [{
            status: 'IN_TRANSIT',
            carrier: 'VIETTEL_POST',
            trackingNumber: '9214490374008505030947',
          }],
        },
      }),
    });

    await expect(getTrackingAdapter('LNG_GROUP').fetchTrackingByExternalOrderId('113-6964403-3922666', {
      credential: {
        baseUrl: 'https://fulfillment.lngmerch.co',
        accessToken: 'api-key',
      },
    })).resolves.toEqual({
      provider: 'LNG_GROUP',
      externalOrderId: '113-6964403-3922666',
      vendorExternalOrderId: '',
      carrier: 'VIETTEL_POST',
      trackingNumber: '9214490374008505030947',
      trackingUrl: '',
      vendorStatus: 'IN_TRANSIT',
      rawStatus: 'IN_TRANSIT',
      shippedAt: '',
      reportedShippedAt: '',
      vendorShipDate: '',
    });

    expect(lngGroupAdapter.normalizeLngGroupTracking('113-6964403-3922666', {
      data: { packages: [] },
    })).toMatchObject({ trackingNumber: '', carrier: '' });

    expect(lngGroupAdapter.normalizeLngGroupTracking('113-6964403-3922666', {
      data: { packages: [{ trackingNumber: '9214490374008505030947', shippedAt: null, shipDate: '2026-12-04' }] },
    })).toMatchObject({ shippedAt: '2026-12-04', reportedShippedAt: '', vendorShipDate: '2026-12-04' });
  });

  test('uses MangoTee tracking event created_at for shippedAt', () => {
    expect(mangoteeAdapter.normalizeMangoteeTracking('AMZ-2', {
      data: {
        order_id: 'AMZ-2',
        updated_at: '2026-11-06T15:00:00Z',
        events: [{
          created_at: '2026-11-05T12:30:00Z',
          carrier: 'USPS',
          tracking_number: '9400111899',
          tracking_status: 'in_transit',
        }],
      },
    })).toMatchObject({ shippedAt: '2026-11-05T12:30:00Z' });
  });

  test('fetches Merchfox order tracking with configured API credentials', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: {
          status: 'SHIPPED',
          tracking: { carrier: 'USPS', shippingMethod: 'USPS Priority Mail', number: '9400111899', url: 'https://track.example/9400111899' },
        },
      }),
    });

    await expect(getTrackingAdapter('MERCHFOX').fetchTrackingByExternalOrderId('AMZ-1', {
      credential: {
        baseUrl: 'https://api.merchfox.example',
        apiKey: 'app-key',
        apiSecret: 'app-secret',
      },
    })).resolves.toEqual({
      provider: 'MERCHFOX',
      externalOrderId: 'AMZ-1',
      vendorShipMethod: 'USPS Priority Mail',
      carrier: 'USPS',
      trackingNumber: '9400111899',
      trackingUrl: 'https://track.example/9400111899',
      vendorStatus: 'SHIPPED',
      rawStatus: 'SHIPPED',
    });

    expect(String(global.fetch.mock.calls[0][0])).toBe('https://api.merchfox.example/api/v1/orders/AMZ-1');
  });

  test('normalizes Printway order list tracking payload', () => {
    const result = normalizePrintwayTracking('4095267035', {
      data: [{
        order_name: '4095267035',
        trackings: [{
          trackingNumber: '9214490416422001622522',
          trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=9214490416422001622522',
          carrierName: 'USPS',
        }],
      }],
    });

    expect(result).toEqual({
      provider: 'PRINTWAY',
      externalOrderId: '4095267035',
      carrier: 'USPS',
      trackingNumber: '9214490416422001622522',
      trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=9214490416422001622522',
      vendorStatus: '',
      rawStatus: '',
    });
  });

  test('returns Printway fetch adapter for provider aliases', () => {
    expect(getTrackingAdapter('print way').fetchTrackingByExternalOrderId).toEqual(expect.any(Function));
  });

  test('builds Printway order lookup date range from current time by default', () => {
    const result = printwayAdapter.buildPrintwayOrderListBody(
      '4095267035',
      new Date('2026-07-17T00:00:00.000Z'),
    );

    expect(result).toEqual({
      created_at_min: '2024-07-17 00:00:00',
      created_at_max: '2026-07-17 00:00:00',
      limit: 1,
      page: 1,
      search: '4095267035',
    });
  });

  test('builds Printway order lookup date range from normalized recheck dates', () => {
    const result = printwayAdapter.buildPrintwayOrderListBody('4095267035', {
      dateFrom: new Date('2026-06-01T00:00:00.000Z'),
      dateTo: new Date('2026-07-17T23:59:59.999Z'),
    });

    expect(result).toMatchObject({
      created_at_min: '2026-06-01 00:00:00',
      created_at_max: '2026-07-17 23:59:59',
      search: '4095267035',
    });
  });

  test('normalizes Lenful tracking payload by exact order number', () => {
    const result = normalizeLenfulTracking('111-9039002-8646662', {
      data: [
        {
          order_number: '111-9039002-8646662-X',
          company: 'UPS',
          number: 'NEARMATCH123456',
          status: 'Shipped',
        },
        {
          order_number: '111-9039002-8646662',
          company: '',
          translation: { name: 'USPS' },
          number: '9214490411387004216060',
          status: 'NoActive',
        },
      ],
    });

    expect(result).toEqual({
      provider: 'LENFUL',
      externalOrderId: '111-9039002-8646662',
      carrier: 'USPS',
      trackingNumber: '9214490411387004216060',
      trackingUrl: '',
      vendorStatus: 'NOACTIVE',
      rawStatus: 'NoActive',
    });
  });

  test('does not use an unrelated Lenful row when the requested order is absent', () => {
    expect(normalizeLenfulTracking('111-9039002-8646662', {
      data: [{ order_number: 'OTHER-ORDER', company: 'UPS', number: 'WRONG-TRACKING', status: 'Shipped' }],
    })).toMatchObject({
      externalOrderId: '111-9039002-8646662', carrier: '', trackingNumber: '', trackingUrl: '', vendorStatus: '', rawStatus: '',
    });
  });

  test('does not use an unrelated Printway row when the requested order is absent', () => {
    expect(normalizePrintwayTracking('4095267035', {
      data: [{ order_name: 'OTHER-ORDER', trackings: [{ carrierName: 'UPS', trackingNumber: 'WRONG-TRACKING' }] }],
    })).toMatchObject({
      externalOrderId: '4095267035', carrier: '', trackingNumber: '', trackingUrl: '', vendorStatus: '', rawStatus: '',
    });
  });

  test('does not use an unrelated Merchize row when the requested external order is absent', () => {
    expect(merchizeAdapter.normalizeMerchizeTracking('AMZ-100', {
      data: [{ external_number: 'AMZ-OTHER', tracking_company: 'UPS', tracking_number: 'WRONG-TRACKING', status: 'fulfilled' }],
    })).toMatchObject({
      externalOrderId: 'AMZ-100', carrier: '', trackingNumber: '', trackingUrl: '', vendorStatus: '', rawStatus: '',
    });
  });

  test('fetches Merchize tracking through the bulk tracking endpoint', async () => {
    let requestBody = '';
    const request = new EventEmitter();
    request.write = jest.fn((chunk) => { requestBody += chunk; });
    request.end = jest.fn();
    jest.spyOn(https, 'request').mockImplementation((_url, _options, callback) => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = jest.fn();
      callback(response);
      process.nextTick(() => {
        response.emit('data', JSON.stringify({
          success: true,
          data: [{ external_number: 'AMZ-100', code: 'RY-123', tracking_company: 'USPS', tracking_number: '9400' }],
        }));
        response.emit('end');
      });
      return request;
    });

    await expect(merchizeAdapter.fetchTrackingByExternalOrderId('AMZ-100', {
      credential: {
        baseUrl: 'https://api.merchize.example',
        accessToken: 'token',
        metadata: { identifier: 'lng' },
      },
    })).resolves.toMatchObject({ carrier: 'USPS', trackingNumber: '9400' });

    expect(String(https.request.mock.calls[0][0])).toBe(
      'https://api.merchize.example/order/external/orders/list-orders-tracking',
    );
    expect(https.request.mock.calls[0][1]).toMatchObject({
      method: 'POST',
    });
    expect(requestBody).toBe(JSON.stringify({
      orders: [{ code: '', external_number: 'AMZ-100', identifier: 'lng' }],
    }));
  });

  test('falls back to order detail when Merchize tracking indicates unfulfilled or cancelled', async () => {
    jest.spyOn(https, 'request').mockImplementation((url, _options, callback) => {
      const request = new EventEmitter();
      request.write = jest.fn();
      request.end = jest.fn();
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = jest.fn();
      callback(response);
      process.nextTick(() => {
        if (String(url).includes('list-orders-tracking')) {
          response.emit('data', JSON.stringify({
            success: false,
            message: 'Order has not fulfilled. Code: RM-27879-68429',
          }));
        } else if (String(url).includes('list-orders-detail')) {
          response.emit('data', JSON.stringify({
            success: true,
            data: [{
              code: 'RM-27879-68429',
              external_number: 'AMZ-100',
              order_status: 'cancelled_production',
              shipment_statuses: [],
            }],
          }));
        }
        response.emit('end');
      });
      return request;
    });

    await expect(merchizeAdapter.fetchTrackingByExternalOrderId('AMZ-100', {
      credential: {
        baseUrl: 'https://api.merchize.example',
        accessToken: 'token',
      },
    })).resolves.toMatchObject({
      provider: 'MERCHIZE',
      externalOrderId: 'AMZ-100',
      vendorStatus: 'CANCELLED_PRODUCTION',
      rawStatus: 'cancelled_production',
      trackingNumber: '',
    });
  });

  test('returns Lenful fetch adapter for provider aliases', () => {
    expect(getTrackingAdapter('lenful').fetchTrackingByExternalOrderId).toEqual(expect.any(Function));
  });

  test('Printway adapter requires configured base url and token', async () => {
    const oldBaseUrl = process.env.PRINTWAY_API_BASE_URL;
    const oldToken = process.env.PRINTWAY_ACCESS_TOKEN;
    delete process.env.PRINTWAY_API_BASE_URL;
    delete process.env.PRINTWAY_ACCESS_TOKEN;

    await expect(getTrackingAdapter('PRINTWAY').fetchTrackingByExternalOrderId('4095267035'))
      .rejects.toThrow('PRINTWAY tracking credentials are not configured');

    if (oldBaseUrl) process.env.PRINTWAY_API_BASE_URL = oldBaseUrl;
    if (oldToken) process.env.PRINTWAY_ACCESS_TOKEN = oldToken;
  });

  test('Lenful adapter requires configured base url and token', async () => {
    const oldBaseUrl = process.env.LENFUL_API_BASE_URL;
    const oldToken = process.env.LENFUL_ACCESS_TOKEN;
    delete process.env.LENFUL_API_BASE_URL;
    delete process.env.LENFUL_ACCESS_TOKEN;

    await expect(getTrackingAdapter('LENFUL').fetchTrackingByExternalOrderId('111-9039002-8646662'))
      .rejects.toThrow('LENFUL tracking credentials are not configured');

    if (oldBaseUrl) process.env.LENFUL_API_BASE_URL = oldBaseUrl;
    if (oldToken) process.env.LENFUL_ACCESS_TOKEN = oldToken;
  });

  test('tracking adapters never fall back to shared environment credentials', async () => {
    process.env.MERCHIZE_API_BASE_URL = 'https://shared-env.invalid';
    process.env.MERCHIZE_ACCESS_TOKEN = 'shared-token';
    await expect(getTrackingAdapter('MERCHIZE').fetchTrackingByExternalOrderId('MZ-1'))
      .rejects.toThrow('MERCHIZE tracking credentials are not configured');
    delete process.env.MERCHIZE_API_BASE_URL;
    delete process.env.MERCHIZE_ACCESS_TOKEN;
  });
});

describe('vendor order package selection', () => {
  const codes = ['940000000001', '940000000002'];
  test.each([
    ['Printway', () => normalizePrintwayTracking('A', { data: [{ order_name: 'A', trackings: codes.map(trackingNumber => ({ trackingNumber })) }] })],
    ['Lenful', () => normalizeLenfulTracking('A', { data: codes.map(number => ({ order_number: 'A', number })) })],
    ['LNG Group', () => lngGroupAdapter.normalizeLngGroupTracking('A', { packages: codes.map(trackingNumber => ({ trackingNumber })) })],
    ['Merchize', () => merchizeAdapter.normalizeMerchizeOrderDetail('A', { data: [{ external_number: 'A', shipment_statuses: codes.map(tracking_number => ({ tracking_number })) }] })],
    ['MangoTee', () => mangoteeAdapter.normalizeMangoteeTracking('A', { events: codes.map(tracking_number => ({ tracking_number })) })],
  ])('%s requires manual allocation for conflicting codes', (_, normalize) => {
    expect(normalize).toThrow(expect.objectContaining({ manualAllocation: true }));
  });

  test('Merchfox rejects conflicting tracking records', async () => {
    const response = { code: 0, data: { tracking: codes.map(number => ({ number })) } };
    const mock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => response });
    try {
      await expect(getTrackingAdapter('MERCHFOX').fetchTrackingByExternalOrderId('A', {
        credential: { baseUrl: 'https://test.invalid', apiKey: 'key', apiSecret: 'secret' },
      })).rejects.toMatchObject({ manualAllocation: true });
    } finally { mock.mockRestore(); }
  });

  test('LNG Group ignores voided packages even when listed first', () => {
    const packages = [{ trackingNumber: codes[0], status: 'VOIDED' }, { trackingNumber: codes[1], shipDate: '2026-12-04' }];
    expect(lngGroupAdapter.normalizeLngGroupTracking('A', { packages })).toMatchObject({
      trackingNumber: codes[1], vendorShipDate: '2026-12-04',
    });
  });
  test('duplicate Lenful numbers and empty rows resolve to the tracked row', () => {
    const data = ['', codes[0], codes[0]].map(number => ({ order_number: 'A', number }));
    expect(normalizeLenfulTracking('A', { data }).trackingNumber).toBe(codes[0]);
  });
});
