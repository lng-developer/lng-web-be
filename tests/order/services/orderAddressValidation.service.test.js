jest.mock('../../../src/modules/order/services/autoCase.service', () => ({
  getAutoCaseMode: jest.fn(() => 'off'),
  reconcileOrderCase: jest.fn(),
  reconcileOrderCases: jest.fn(),
  cancelOperationalCases: jest.fn(),
}));
const autoCase = require('../../../src/modules/order/services/autoCase.service');
const mockSession = {
  withTransaction: jest.fn(async (work) => work()),
  endSession: jest.fn(),
};
jest.mock('mongoose', () => ({
  ...jest.requireActual('mongoose'),
  startSession: jest.fn(async () => mockSession),
}));

jest.mock('../../../src/shared/clients/smartyClient', () => ({
  validateUsStreetAddress: jest.fn(),
}));
jest.mock('../../../src/shared/clients/uspsAddressClient', () => ({
  validateUsAddress: jest.fn(),
}));
jest.mock('../../../src/shared/utils/distributedLock', () => ({
  withDistributedLock: jest.fn(jest.requireActual('../../../src/shared/utils/distributedLock').withDistributedLock),
}));

jest.mock('../../../src/modules/order/repositories/order.repository', () => ({
  findById: jest.fn(),
  updateAddressValidation: jest.fn(),
  updateShippingAddress: jest.fn(),
}));

jest.mock('../../../src/modules/order/repositories/addressValidationCache.repository', () => {
  const actual = jest.requireActual('../../../src/modules/order/repositories/addressValidationCache.repository');
  return {
    ...actual,
    findByKey: jest.fn(async () => null),
    upsertCache: jest.fn(async () => null),
    recordHit: jest.fn(async () => null),
  };
});

jest.mock('../../../src/modules/order/services/orderTimeline.service', () => ({
  appendTimeline: jest.fn(),
}));

jest.mock('../../../src/modules/order/services/orderCase.service', () => ({
  ensureOpenOrderCase: jest.fn(),
  resolveOpenOrderCaseByType: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderProductionRecheck.service', () => ({
  recheckProductionForOrder: jest.fn(),
}));

jest.mock('../../../src/modules/production/public', () => ({
  syncOrderAddressSnapshot: jest.fn(),
}));
jest.mock('../../../src/modules/order/services/orderWorkbenchProjection.service', () => ({
  updateOrderWorkbenchOrder: jest.fn(),
}));
jest.mock('../../../src/modules/audit/public', () => ({ record: jest.fn() }));

const smartyClient = require('../../../src/shared/clients/smartyClient');
const uspsAddressClient = require('../../../src/shared/clients/uspsAddressClient');
const orderRepository = require('../../../src/modules/order/repositories/order.repository');
const orderTimelineService = require('../../../src/modules/order/services/orderTimeline.service');
const orderCaseService = require('../../../src/modules/order/services/orderCase.service');
const orderProductionRecheckService = require('../../../src/modules/order/services/orderProductionRecheck.service');
const productionPublic = require('../../../src/modules/production/public');
const orderWorkbenchProjectionService = require('../../../src/modules/order/services/orderWorkbenchProjection.service');
const auditPublic = require('../../../src/modules/audit/public');
const addressValidationCacheRepository = require('../../../src/modules/order/repositories/addressValidationCache.repository');
const service = require('../../../src/modules/order/services/orderAddressValidation.service');

describe('orderAddressValidation.service', () => {
  const orderId = '660000000000000000000301';
  const updatedAt = new Date('2026-07-29T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    autoCase.getAutoCaseMode.mockReturnValue('off');
    delete process.env.ADDRESS_VALIDATION_PROVIDER;
    orderRepository.findById.mockReset();
    orderCaseService.resolveOpenOrderCaseByType.mockReset();
    addressValidationCacheRepository.findByKey.mockResolvedValue(null);
    addressValidationCacheRepository.upsertCache.mockResolvedValue({});
    addressValidationCacheRepository.recordHit.mockResolvedValue({});
    orderRepository.findById.mockResolvedValue({
      _id: orderId,
      shopId: '660000000000000000000201',
      shippingAddress: {
        name: 'Buyer',
        addressLine1: '102 BLUEBONNET CIR',
        addressLine2: null,
        city: 'SUNNYVALE',
        stateOrProvince: 'TEXAS',
        postalCode: '75182-5007',
        countryCode: 'US',
      },
      externalData: {},
      addressValidationStatus: 'NOT_CHECKED',
      updatedAt,
    });
    orderRepository.updateAddressValidation.mockImplementation(async (id, patch) => ({
      _id: id,
      shopId: '660000000000000000000201',
      ...patch,
    }));
    orderRepository.updateShippingAddress.mockImplementation(async (id, patch) => ({
      _id: id,
      shopId: '660000000000000000000201',
      ...patch,
    }));
    orderTimelineService.appendTimeline.mockResolvedValue({});
  });

  test('live override clears only system address keys in the address transaction', async () => {
    autoCase.getAutoCaseMode.mockReturnValue('live');
    const afterCommit = jest.fn();
    autoCase.reconcileOrderCases.mockResolvedValue(Object.assign([], { afterCommit }));
    await service.overrideAddressValidation(orderId, { reason: 'Confirmed' });
    const [signals, options] = autoCase.reconcileOrderCases.mock.calls[0];
    expect(options.session).toBe(mockSession);
    expect(signals).toHaveLength(3);
    expect(signals.every(s => s.state === 'CLEARED' && s.scopeId === orderId)).toBe(true);
    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();
    expect(afterCommit).toHaveBeenCalledTimes(1);
  });

  test('exhausted provider errors are scoped to the checked address and never copied into case data', async () => {
    autoCase.getAutoCaseMode.mockReturnValue('live');
    smartyClient.validateUsStreetAddress.mockRejectedValue(Object.assign(new Error('secret'), { code: 'SMARTY_REQUEST_FAILED' }));
    const error = await service.validateAddress(orderId).catch(e => e);
    await service.recordAddressFailure(orderId, error);
    expect(autoCase.reconcileOrderCases).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ reasonCode: 'ADDRESS_API_FAILED', state: 'ACTIVE' }),
    ]), expect.objectContaining({ session: mockSession }));
    expect(JSON.stringify(autoCase.reconcileOrderCases.mock.calls[0][0])).not.toContain('secret');
    const current = await orderRepository.findById(orderId);
    orderRepository.findById.mockResolvedValueOnce({ ...current, shippingAddress: { ...current.shippingAddress, city: 'Other' } });
    await service.recordAddressFailure(orderId, error);
    expect(autoCase.reconcileOrderCases).toHaveBeenCalledTimes(1);
  });

  test('valid smarty candidate marks address valid and normalizes shipping address', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValue([
      {
        delivery_line_1: '102 Bluebonnet Cir',
        last_line: 'Sunnyvale TX 75182-5007',
        components: {
          city_name: 'Sunnyvale',
          state_abbreviation: 'TX',
          zipcode: '75182',
          plus4_code: '5007',
        },
        analysis: {
          enhanced_match: 'postal-match',
          dpv_match_code: 'Y',
        },
      },
    ]);

    const result = await service.validateAddress(orderId);

    expect(smartyClient.validateUsStreetAddress).toHaveBeenCalledWith(expect.objectContaining({
      addressLine1: '102 BLUEBONNET CIR',
    }));
    expect(orderRepository.updateAddressValidation).toHaveBeenCalledWith(orderId, expect.objectContaining({
      addressValidationStatus: 'VALID',
      shippingAddress: expect.objectContaining({
        addressLine1: '102 Bluebonnet Cir',
        city: 'Sunnyvale',
        stateOrProvinceCode: 'TX',
        postalCode: '75182-5007',
      }),
      'externalData.addressValidation': expect.objectContaining({
        provider: 'smarty',
        status: 'VALID',
      }),
    }), {
      session: mockSession,
      expectedShippingAddress: expect.objectContaining({ addressLine1: '102 BLUEBONNET CIR' }),
      expectedAddressValidationStatus: 'NOT_CHECKED',
    });
    expect(result.addressValidationStatus).toBe('VALID');
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      shopId: '660000000000000000000201',
      eventType: 'ADDRESS_VALIDATED',
    }), { session: mockSession });
    expect(productionPublic.syncOrderAddressSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      _id: orderId,
      addressValidationStatus: 'VALID',
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ORDER_ADDRESS_VALIDATED',
      source: 'SYSTEM',
      changes: { fields: ['addressValidationStatus', 'shippingAddress'] },
      metadata: { status: 'VALID', skipped: false },
    }), { session: mockSession });
  });

  test('USPS provider marks DPV-confirmed address valid and normalizes shipping address', async () => {
    process.env.ADDRESS_VALIDATION_PROVIDER = 'usps';
    uspsAddressClient.validateUsAddress.mockResolvedValue({
      address: {
        streetAddress: '102 Bluebonnet Cir',
        city: 'Sunnyvale',
        state: 'TX',
        ZIPCode: '75182',
        ZIPPlus4: '5007',
        DPVConfirmationIndicator: 'Y',
      },
    });

    const result = await service.validateAddress(orderId);

    expect(uspsAddressClient.validateUsAddress).toHaveBeenCalledWith(expect.objectContaining({
      addressLine1: '102 BLUEBONNET CIR',
    }));
    expect(smartyClient.validateUsStreetAddress).not.toHaveBeenCalled();
    expect(result.addressValidationStatus).toBe('VALID');
    expect(orderRepository.updateAddressValidation).toHaveBeenCalledWith(orderId, expect.objectContaining({
      addressValidationStatus: 'VALID',
      shippingAddress: expect.objectContaining({ postalCode: '75182-5007' }),
      'externalData.addressValidation': expect.objectContaining({ provider: 'usps', status: 'VALID' }),
    }), expect.any(Object));
  });

  test('non-US address skips Smarty, remains not checked, and syncs production', async () => {
    const shopId = '660000000000000000000201';
    orderRepository.findById.mockResolvedValueOnce({
      _id: orderId,
      shopId,
      shippingAddress: { countryCode: 'CA', addressLine1: '1 Main St' },
      externalData: {},
      updatedAt,
    });

    const result = await service.validateAddress(orderId);

    expect(smartyClient.validateUsStreetAddress).not.toHaveBeenCalled();
    expect(result.addressValidationStatus).toBe('NOT_CHECKED');
    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();
    expect(productionPublic.syncOrderAddressSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ addressValidationStatus: 'NOT_CHECKED' }),
    );
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ORDER_ADDRESS_VALIDATED',
      changes: { fields: ['addressValidationStatus'] },
      metadata: { status: 'NOT_CHECKED', skipped: true },
    }), { session: mockSession });
  });

  test('does not audit a validation result that was not persisted', async () => {
    orderRepository.updateAddressValidation.mockResolvedValueOnce(null);

    await expect(service.validateAddress(orderId)).rejects.toMatchObject({ statusCode: 409 });
    expect(auditPublic.record).not.toHaveBeenCalled();
    expect(productionPublic.syncOrderAddressSnapshot).not.toHaveBeenCalled();
    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();
  });

  test.each([
    ['unrelated order status update', false, false, true],
    ['shipping address update', true, false, false],
    ['manual validation override', false, true, false],
  ])('validation handles concurrent %s', async (_label, addressChanged, overridden, succeeds) => {
    const original = await orderRepository.findById(orderId);
    const current = {
      ...original,
      updatedAt: new Date(updatedAt.getTime() + 1000),
      shippingAddress: {
        ...original.shippingAddress,
        ...(addressChanged ? { city: 'Austin' } : {}),
      },
      addressValidationStatus: overridden ? 'OVERRIDDEN' : original.addressValidationStatus,
    };
    smartyClient.validateUsStreetAddress.mockResolvedValueOnce([
      { analysis: { enhanced_match: 'postal-match' } },
    ]);
    // Exercise the actual repository filter through the service's persistence path.
    const Order = require('../../../src/modules/order/models/order.model');
    const actualRepository = jest.requireActual('../../../src/modules/order/repositories/order.repository');
    const { isDeepStrictEqual } = require('node:util');
    const write = jest.spyOn(Order, 'findOneAndUpdate').mockImplementation((filter, update) => ({
      lean: async () => Object.entries(filter).every(([key, value]) => (
        isDeepStrictEqual(current[key] ?? null, value)
      )) ? { ...current, ...update.$set } : null,
    }));
    orderRepository.updateAddressValidation.mockImplementationOnce(actualRepository.updateAddressValidation);
    try {
      if (succeeds) {
        await expect(service.validateAddress(orderId)).resolves.toMatchObject({ addressValidationStatus: 'VALID' });
      } else {
        await expect(service.validateAddress(orderId)).rejects.toMatchObject({ statusCode: 409 });
        expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
        expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();
      }
    } finally {
      write.mockRestore();
    }
  });

  test('valid validation resolves only ADDRESS and returns refreshed case state', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValueOnce([
      { analysis: { enhanced_match: 'postal-match' } },
    ]);
    const original = await orderRepository.findById(orderId);
    orderRepository.findById.mockResolvedValueOnce(original).mockResolvedValueOnce({
      ...original, addressValidationStatus: 'VALID', caseStatus: 'NONE',
    });
    orderCaseService.resolveOpenOrderCaseByType.mockResolvedValueOnce({ id: 'case-1' });

    const result = await service.validateAddress(orderId);

    expect(orderCaseService.resolveOpenOrderCaseByType).toHaveBeenCalledTimes(1);
    expect(orderCaseService.resolveOpenOrderCaseByType).toHaveBeenCalledWith({
      orderId, caseType: 'ADDRESS', resolutionNote: expect.any(String),
    }, {});
    expect(orderRepository.updateAddressValidation.mock.invocationCallOrder[0])
      .toBeLessThan(orderCaseService.resolveOpenOrderCaseByType.mock.invocationCallOrder[0]);
    expect(result).toMatchObject({ addressValidationStatus: 'VALID', caseStatus: 'NONE' });
    expect(orderCaseService.ensureOpenOrderCase).not.toHaveBeenCalled();
    expect(orderProductionRecheckService.recheckProductionForOrder).not.toHaveBeenCalled();
  });

  test('valid validation without an open address case does not trigger extra production rechecks', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValue([
      { analysis: { enhanced_match: 'postal-match' } },
    ]);
    orderCaseService.resolveOpenOrderCaseByType.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    await service.validateAddress(orderId);
    const result = await service.validateAddress(orderId);

    expect(result.addressValidationStatus).toBe('VALID');
    expect(orderCaseService.resolveOpenOrderCaseByType).toHaveBeenCalledTimes(2);
    expect(orderProductionRecheckService.recheckProductionForOrder).not.toHaveBeenCalled();
    expect(orderCaseService.ensureOpenOrderCase).not.toHaveBeenCalled();
  });

  test('Smarty failure leaves address cases untouched', async () => {
    smartyClient.validateUsStreetAddress.mockRejectedValueOnce(new Error('Smarty returned HTTP 402'));

    await expect(service.validateAddress(orderId)).rejects.toThrow('Smarty returned HTTP 402');
    expect(addressValidationCacheRepository.upsertCache).not.toHaveBeenCalled();

    expect(orderRepository.updateAddressValidation).not.toHaveBeenCalled();
    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();
  });

  test('case resolution failure is surfaced so validation can be retried', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValueOnce([
      { analysis: { enhanced_match: 'postal-match' } },
    ]);
    orderCaseService.resolveOpenOrderCaseByType.mockRejectedValueOnce(new Error('Case write failed'));

    await expect(service.validateAddress(orderId)).rejects.toThrow('Case write failed');
  });

  test('missing secondary marks warning and keeps original shipping address', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValue([
      {
        delivery_line_1: '1 Main St',
        components: { city_name: 'Austin', state_abbreviation: 'TX', zipcode: '78701' },
        analysis: { enhanced_match: 'postal-match;missing-secondary' },
      },
    ]);

    await service.validateAddress(orderId);

    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();

    expect(orderRepository.updateAddressValidation.mock.calls[0][1]).toEqual(expect.objectContaining({
      addressValidationStatus: 'WARNING',
    }));
    expect(orderRepository.updateAddressValidation.mock.calls[0][1]).not.toHaveProperty('shippingAddress');
    expect(orderCaseService.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      caseType: 'ADDRESS',
      severity: 'MEDIUM',
    }), { system: true });
  });

  test('no candidate marks address invalid', async () => {
    smartyClient.validateUsStreetAddress.mockResolvedValue([]);

    await service.validateAddress(orderId);

    expect(orderCaseService.resolveOpenOrderCaseByType).not.toHaveBeenCalled();

    expect(orderRepository.updateAddressValidation.mock.calls[0][1]).toEqual(expect.objectContaining({
      addressValidationStatus: 'INVALID',
      'externalData.addressValidation': expect.objectContaining({
        reason: 'No candidate returned',
      }),
    }));
    expect(orderCaseService.ensureOpenOrderCase).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      caseType: 'ADDRESS',
      severity: 'HIGH',
    }), { system: true });
  });

  test('updateShippingAddress merges address, resets validation, and appends timeline', async () => {
    const original = await orderRepository.findById(orderId);
    orderRepository.findById.mockResolvedValueOnce({ ...original, addressValidationStatus: 'OVERRIDDEN' });
    const result = await service.updateShippingAddress(orderId, {
      addressLine1: '103 Bluebonnet Cir',
      postalCode: '75182',
    });

    expect(orderRepository.updateShippingAddress).toHaveBeenCalledWith(orderId, expect.objectContaining({
      lastImportedAddressKey: addressValidationCacheRepository.computeAddressKey(original.shippingAddress),
      shippingAddress: expect.objectContaining({
        name: 'Buyer',
        addressLine1: '103 Bluebonnet Cir',
        addressLine2: null,
        postalCode: '75182',
        countryCode: 'US',
      }),
      addressValidationStatus: 'NOT_CHECKED',
      'externalData.addressValidation': expect.objectContaining({
        status: 'NOT_CHECKED',
        reason: 'Shipping address updated manually',
      }),
    }), { session: mockSession, expectedUpdatedAt: updatedAt });
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      shopId: '660000000000000000000201',
      eventType: 'SHIPPING_ADDRESS_UPDATED',
    }), { session: mockSession });
    expect(result.addressValidationStatus).toBe('NOT_CHECKED');
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(orderId, {
      addressValidationStatus: 'NOT_CHECKED',
      'order.addressValidationStatus': 'NOT_CHECKED',
      'order.shippingAddress': expect.objectContaining({ addressLine1: '103 Bluebonnet Cir' }),
    }, { source: 'ORDER_SHIPPING_ADDRESS' });
  });

  test('overrideAddressValidation marks address overridden without calling Smarty', async () => {
    const result = await service.overrideAddressValidation(orderId, { reason: 'CS approved address' });

    expect(smartyClient.validateUsStreetAddress).not.toHaveBeenCalled();
    expect(orderRepository.updateAddressValidation).toHaveBeenCalledWith(orderId, expect.objectContaining({
      addressValidationStatus: 'OVERRIDDEN',
      'externalData.addressValidation': expect.objectContaining({
        provider: 'manual',
        status: 'OVERRIDDEN',
        reason: 'CS approved address',
      }),
    }), {
      session: mockSession,
      expectedShippingAddress: expect.objectContaining({ addressLine1: '102 BLUEBONNET CIR' }),
      expectedAddressValidationStatus: 'NOT_CHECKED',
    });
    expect(productionPublic.syncOrderAddressSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      _id: orderId,
      addressValidationStatus: 'OVERRIDDEN',
    }));
    expect(orderWorkbenchProjectionService.updateOrderWorkbenchOrder).toHaveBeenCalledWith(
      orderId,
      expect.objectContaining({
        addressValidationStatus: 'OVERRIDDEN',
        'order.addressValidationStatus': 'OVERRIDDEN',
      }),
      { source: 'ORDER_ADDRESS_VALIDATION' },
    );
    expect(orderCaseService.ensureOpenOrderCase).not.toHaveBeenCalled();
    expect(orderCaseService.resolveOpenOrderCaseByType).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      caseType: 'ADDRESS',
      resolutionNote: 'CS approved address',
    }), expect.any(Object));
    expect(orderProductionRecheckService.recheckProductionForOrder).toHaveBeenCalledWith(
      orderId,
      expect.any(Object),
      'ADDRESS_OVERRIDDEN',
    );
    expect(result.addressValidationStatus).toBe('OVERRIDDEN');
  });

  test('overrideAddressValidation lets resolved address case trigger production recheck once', async () => {
    const productionRecheck = { checked: 1, rechecked: 1, failed: 0, failures: [] };
    orderCaseService.resolveOpenOrderCaseByType.mockResolvedValueOnce({ id: 'case-1', productionRecheck });

    const result = await service.overrideAddressValidation(orderId, { reason: 'CS approved address' });

    expect(orderProductionRecheckService.recheckProductionForOrder).not.toHaveBeenCalled();
    expect(result.productionRecheck).toEqual(productionRecheck);
  });

  test('returns the direct production recheck result after overriding an address without an open case', async () => {
    orderCaseService.resolveOpenOrderCaseByType.mockResolvedValueOnce(null);
    orderProductionRecheckService.recheckProductionForOrder.mockResolvedValueOnce({
      checked: 1,
      rechecked: 0,
      failed: 1,
      failures: [{
        orderItemId: '660000000000000000000401',
        code: 'PRODUCTION_RECHECK_FAILED',
        message: 'Fulfillment plan is not ready for production',
      }],
    });

    const result = await service.overrideAddressValidation(orderId, { reason: 'CS approved address' });

    expect(result.productionRecheck).toEqual({
      checked: 1,
      rechecked: 0,
      failed: 1,
      failures: [{
        orderItemId: '660000000000000000000401',
        code: 'PRODUCTION_RECHECK_FAILED',
        message: 'Fulfillment plan is not ready for production',
      }],
    });
  });

  test('does not audit or append timeline when a shipping-address CAS loses', async () => {
    orderRepository.updateShippingAddress.mockResolvedValueOnce(null);

    await expect(service.updateShippingAddress(orderId, { city: 'Austin' }))
      .rejects.toMatchObject({ statusCode: 409 });

    expect(orderTimelineService.appendTimeline).not.toHaveBeenCalled();
    expect(auditPublic.record).not.toHaveBeenCalled();
  });

  test('keeps address mutation, timeline, and audit in the same transaction', async () => {
    await service.updateShippingAddress(orderId, { city: 'Austin' });

    expect(orderRepository.updateShippingAddress).toHaveBeenCalledWith(orderId, expect.any(Object), {
      session: mockSession, expectedUpdatedAt: updatedAt,
    });
    expect(orderTimelineService.appendTimeline).toHaveBeenCalledWith(expect.any(Object), { session: mockSession });
    expect(auditPublic.record).toHaveBeenCalledWith(expect.any(Object), { session: mockSession });
  });

  test.each(['VALID', 'OVERRIDDEN'])('automatic validation leaves %s orders untouched', async (status) => {
    const order = { ...await orderRepository.findById(orderId), addressValidationStatus: status };
    orderRepository.findById.mockResolvedValueOnce(order);
    await expect(service.validateAddress(orderId)).resolves.toBe(order);
    expect(addressValidationCacheRepository.findByKey).not.toHaveBeenCalled();
    expect(orderRepository.updateAddressValidation).not.toHaveBeenCalled();
  });

  test('manual validation bypasses cached results and refreshes the provider evidence', async () => {
    const original = await orderRepository.findById(orderId);
    orderRepository.findById.mockResolvedValueOnce({ ...original, addressValidationStatus: 'OVERRIDDEN' });
    addressValidationCacheRepository.findByKey.mockResolvedValue({ status: 'VALID' });
    smartyClient.validateUsStreetAddress.mockResolvedValueOnce([]);
    const result = await service.validateAddressForOrder(orderId, { permissions: ['ORDERS:WRITE'] });
    expect(result.addressValidationStatus).toBe('INVALID');
    expect(smartyClient.validateUsStreetAddress).toHaveBeenCalledTimes(1);
    expect(addressValidationCacheRepository.recordHit).not.toHaveBeenCalled();
  });

  test('concurrent orders share a lookup but keep their own recipient and persistence', async () => {
    const a = await orderRepository.findById(orderId);
    const b = { ...a, _id: 'other-order', shippingAddress: { ...a.shippingAddress, name: 'Other buyer' } };
    orderRepository.findById.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    smartyClient.validateUsStreetAddress.mockResolvedValue([{
      delivery_line_1: '102 Bluebonnet Cir', components: { city_name: 'Sunnyvale', state_abbreviation: 'TX', zipcode: '75182' },
      analysis: { enhanced_match: 'postal-match' },
    }]);

    const results = await Promise.all([service.validateAddress(a._id), service.validateAddress(b._id)]);
    expect(smartyClient.validateUsStreetAddress).toHaveBeenCalledTimes(1);
    expect(results.map((o) => [o._id, o.shippingAddress.name])).toEqual([[a._id, 'Buyer'], [b._id, 'Other buyer']]);
    expect(orderRepository.updateAddressValidation).toHaveBeenCalledTimes(2);
  });

  test('a competing worker can finish the same address before the lock becomes available', async () => {
    const { withDistributedLock } = require('../../../src/shared/utils/distributedLock');
    withDistributedLock.mockResolvedValueOnce(null);
    addressValidationCacheRepository.findByKey.mockResolvedValueOnce(null).mockImplementationOnce(async () => ({
      addressKey: 'original-key', status: 'VALID', provider: 'smarty', validatedAt: new Date(),
    }));
    const result = await service.validateAddress(orderId);
    expect(result.addressValidationStatus).toBe('VALID');
    expect(withDistributedLock).toHaveBeenCalledTimes(2);
    expect(withDistributedLock.mock.calls[0][0]).toMatch(/^address-validation:smarty:[a-f0-9]{64}$/);
    expect(smartyClient.validateUsStreetAddress).not.toHaveBeenCalled();
    expect(addressValidationCacheRepository.recordHit).toHaveBeenCalledWith('original-key');
  });

  test('cache hit skips Smarty API, uses cached validation, and records hit', async () => {
    const cachedAddress = {
      addressKey: 'test-key',
      status: 'VALID',
      reason: 'Cached postal match',
      provider: 'smarty',
      normalizedAddress: {
        addressLine1: '102 Bluebonnet Cir',
        addressLine2: null,
        city: 'Sunnyvale',
        stateOrProvince: 'TX',
        stateOrProvinceCode: 'TX',
        postalCode: '75182-5007',
        countryCode: 'US',
      },
      analysis: { enhanced_match: 'postal-match' },
    };
    addressValidationCacheRepository.findByKey.mockResolvedValueOnce(cachedAddress);

    const result = await service.validateAddress(orderId);

    expect(smartyClient.validateUsStreetAddress).not.toHaveBeenCalled();
    expect(addressValidationCacheRepository.recordHit).toHaveBeenCalledWith(cachedAddress.addressKey);
    expect(result.addressValidationStatus).toBe('VALID');
    expect(result.shippingAddress.addressLine1).toBe('102 Bluebonnet Cir');
    expect(result['externalData.addressValidation'].cached).toBe(true);
  });

  test('cache miss calls Smarty API and saves result into cache', async () => {
    addressValidationCacheRepository.findByKey.mockResolvedValueOnce(null);
    smartyClient.validateUsStreetAddress.mockResolvedValueOnce([
      {
        delivery_line_1: '102 Bluebonnet Cir',
        components: {
          city_name: 'Sunnyvale',
          state_abbreviation: 'TX',
          zipcode: '75182',
          plus4_code: '5007',
        },
        analysis: { enhanced_match: 'postal-match' },
      },
    ]);

    const result = await service.validateAddress(orderId);

    expect(smartyClient.validateUsStreetAddress).toHaveBeenCalledTimes(1);
    expect(addressValidationCacheRepository.upsertCache).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        provider: 'smarty',
        status: 'VALID',
        normalizedAddress: expect.objectContaining({
          addressLine1: '102 Bluebonnet Cir',
          city: 'Sunnyvale',
          stateOrProvince: 'TX',
          postalCode: '75182-5007',
        }),
      }),
    );
    expect(result.addressValidationStatus).toBe('VALID');
  });

  test('different casing and formatting of same address produces identical cache key', () => {
    const addr1 = {
      addressLine1: '102 BLUEBONNET CIR.',
      city: 'SUNNYVALE',
      stateOrProvince: 'TEXAS',
      postalCode: '75182-5007',
      countryCode: 'US',
    };
    const addr2 = {
      addressLine1: '102  Bluebonnet  Cir',
      city: 'Sunnyvale',
      stateOrProvinceCode: 'tx',
      postalCode: '75182',
      countryCode: 'us',
    };

    const key1 = addressValidationCacheRepository.computeAddressKey(addr1);
    const key2 = addressValidationCacheRepository.computeAddressKey(addr2);

    expect(key1).toBe(key2);
    expect(key1).toHaveLength(64);
  });
});
