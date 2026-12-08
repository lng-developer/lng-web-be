jest.mock('../../../src/modules/order/repositories/orderTimeline.repository', () => ({
  create: jest.fn(),
  createOnce: jest.fn(),
  listByOrder: jest.fn(),
  listByOrderItem: jest.fn(),
}));

const repository = require('../../../src/modules/order/repositories/orderTimeline.repository');
const service = require('../../../src/modules/order/services/orderTimeline.service');

describe('orderTimeline.service', () => {
  const payload = {
    orderId: '660000000000000000140001',
    orderItemId: '660000000000000000140002',
    shopId: '660000000000000000140003',
    eventType: 'TRACKING_AVAILABLE',
    source: 'SHIPMENT',
    metadata: { carrier: 'USPS' },
  };

  beforeEach(() => {
    jest.resetAllMocks();
    repository.create.mockResolvedValue({ _id: '660000000000000000140005' });
    repository.createOnce.mockResolvedValue({ _id: '660000000000000000140004' });
  });

  test('appends a timeline entry once by idempotency key', async () => {
    const entry = { ...payload, idempotencyKey: 'SHIPMENT_TRACKING_AVAILABLE:shipment:tracking' };

    await expect(service.appendTimelineOnce(entry)).resolves.toEqual({ _id: '660000000000000000140004' });
    expect(repository.createOnce).toHaveBeenCalledWith(entry);
  });

  test('accepts slot removal timeline entries', async () => {
    await expect(service.appendTimeline({ ...payload, eventType: 'PRODUCTION_FILE_CHECK_REMOVED', source: 'PRODUCTION' })).resolves.toEqual({ _id: '660000000000000000140005' });
  });

  test('accepts production scale submitted to QC timeline entries', async () => {
    await expect(service.appendTimeline({
      ...payload,
      eventType: 'PRODUCTION_SCALE_SUBMITTED_QC',
      source: 'PRODUCTION',
    })).resolves.toEqual({ _id: '660000000000000000140005' });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'PRODUCTION_SCALE_SUBMITTED_QC',
      source: 'PRODUCTION',
    }));
  });

  test('accepts production vendor change restart timeline entries', async () => {
    await expect(service.appendTimeline({
      ...payload,
      eventType: 'PRODUCTION_VENDOR_CHANGED_RESTARTED',
      source: 'PRODUCTION',
    })).resolves.toEqual({ _id: '660000000000000000140005' });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'PRODUCTION_VENDOR_CHANGED_RESTARTED',
      source: 'PRODUCTION',
    }));
  });

  test('accepts production CS note synced timeline entries', async () => {
    await expect(service.appendTimeline({
      ...payload,
      eventType: 'PRODUCTION_CS_NOTE_SYNCED',
      source: 'PRODUCTION',
    })).resolves.toEqual({ _id: '660000000000000000140005' });
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'PRODUCTION_CS_NOTE_SYNCED',
      source: 'PRODUCTION',
    }));
  });

  test('requires a nonblank idempotency key before creating a timeline entry', async () => {
    await expect(service.appendTimelineOnce({ ...payload, idempotencyKey: '  ' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(repository.createOnce).not.toHaveBeenCalled();
  });
});
