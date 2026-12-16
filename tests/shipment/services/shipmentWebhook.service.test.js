jest.mock('../../../src/modules/auth/public', () => ({
  personalSellerAccountId: require('../../../src/modules/auth/services/sellerAccess.service').personalSellerAccountId,
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/audit/public', () => ({
  record: jest.fn(),
}));

jest.mock('../../../src/modules/order/public', () => ({
  getAutoCaseMode: jest.fn(),
  findById: jest.fn(),
  getTrackingCaseContext: jest.fn(),
  reconcileOrderCases: jest.fn(),
  appendTimeline: jest.fn(),
  appendTimelineOnce: jest.fn(),
  findItemById: jest.fn(),
  listItemsByOrder: jest.fn(),
  markOrderDelivered: jest.fn(),
  transitionItemStatus: jest.fn(),
  updateOrderWorkbenchItem: jest.fn(),
}));

jest.mock('../../../src/modules/vendorSubmission/public', () => ({
  getById: jest.fn(),
  getByOrderItemId: jest.fn(),
  listSubmittedHistoryForTracking: jest.fn(),
  guardSubmittedTrackingWrite: jest.fn(),
  getByProviderExternalOrderId: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/repositories/shipment.repository', () => ({
  create: jest.fn(),
  withTrackingWrite: jest.fn(),
  findActiveByVendorSubmission: jest.fn(),
  findById: jest.fn(),
  listByOrderItemIds: jest.fn(),
  updateById: jest.fn(),
  updateStatusIfCurrent: jest.fn(),
  updateTrackingIfNotDelivered: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/repositories/vendorWebhookLog.repository', () => ({
  create: jest.fn(),
  list: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service', () => ({
  getTrackingAdapter: jest.fn(),
}));

jest.mock('../../../src/modules/shipment/repositories/vendorTrackingPoll.repository', () => ({ saveCaseEvidence: jest.fn() }));
const orderPublic = require('../../../src/modules/order/public');
const vendorSubmissionPublic = require('../../../src/modules/vendorSubmission/public');
const auditPublic = require('../../../src/modules/audit/public');
const shipmentRepository = require('../../../src/modules/shipment/repositories/shipment.repository');
const webhookLogRepository = require('../../../src/modules/shipment/repositories/vendorWebhookLog.repository');
const { getTrackingAdapter } = require('../../../src/modules/shipment/services/vendorTrackingAdapterRegistry.service');
const service = require('../../../src/modules/shipment/services/shipmentWebhook.service');

describe('shipmentWebhook.service', () => {
  const originalEnv = process.env;
  const vendorSubmissionId = '660000000000000000130002';
  const orderId = '660000000000000000130003';
  const orderItemId = '660000000000000000130004';
  const shipmentId = '660000000000000000130001';
  const webhookSecret = 'WEBHOOK_SECRET_SENTINEL_91f6d7';
  const submission = {
    id: vendorSubmissionId,
    orderId,
    orderItemId,
    shopId: '660000000000000000130005',
    status: 'SUBMITTED',
    provider: 'PRINTWAY',
    vendorExternalOrderId: 'PW-100',
    payloadSnapshot: {
      vendorProduct: {
        vendor: { id: '660000000000000000130009', providerKey: 'PRINTWAY' },
      },
    },
  };
  const item = {
    _id: orderItemId,
    salesChannelCode: 'AMAZON',
    marketplaceCode: 'AMAZON_US',
  };
  let shipments;

  function copyShipment(shipment) {
    return shipment ? { ...shipment } : null;
  }

  function normalizeTracking(provider, body = {}) {
    const root = body.data || body;
    const tracking = root.tracking || root;
    const vendorStatus = String(root.status || body.status || '').toLowerCase();
    return {
      provider: String(provider).toUpperCase(),
      vendorSubmissionId: body.vendorSubmissionId || root.vendorSubmissionId || '',
      orderItemId: body.orderItemId || root.orderItemId || '',
      vendorExternalOrderId: body.order_id || root.order_id || '',
      trackingNumber: tracking.trackingNumber || tracking.tracking_number || '',
      carrier: tracking.carrier || tracking.carrierName || tracking.carrier_name || '',
      vendorShipMethod: tracking.shipMethod,
      trackingUrl: tracking.trackingUrl || tracking.tracking_url || '',
      vendorStatus,
      delivered: vendorStatus === 'delivered',
    };
  }

  function req({ body = {}, provider = 'printway', secret = webhookSecret } = {}) {
    return {
      body,
      headers: {
        'x-vendor-webhook-secret': secret,
        'user-agent': 'jest',
      },
      query: {},
      params: { provider },
      method: 'POST',
      originalUrl: `/vendor-webhooks/${provider}`,
      ip: '127.0.0.1',
    };
  }

  beforeEach(() => {
    jest.resetAllMocks();
    shipments = [];
    process.env = {
      ...originalEnv,
      VENDOR_WEBHOOK_SECRET_MERCHIZE: 'test-secret',
      VENDOR_WEBHOOK_SECRET_PRINTWAY: webhookSecret,
      VENDOR_WEBHOOK_SECRET: 'fallback',
    };
    vendorSubmissionPublic.getById.mockResolvedValue(submission);
    vendorSubmissionPublic.getByOrderItemId.mockResolvedValue(submission);
    vendorSubmissionPublic.listSubmittedHistoryForTracking.mockResolvedValue([submission]);
    vendorSubmissionPublic.guardSubmittedTrackingWrite.mockResolvedValue(true);
    shipmentRepository.withTrackingWrite.mockImplementation(mutate => mutate());
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(submission);
    orderPublic.findItemById.mockResolvedValue(item);
    orderPublic.listItemsByOrder.mockResolvedValue([item]);
    orderPublic.markOrderDelivered.mockResolvedValue({});
    orderPublic.transitionItemStatus.mockResolvedValue({});
    orderPublic.appendTimeline.mockResolvedValue({});
    orderPublic.appendTimelineOnce.mockResolvedValue({});
    shipmentRepository.findActiveByVendorSubmission.mockImplementation(async (id) => (
      copyShipment(shipments.find((shipment) => shipment.vendorSubmissionId === id))
    ));
    shipmentRepository.create.mockImplementation(async (payload) => {
      const shipment = { _id: shipmentId, ...payload };
      shipments.push(shipment);
      return copyShipment(shipment);
    });
    shipmentRepository.findById.mockImplementation(async (id) => (
      copyShipment(shipments.find((shipment) => String(shipment._id) === String(id)))
    ));
    shipmentRepository.updateById.mockImplementation(async (id, patch) => {
      const shipment = shipments.find((entry) => String(entry._id) === String(id));
      Object.assign(shipment, patch);
      return copyShipment(shipment);
    });
    shipmentRepository.updateStatusIfCurrent.mockImplementation(async (id, currentStatus, patch) => {
      const shipment = shipments.find((entry) => String(entry._id) === String(id));
      if (!shipment || shipment.status !== currentStatus) return null;
      Object.assign(shipment, patch);
      return copyShipment(shipment);
    });
    shipmentRepository.updateTrackingIfNotDelivered.mockImplementation(async (id, patch) => {
      const shipment = shipments.find((entry) => String(entry._id) === String(id));
      if (shipment.status === 'DELIVERED') return null;
      Object.assign(shipment, patch);
      return copyShipment(shipment);
    });
    shipmentRepository.listByOrderItemIds.mockImplementation(async (ids) => (
      shipments
        .filter((shipment) => ids.map(String).includes(String(shipment.orderItemId)))
        .map(copyShipment)
    ));
    webhookLogRepository.create.mockResolvedValue({});
    getTrackingAdapter.mockReturnValue({ normalizeTracking });
  });

  test('an undated webhook cannot trigger deadline case changes as a tracking side effect', async () => {
    const snapshot = require('../../../src/modules/shipment/services/trackingCaseSnapshot');
    const deadlines = jest.spyOn(snapshot, 'reconcileTrackingDeadlines').mockResolvedValue([]);
    try {
      await service.receiveVendorWebhook('printway', req({ body: { vendorSubmissionId, trackingNumber: 'ABC123456', carrier: 'USPS', status: 'shipped' } }));
      expect(deadlines).not.toHaveBeenCalled();
    } finally { deadlines.mockRestore(); }
  });

  test('a dated exception with the first tracking number opens R14 on its new shipment', async () => {
    orderPublic.getAutoCaseMode.mockImplementation(code => code === 'SHIPMENT_EXCEPTION' ? 'live' : 'off');
    orderPublic.getTrackingCaseContext.mockResolvedValue({ order: { _id: orderId, shopId: submission.shopId }, items: [item] });
    const polls = require('../../../src/modules/shipment/repositories/vendorTrackingPoll.repository');
    polls.saveCaseEvidence.mockResolvedValue(true);
    const { normalizeVendorTrackingPayload } = require('../../../src/modules/shipment/services/vendorTrackingNormalizer.service');
    getTrackingAdapter.mockReturnValue({ normalizeTracking: normalizeVendorTrackingPayload });
    const body = { vendorSubmissionId, status: 'DELIVERY_EXCEPTION', updated_at: '2026-01-01T00:00:00Z',
      trackingNumber: '9214490411375403131206', carrier: 'USPS' };
    await service.receiveVendorWebhook('printway', req({ body }));
    expect(shipments[0]).toMatchObject({ status: 'EXCEPTION', trackingNumber: body.trackingNumber });
    expect(orderPublic.reconcileOrderCases).toHaveBeenCalledWith([
      expect.objectContaining({ scopeId: shipmentId, reasonCode: 'SHIPMENT_EXCEPTION', state: 'ACTIVE', evidenceAt: new Date(body.updated_at) }),
    ], expect.any(Object));
  });

  test('verified hold without tracking reaches Auto Case and conflicting external IDs do not', async () => {
    orderPublic.getAutoCaseMode.mockReturnValue('live');
    orderPublic.getTrackingCaseContext.mockResolvedValue({ order: { _id: orderId, shopId: submission.shopId }, items: [item] });
    const polls = require('../../../src/modules/shipment/repositories/vendorTrackingPoll.repository');
    polls.saveCaseEvidence.mockResolvedValue(true);
    const { normalizeVendorTrackingPayload } = require('../../../src/modules/shipment/services/vendorTrackingNormalizer.service');
    getTrackingAdapter.mockReturnValue({ normalizeTracking: normalizeVendorTrackingPayload });
    const body = { vendorSubmissionId, status: 'ON_HOLD', updated_at: '2026-01-01T00:00:00Z' };
    for (const updated_at of [undefined, 'not a date', '2999-01-01T00:00:00Z']) {
      await service.receiveVendorWebhook('printway', req({ body: { ...body, updated_at } }));
    }
    expect(polls.saveCaseEvidence).not.toHaveBeenCalled();
    expect(orderPublic.reconcileOrderCases).not.toHaveBeenCalled();
    await service.receiveVendorWebhook('printway', req({ body }));
    expect(orderPublic.reconcileOrderCases).toHaveBeenCalledWith([
      expect.objectContaining({ scopeId: vendorSubmissionId, reasonCode: 'VENDOR_ON_HOLD', state: 'ACTIVE', evidenceAt: new Date(body.updated_at) }),
    ], expect.any(Object));
    await service.receiveVendorWebhook('printway', req({ body: { ...body, order_id: 'other' } }));
    expect(orderPublic.reconcileOrderCases).toHaveBeenCalledTimes(1);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('acknowledges a submitted Fulfillment acceptance without creating a shipment', async () => {
    const lngSubmission = { ...submission, provider: 'LNG_GROUP', status: 'SUBMITTED', payloadSnapshot: { vendorProduct: { vendor: { id: '660000000000000000130009', providerKey: 'LNG_GROUP' } } } };
    process.env.VENDOR_WEBHOOK_SECRET_LNG_GROUP = webhookSecret;
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(lngSubmission);
    getTrackingAdapter.mockReturnValue({ normalizeTracking: () => ({ provider: 'LNG_GROUP', vendorExternalOrderId: 'fulfillment-order', trackingNumber: '' }) });
    const request = req({ provider: 'lng', body: { eventType: 'fulfillment.accepted', fulfillmentOrderId: 'fulfillment-order' } });
    const result = await service.receiveVendorWebhook('lng', request);
    expect(result).toMatchObject({ statusCode: 200, data: { eventType: 'fulfillment.accepted', vendorSubmissionId, status: 'SUBMITTED' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'SUCCESS', message: 'Fulfillment acceptance acknowledged' }));
  });

  test('does not acknowledge acceptance for a non-submitted order', async () => {
    const lngSubmission = { ...submission, provider: 'LNG_GROUP', status: 'CANCELLED', payloadSnapshot: { vendorProduct: { vendor: { id: '660000000000000000130009', providerKey: 'LNG_GROUP' } } } };
    process.env.VENDOR_WEBHOOK_SECRET_LNG_GROUP = webhookSecret;
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(lngSubmission);
    getTrackingAdapter.mockReturnValue({ normalizeTracking: () => ({ provider: 'LNG_GROUP', vendorExternalOrderId: 'fulfillment-order', trackingNumber: '' }) });
    const result = await service.receiveVendorWebhook('lng', req({ provider: 'lng', body: { eventType: 'fulfillment.accepted', fulfillmentOrderId: 'fulfillment-order' } }));
    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'SUBMISSION_NOT_SUBMITTED' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
  });

  test('resolves a real fulfillment acceptance by fulfillment order ID', async () => {
    const lngSubmission = { ...submission, provider: 'LNG_GROUP', status: 'SUBMITTED', payloadSnapshot: { vendorProduct: { vendor: { id: '660000000000000000130009', providerKey: 'LNG_GROUP' } } } };
    process.env.VENDOR_WEBHOOK_SECRET_LNG_GROUP = webhookSecret;
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(lngSubmission);
    const actual = jest.requireActual('../../../src/modules/shipment/services/vendorTrackingNormalizer.service');
    getTrackingAdapter.mockReturnValue({ normalizeTracking: actual.normalizeVendorTrackingPayload });
    const result = await service.receiveVendorWebhook('lng', req({ provider: 'lng', body: { eventId: 'event-1', eventType: 'fulfillment.accepted', externalOrderId: 'marketplace-order', fulfillmentOrderId: 'fulfillment-order' } }));
    expect(vendorSubmissionPublic.getByProviderExternalOrderId).toHaveBeenCalledWith({ provider: 'LNG_GROUP', vendorExternalOrderId: 'fulfillment-order' });
    expect(result).toMatchObject({ statusCode: 200, data: { eventType: 'fulfillment.accepted' } });
  });

  test('does not acknowledge acceptance when the fulfillment submission is missing', async () => {
    process.env.VENDOR_WEBHOOK_SECRET_LNG_GROUP = webhookSecret;
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(null);
    getTrackingAdapter.mockReturnValue({ normalizeTracking: () => ({ provider: 'LNG_GROUP', vendorExternalOrderId: 'unknown', trackingNumber: '' }) });
    const result = await service.receiveVendorWebhook('lng', req({ provider: 'lng', body: { eventType: 'fulfillment.accepted', fulfillmentOrderId: 'unknown' } }));
    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'SUBMISSION_NOT_FOUND' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
  });

  test('rejects invalid shared secret', async () => {
    await expect(service.receiveVendorWebhook('printway', req({ secret: 'bad' })))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
    expect(shipments).toEqual([]);
  });

  test('rejects a query-only webhook token', async () => {
    const request = req({ secret: undefined });
    delete request.headers['x-vendor-webhook-secret'];
    request.query.token = webhookSecret;
    await expect(service.receiveVendorWebhook('printway', request))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test('rejects route provider that does not match the persisted submission', async () => {
    await expect(service.receiveVendorWebhook('merchize', req({
      provider: 'merchize',
      secret: 'test-secret',
      body: { vendorSubmissionId, tracking_number: 'TRACK-100' },
    }))).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
  });

  test('applies tracking webhook, logs success, and excludes the webhook signature from audit', async () => {
    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        carrier: 'USPS',
        shipMethod: 'USPS Priority Mail',
        status: 'shipped',
      },
    }));

    expect(result).toMatchObject({ statusCode: 200, data: { shipmentId, status: 'SHIPPED' } });
    expect(shipments).toEqual([expect.objectContaining({
      _id: shipmentId,
      carrier: 'USPS',
      vendorShipMethod: 'USPS Priority Mail',
      trackingNumber: '9400111899223850000001',
      status: 'SHIPPED',
    })]);
    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'PRINTWAY',
      outcome: 'SUCCESS',
      shopId: submission.shopId,
      trackingNumber: '9400111899223850000001',
      carrier: 'USPS',
    }));
    expect(auditPublic.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM',
      actorAccountId: null,
      source: 'HTTP',
      scopeType: 'SHOP',
      scopeId: submission.shopId,
    }), {});
    for (const [event] of auditPublic.record.mock.calls) {
      expect(JSON.stringify(event)).not.toContain(webhookSecret);
    }
  });

  test('holds a conflicting replacement tracking number on a shipped package for review', async () => {
    shipments.push({ _id: shipmentId, vendorSubmissionId, orderId, orderItemId, shopId: submission.shopId, status: 'SHIPPED', carrier: 'USPS', trackingNumber: 'OLDTRACK123456' });
    const result = await service.receiveVendorWebhook('printway', req({ body: { vendorSubmissionId, trackingNumber: 'NEWTRACK123456', carrier: 'USPS', status: 'shipped' } }));
    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'MANUAL_TRACKING_ALLOCATION_REQUIRED' } });
    expect(shipments[0].trackingNumber).toBe('OLDTRACK123456');
  });

  test('stores dispatch evidence for an existing shipment even when the webhook only supplies status', async () => {
    shipments.push({ _id: shipmentId, vendorSubmissionId, orderId, orderItemId, shopId: submission.shopId,
      status: 'SHIPPED', carrier: 'USPS', trackingNumber: '9214490123456700000018' });
    const result = await service.receiveVendorWebhook('printway', req({ body: { vendorSubmissionId, status: 'shipped' } }));
    expect(result.statusCode).toBe(200);
    expect(shipments[0]).toMatchObject({ trackingNumber: '9214490123456700000018', observedDispatchedAt: expect.any(Date) });
  });

  test('rejects different tracking on an already delivered shipment', async () => {
    shipments.push({ _id: shipmentId, vendorSubmissionId, orderId, orderItemId, shopId: submission.shopId, status: 'DELIVERED', carrier: 'USPS', trackingNumber: 'OLDTRACK123456' });
    await expect(service.receiveVendorWebhook('printway', req({ body: { vendorSubmissionId, trackingNumber: 'NEWTRACK123456', carrier: 'USPS', status: 'delivered' } }))).rejects.toMatchObject({ statusCode: 409 });
    expect(shipments[0].trackingNumber).toBe('OLDTRACK123456');
  });

  test('marks delivered when vendor status is delivered', async () => {
    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        status: 'delivered',
      },
    }));

    expect(result).toMatchObject({ statusCode: 200, data: { shipmentId, status: 'DELIVERED' } });
    expect(shipments).toEqual([expect.objectContaining({ status: 'DELIVERED' })]);
  });

  test('applies delivered status without repeated tracking to an existing shipped shipment', async () => {
    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    });

    await expect(service.receiveVendorWebhook('printway', req({
      body: { vendorSubmissionId, status: 'delivered' },
    }))).resolves.toMatchObject({ statusCode: 200, data: { shipmentId, status: 'DELIVERED' } });
  });

  test('marks returned when vendor status is return to sender', async () => {
    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        status: 'return_to_sender',
      },
    }));

    expect(result).toMatchObject({ statusCode: 200, data: { shipmentId, status: 'RETURNED' } });
    expect(shipments).toEqual([expect.objectContaining({ status: 'RETURNED' })]);
  });

  test('applies a returned webhook with tracking from an exception shipment without reopening it', async () => {
    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status: 'EXCEPTION',
      carrier: 'USPS',
      trackingNumber: '9214490416422001622522',
    });

    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '1Z999AA10123456784',
        status: 'return_to_sender',
      },
    }));

    expect(result).toMatchObject({ statusCode: 200, data: { shipmentId, status: 'RETURNED' } });
    expect(shipments).toEqual([expect.objectContaining({
      status: 'RETURNED',
      trackingNumber: '9214490416422001622522',
    })]);
    expect(shipmentRepository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('returns idempotent success for a no-tracking returned webhook retry', async () => {
    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status: 'RETURNED',
    });

    await expect(service.receiveVendorWebhook('printway', req({
      body: { vendorSubmissionId, status: 'return_to_sender' },
    }))).resolves.toMatchObject({ statusCode: 200, data: { shipmentId, status: 'RETURNED' } });

    expect(shipmentRepository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('acknowledges non-cancelled webhook tracking for a cancelled shipment', async () => {
    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status: 'CANCELLED',
    });

    await expect(service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        status: 'shipped',
      },
    }))).resolves.toMatchObject({
      statusCode: 200,
      data: { shipmentId, status: 'CANCELLED' },
    });

    expect(shipments).toEqual([expect.objectContaining({ status: 'CANCELLED' })]);
    expect(shipmentRepository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test.each(['DELIVERED', 'RETURNED'])('acknowledges a late cancellation webhook for terminal %s shipment', async (status) => {
    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status,
    });

    await expect(service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        status: 'cancelled',
      },
    }))).resolves.toMatchObject({
      statusCode: 200,
      data: { shipmentId, status },
    });

    expect(shipmentRepository.updateTrackingIfNotDelivered).not.toHaveBeenCalled();
  });

  test('does not create or reopen a shipment for a cancelled webhook without an existing shipment', async () => {
    await expect(service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
        status: 'cancelled',
      },
    }))).resolves.toMatchObject({
      statusCode: 202,
      data: { reason: 'TRACKING_NOT_FOUND', vendorSubmissionId },
    });

    expect(shipments).toEqual([]);
    expect(shipmentRepository.create).not.toHaveBeenCalled();
  });

  test('keeps return status without tracking pending until a shipped shipment exists', async () => {
    const returnedWithoutTracking = req({
      body: { vendorSubmissionId, status: 'return_to_sender' },
    });

    await expect(service.receiveVendorWebhook('printway', returnedWithoutTracking))
      .resolves.toMatchObject({ statusCode: 202, data: { reason: 'TRACKING_NOT_FOUND' } });
    expect(shipments).toEqual([]);

    shipments.push({
      _id: shipmentId,
      vendorSubmissionId,
      orderId,
      orderItemId,
      shopId: submission.shopId,
      status: 'SHIPPED',
      carrier: 'USPS',
      trackingNumber: '9400111899223850000001',
    });

    await expect(service.receiveVendorWebhook('printway', returnedWithoutTracking))
      .resolves.toMatchObject({ statusCode: 200, data: { shipmentId, status: 'RETURNED' } });
  });

  test('keeps one delivered shipment through delayed tracking and replay', async () => {
    vendorSubmissionPublic.getById.mockResolvedValue({
      ...submission,
      provider: 'MERCHIZE',
      payloadSnapshot: {
        vendorProduct: {
          vendor: { id: '660000000000000000130009', providerKey: 'MERCHIZE' },
        },
      },
    });
    const missingTrackingResult = await service.receiveVendorWebhook('MERCHIZE', req({
      provider: 'merchize',
      secret: 'test-secret',
      body: {
        vendorSubmissionId,
        tracking_number: null,
        status: 'delivered',
      },
    }));

    expect(missingTrackingResult).toMatchObject({ statusCode: 202, data: { reason: 'TRACKING_NOT_FOUND' } });
    expect(shipments).toEqual([]);
    expect(webhookLogRepository.create).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: 'SKIPPED',
      message: 'TRACKING_NOT_FOUND',
    }));

    const deliveredTrackingReq = req({
      provider: 'merchize',
      secret: 'test-secret',
      body: {
        vendorSubmissionId,
        tracking_number: '9400111899223850000001',
        status: 'delivered',
      },
    });
    await service.receiveVendorWebhook('MERCHIZE', deliveredTrackingReq);
    await service.receiveVendorWebhook('MERCHIZE', deliveredTrackingReq);

    expect(shipments).toHaveLength(1);
    expect(shipments).toEqual([expect.objectContaining({
      _id: shipmentId,
      vendorSubmissionId,
      carrier: 'MERCHIZE',
      trackingNumber: '9400111899223850000001',
      status: 'DELIVERED',
    })]);
  });

  test('logs an ambiguous item-only notification without updating the replacement shipment', async () => {
    vendorSubmissionPublic.listSubmittedHistoryForTracking.mockResolvedValue([
      submission,
      { ...submission, id: '660000000000000000130010', status: 'CANCELLED', vendorExternalOrderId: 'PW-OLD' },
    ]);

    const result = await service.receiveVendorWebhook('printway', req({
      body: { orderItemId, trackingNumber: '9400111899223850000001' },
    }));

    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'AMBIGUOUS_SUBMISSION' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'SKIPPED' }));
  });

  test('uses the vendor order identity before the shared order item when both are supplied', async () => {
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValue(null);

    const result = await service.receiveVendorWebhook('printway', req({
      body: { orderItemId, order_id: 'PW-OLD', trackingNumber: '9400111899223850000001' },
    }));

    expect(vendorSubmissionPublic.getByProviderExternalOrderId).toHaveBeenCalledWith({
      provider: 'PRINTWAY', vendorExternalOrderId: 'PW-OLD', orderItemId,
    });
    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'SUBMISSION_NOT_FOUND' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
  });

  test('does not write tracking if a rematch cancelled the submission before shipment creation', async () => {
    vendorSubmissionPublic.guardSubmittedTrackingWrite.mockResolvedValue(false);

    const result = await service.receiveVendorWebhook('printway', req({
      body: { vendorSubmissionId, trackingNumber: '9400111899223850000001' },
    }));

    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'NO_LONGER_ELIGIBLE' } });
    expect(shipmentRepository.create).not.toHaveBeenCalled();
    expect(orderPublic.transitionItemStatus).not.toHaveBeenCalled();
  });

  test('returns accepted and logs skipped when submission is missing', async () => {
    vendorSubmissionPublic.listSubmittedHistoryForTracking.mockResolvedValueOnce([]);

    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        orderItemId,
        trackingNumber: '9400111899223850000001',
      },
    }));

    expect(result).toMatchObject({ statusCode: 202, data: { reason: 'SUBMISSION_NOT_FOUND' } });
    expect(shipments).toEqual([]);
    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'SKIPPED',
      message: 'SUBMISSION_NOT_FOUND',
    }));
  });

  test('resolves tracking webhook by provider and vendor external order id', async () => {
    const result = await service.receiveVendorWebhook('printway', req({
      body: {
        order_id: '4095267035',
        tracking_number: '9214490416422001622522',
        tracking_url: 'https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=9214490416422001622522',
      },
    }));

    expect(result.statusCode).toBe(200);
    expect(vendorSubmissionPublic.getByProviderExternalOrderId).toHaveBeenCalledWith({
      provider: 'PRINTWAY',
      vendorExternalOrderId: '4095267035',
    });
    expect(shipments).toEqual([expect.objectContaining({
      trackingNumber: '9214490416422001622522',
      trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=9214490416422001622522',
    })]);
  });

  test('writes only a payload hash for an unmatched vendor event', async () => {
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValueOnce(null);

    await service.receiveVendorWebhook('printway', req({
      body: {
        order_id: '4095267035',
        tracking_number: '9214490416422001622522',
        token: 'do-not-log',
      },
    }));

    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'SKIPPED',
      message: 'SUBMISSION_NOT_FOUND',
      payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(webhookLogRepository.create.mock.calls[0][0]).not.toHaveProperty('rawPayload');
  });

  test('does not persist credentials or recipient PII from webhook payloads', async () => {
    vendorSubmissionPublic.getByProviderExternalOrderId.mockResolvedValueOnce(null);

    await service.receiveVendorWebhook('printway', req({
      body: {
        order_id: '4095267035',
        metadata: {
          APIKEY: 'do-not-log',
          API_KEY: 'do-not-log',
          api_key: 'do-not-log',
          ApiSecret: 'do-not-log',
          ToKeN: 'do-not-log',
          access_token: 'do-not-log',
          AccessToken: 'do-not-log',
          REFRESH_TOKEN: 'do-not-log',
          refreshToken: 'do-not-log',
          AUTHORIZATION: 'do-not-log',
          Password: 'do-not-log',
          SeCrEt: 'do-not-log',
          retained: 'safe',
        },
        recipient: { name: 'Private Buyer', email: 'private@example.test', address: 'Secret street' },
        items: [{ accessToken: 'do-not-log', retained: true }],
      },
    }));

    const persisted = JSON.stringify(webhookLogRepository.create.mock.calls[0][0]);
    expect(persisted).not.toContain('do-not-log');
    expect(persisted).not.toContain('Private Buyer');
    expect(persisted).not.toContain('private@example.test');
    expect(persisted).not.toContain('Secret street');
  });

  test('stores webhook request paths without query tokens', async () => {
    const request = req();
    request.originalUrl = '/vendor-webhooks/printway?token=do-not-log';

    await service.receiveVendorWebhook('printway', request);

    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({ path: '/vendor-webhooks/printway' }),
    }));
  });

  test('logs processing errors before rethrowing', async () => {
    shipmentRepository.updateTrackingIfNotDelivered.mockRejectedValueOnce(Object.assign(new Error('boom'), {
      statusCode: 409,
      code: 'CONFLICT_ERROR',
    }));

    await expect(service.receiveVendorWebhook('printway', req({
      body: {
        vendorSubmissionId,
        trackingNumber: '9400111899223850000001',
      },
    }))).rejects.toThrow('boom');

    expect(webhookLogRepository.create).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'ERROR',
      httpStatus: 409,
      message: 'boom',
    }));
  });

  test('limits webhook logs to a scoped reader shops', async () => {
    webhookLogRepository.list.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });

    await expect(service.listWebhookLogs({}, {
      scopes: [{
        scopeType: 'shop',
        scopeId: submission.shopId,
        permissions: ['SHIPMENTS:READ'],
      }],
    })).resolves.toMatchObject({ items: [] });

    expect(webhookLogRepository.list).toHaveBeenCalledWith({ shopIds: [submission.shopId] });
  });

  test('Seller shipment read does not expose shop-wide raw webhook logs', async () => {
    await expect(service.listWebhookLogs({}, { accountId: 'seller-a', roles: ['SALES'], permissions: ['SHIPMENTS:READ'] }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test('limits webhook logs to a scoped writer shops', async () => {
    webhookLogRepository.list.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });

    await service.listWebhookLogs({}, {
      scopes: [{
        scopeType: 'shop',
        scopeId: submission.shopId,
        permissions: ['SHIPMENTS:WRITE'],
      }],
    });

    expect(webhookLogRepository.list).toHaveBeenCalledWith({ shopIds: [submission.shopId] });
  });

  test('allows a global shipment writer to read all webhook logs', async () => {
    webhookLogRepository.list.mockResolvedValue({
      items: [], total: 0, page: 1, limit: 20,
    });

    await service.listWebhookLogs({}, { permissions: ['SHIPMENTS:WRITE'] });

    expect(webhookLogRepository.list).toHaveBeenCalledWith({});
  });
});
