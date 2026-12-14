const { Readable } = require('node:stream');
jest.mock('../../../src/shared/network/safeRemoteFetchStream', () => ({ safeRemoteFetchStream: jest.fn() }));
const { safeRemoteFetchStream } = require('../../../src/shared/network/safeRemoteFetchStream');
const adapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/merchize.adapter');

describe('merchize submit adapter', () => {
  test('rejects a failed import inside a successful API envelope', async () => {
    const body = { success: true, data: { status: 'failed', error: 'Order is duplicated' } };
    global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => body });
    await expect(adapter.submitPayload(adapter.buildPayload(submission), {
      credential: { baseUrl: 'https://merchize.example', accessToken: 'token' },
    })).rejects.toMatchObject({ statusCode: 409, details: { response: body, message: 'Order is duplicated' } });
  });
  const submission = {
    id: '660000000000000000120001',
    orderItemId: '660000000000000000120004',
    payloadSnapshot: {
      orderSnapshot: {
        shippingAddress: {
          name: 'Jane Buyer',
          addressLine1: '123 Main St',
          addressLine2: 'Apt 2',
          city: 'Boise',
          stateOrProvinceCode: 'ID',
          postalCode: '83701',
          countryCode: 'US',
          email: 'jane@example.com',
          phone: '1234567890',
        },
      },
      orderItemSnapshot: {
        externalOrderId: '113-TEST-ORDER',
        title: 'Senior Mom Shirt',
        productImageUrl: 'https://cdn.example/mockup.jpg',
      },
      vendorCostCenter: {
        sku: 'MZ-SKU-M-BLACK',
        standardSize: 'M',
        standardColor: 'Black',
      },
      fulfillQty: 2,
      fileChecks: [{
        slotKey: 'FRONT',
        outputAssetId: '660000000000000000120013',
      }],
    },
  };

  beforeEach(() => {
    global.fetch = jest.fn();
    process.env.MERCHIZE_API_BASE_URL = 'https://merchize.example/bo-api';
    process.env.MERCHIZE_ACCESS_TOKEN = 'token';
    process.env.API_PUBLIC_BASE_URL = 'https://api.example.com';
  });

  afterEach(() => {
    delete global.fetch;
    delete process.env.MERCHIZE_API_BASE_URL;
    delete process.env.MERCHIZE_ACCESS_TOKEN;
    delete process.env.API_PUBLIC_BASE_URL;
  });

  test('builds Merchize external order payload from submission snapshot', () => {
    const payload = adapter.buildPayload(submission);

    expect(payload).toMatchObject({
      order_id: '113-TEST-ORDER',
      shipping_info: {
        full_name: 'Jane Buyer',
        address_1: '123 Main St',
        address_2: 'Apt 2',
        city: 'Boise',
        state: 'ID',
        postcode: '83701',
        country: 'US',
        email: 'jane@example.com',
        phone: '1234567890',
      },
      items: [{
        name: 'Senior Mom Shirt',
        product_id: 'MZ-SKU-M-BLACK',
        sku: 'MZ-SKU-M-BLACK',
        merchize_sku: 'MZ-SKU-M-BLACK',
        quantity: 2,
        image: 'https://cdn.example/mockup.jpg',
        design_front: 'https://api.example.com/api/media/assets/660000000000000000120013/download',
        attributes: [
          { name: 'product', option: 'Senior Mom Shirt' },
          { name: 'Color', option: 'Black' },
          { name: 'Size', option: 'M' },
        ],
      }],
    });
  });

  test('keeps the external order id when an idempotency key is provided', () => {
    expect(adapter.buildPayload(submission, {
      idempotencyKey: 'vendor-submission:internal-key',
    }).order_id).toBe('113-TEST-ORDER');
  });

  test.each([false, true])('sends distinct front and back artwork (bundled=%s)', (bundled) => {
    const snapshot = {
      ...submission.payloadSnapshot,
      fileChecks: [
        { slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front.png' },
        { slotKey: 'BACK', outputVendorUrl: 'https://cdn.example/back.png' },
      ],
    };
    const payload = adapter.buildPayload({ ...submission, payloadSnapshot: bundled
      ? { ...snapshot, bundledItems: [snapshot] } : snapshot });
    expect(payload.items[0]).toMatchObject({
      design_front: 'https://cdn.example/front.png',
      design_back: 'https://cdn.example/back.png',
    });
  });

  test('does not copy front artwork into a missing back slot', () => {
    const payload = adapter.buildPayload({ ...submission, payloadSnapshot: {
      ...submission.payloadSnapshot,
      fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front.png' }],
    } });
    expect(payload.items[0].design_back).toBeNull();
  });

  test('uses the persisted retry order id for Merchize', () => {
    expect(adapter.buildPayload({
      ...submission,
      payloadSnapshot: {
        ...submission.payloadSnapshot,
        merchizeExternalOrderId: '113-TEST-ORDER-R2',
      },
    }).order_id).toBe('113-TEST-ORDER-R2');
  });

  test('validates missing required Merchize payload fields before POST', () => {
    const payload = adapter.buildPayload({
      ...submission,
      payloadSnapshot: {
        ...submission.payloadSnapshot,
        orderItemSnapshot: { externalOrderId: '113-TEST-ORDER' },
        vendorCostCenter: {},
        fileChecks: [],
      },
    });

    expect(() => adapter.validatePayload(payload)).toThrow(/image/);
  });

  test.each([
    ['shipping address', (payload) => { payload.shipping_info.address_1 = ''; }, /shipping_info\.address_1/],
    ['vendor SKU', (payload) => {
      payload.items[0].merchize_sku = null;
      payload.items[0].product_id = null;
      payload.items[0].sku = null;
    }, /merchize_sku/],
    ['product image', (payload) => { payload.items[0].image = null; }, /items\[0\]\.image/],
    ['scaled design', (payload) => { payload.items[0].design_front = null; }, /items\[0\]\.design_front/],
  ])('rejects a missing %s before POST', (_name, mutate, expected) => {
    const payload = adapter.buildPayload(submission);
    mutate(payload);

    expect(() => adapter.validatePayload(payload)).toThrow(expected);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('reports missing shipping address as a validation error', () => {
    const payload = adapter.buildPayload(submission);
    payload.shipping_info.address_1 = '';
    let thrown;

    try {
      adapter.validatePayload(payload);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });


  test.each([10_000_000, 10_000_001])('checks the byte limit on the artwork fallback used as the product image (%s bytes)', async (size) => {
    const snapshot = {
      ...submission.payloadSnapshot,
      orderItemSnapshot: { ...submission.payloadSnapshot.orderItemSnapshot, productImageUrl: null },
    };
    const payload = adapter.buildPayload({ ...submission, payloadSnapshot: snapshot });
    const getAsset = jest.fn().mockResolvedValue({ size });
    if (size > 10_000_000) {
      await expect(adapter.validateImageSizes(payload, snapshot, getAsset))
        .rejects.toMatchObject({ statusCode: 400, details: { field: 'items[0].image', maxBytes: 10_000_000 } });
    } else {
      await expect(adapter.validateImageSizes(payload, snapshot, getAsset)).resolves.toBeUndefined();
    }
    expect(getAsset).toHaveBeenCalledWith(snapshot.fileChecks[0].outputAssetId);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('checks the final CDN image when it is different from the print artwork', async () => {
    const snapshot = {
      ...submission.payloadSnapshot,
      orderItemSnapshot: { ...submission.payloadSnapshot.orderItemSnapshot, productImageUrl: 'https://m.media-amazon.com/image.png' },
    };
    const payload = adapter.buildPayload({ ...submission, payloadSnapshot: snapshot });
    const getAsset = jest.fn();
    safeRemoteFetchStream.mockResolvedValueOnce({ stream: Readable.from([]), metadata: { contentLength: 10_000_001 } });
    await expect(adapter.validateImageSizes(payload, snapshot, getAsset)).rejects.toThrow('10 MB');
    expect(getAsset).not.toHaveBeenCalled();
    expect(safeRemoteFetchStream).toHaveBeenCalledWith(payload.items[0].image, expect.objectContaining({ maxBytes: 10_000_000 }));
  });

  test('finds an import error using the exact receipt and strips the signed URL', async () => {
    global.fetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { importers: [
      { _id: 'old-receipt', status: 'done' },
      { _id: 'current-receipt', status: 'failed', error: 'Creating product failed. The image size must not exceed 10MB. https://files.example/art?secret=hidden' },
    ] } }) });
    await expect(adapter.fetchImportResult('current-receipt', {
      credential: { baseUrl: 'https://merchize.example', accessToken: 'token' },
      reference: '113-TEST-ORDER',
    })).resolves.toEqual({ status: 'failed', failureReason: 'Merchize image must not exceed 10 MB' });
    expect(new URL(global.fetch.mock.calls[0][0]).searchParams.get('external_number')).toBe('113-TEST-ORDER');
  });

  test('submits payload with bearer token and returns external id', async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { _id: 'MZ-ID-1', data: { order_id: '113-TEST-ORDER' } } }),
      text: async () => '',
    });

    const payload = adapter.buildPayload(submission);
    const result = await adapter.submitPayload(payload, {
      credential: {
        baseUrl: 'https://merchize.example/bo-api',
        pushOrderEndpointUrl: 'https://merchize.example/custom/orders',
        accessToken: 'token',
      },
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://merchize.example/custom/orders',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
        }),
      }),
    );
    expect(result).toMatchObject({
      provider: 'MERCHIZE',
      externalId: 'MZ-ID-1',
      importPending: true,
      response: { success: true },
    });
  });
});
