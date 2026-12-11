const adapter = require('../../../src/modules/vendorSubmission/services/submitAdapters/mangotee.adapter');

describe('MangoTee submit adapter', () => {
  const submission = {
    id: 'submission-1',
    orderItemId: 'item-1',
    payloadSnapshot: {
      externalOrderId: '111-7258289-0765048',
      orderSnapshot: {
        shippingAddress: {
          name: 'John Doe',
          addressLine1: '1 Main St',
          city: 'Austin',
          stateOrProvince: 'TX',
          postalCode: '78701',
          countryCode: 'US',
        },
      },
      orderItemSnapshot: { quantity: 1 },
      vendorCostCenter: { sku: 'G05000AIG000M' },
      fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front.png' }],
    },
  };

  test('builds the MangoV3 create-order shape', () => {
    const payload = adapter.buildPayload(submission, { idempotencyKey: 'vendor-submission:very-long-internal-key' });

    expect(payload).toMatchObject({
      order_id: '111-7258289-0765048',
      first_name: 'John',
      last_name: 'Doe',
      country: 'US',
      shipping_method: 'standard',
      items: [{
        sku: 'G05000AIG000M',
        quantity: 1,
        print_files: [{ key: 'front', url: 'https://cdn.example/front.png' }],
      }],
    });
    expect(payload).not.toHaveProperty('preferred_carrier');
    expect(() => adapter.validatePayload(payload)).not.toThrow();
  });

  test('preserves the selected variant SKU and omits a legacy order-level production line', () => {
    const payload = adapter.buildPayload({
      ...submission,
      payloadSnapshot: {
        ...submission.payloadSnapshot,
        mangoteeProductionLineId: 'ORM1',
        vendorCostCenter: { sku: 'CTS-AC-0008' },
      },
    });

    expect(payload.items[0].sku).toBe('CTS-AC-0008');
    expect(payload).not.toHaveProperty('production_line_id');
  });

  test('builds multi-item payload when bundledItems are present', () => {
    const multiItemSubmission = {
      ...submission,
      payloadSnapshot: {
        ...submission.payloadSnapshot,
        bundledItems: [
          {
            orderItemSnapshot: { quantity: 1 },
            vendorCostCenter: { sku: 'UNGSBH00S' },
            fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front1.png' }],
          },
          {
            orderItemSnapshot: { quantity: 2 },
            vendorCostCenter: { sku: 'UNGS3F00M' },
            fileChecks: [{ slotKey: 'FRONT', outputVendorUrl: 'https://cdn.example/front2.png' }],
          },
        ],
      },
    };

    const payload = adapter.buildPayload(multiItemSubmission);
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0]).toMatchObject({
      sku: 'UNGSBH00S',
      quantity: 1,
      print_files: [{ key: 'front', url: 'https://cdn.example/front1.png' }],
    });
    expect(payload.items[1]).toMatchObject({
      sku: 'UNGS3F00M',
      quantity: 2,
      print_files: [{ key: 'front', url: 'https://cdn.example/front2.png' }],
    });
    expect(() => adapter.validatePayload(payload)).not.toThrow();
  });

  test('rejects an internal cost-center code when vendor SKU is missing', () => {
    const payload = adapter.buildPayload({ ...submission, payloadSnapshot: {
      ...submission.payloadSnapshot, vendorCostCenter: { code: 'PRODUCT_1717_M_LIGHT_GREEN_CCBTH700M' },
    } });
    expect(() => adapter.validatePayload(payload)).toThrow('items[0].sku');
  });

  test('submits with the configured vendor API key', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: true, data: { order_id: 'mango-1' } }),
    });

    const result = await adapter.submitPayload(adapter.buildPayload(submission), {
      credential: { baseUrl: 'https://v3.mangoteeprints.com/api/public/v1', accessToken: 'secret' },
    });

    expect(result).toMatchObject({ provider: 'MANGOTEE', externalId: 'mango-1' });
    expect(fetch).toHaveBeenCalledWith(
      'https://v3.mangoteeprints.com/api/public/v1/orders',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-API-Key': 'secret' }) }),
    );
  });
});
