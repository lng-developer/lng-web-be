const mango = require('../../../src/modules/shipment/services/vendorTrackingAdapters/mangotee.adapter');
const { vendorIssue, vendorSignals, carrierSignal } = require('../../../src/modules/shipment/services/trackingCaseSignals');

const evidenceAt = new Date('2026-01-10');
const submission = { id: 'v', orderItemId: 'i', shopId: 'h', orderId: 'o', status: 'SUBMITTED' };
const hold = { vendorStatus: 'ON_HOLD', productionStatus: 'pending', reasonCode: 'ORM1_FACTORY_CAPACITY_FULL' };
test('MangoTee reports hold and production failure before a tracking number exists', async () => {
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({ data: { status: 'ON_HOLD', tracking_status: 'PENDING', production_status: 'failed',
      error: { reason_code: hold.reasonCode, message: 'private' } } }),
  });
  try {
    const result = await mango.fetchTrackingByExternalOrderId('test', { credential: { baseUrl: 'https://example.invalid', accessToken: 'fixture' } });
    expect(result).toMatchObject({ trackingNumber: '', vendorStatus: 'ON_HOLD', productionStatus: 'FAILED', reasonCode: hold.reasonCode });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(vendorIssue(result)).toBe('VENDOR_PRODUCTION_FAILED');
    expect(vendorSignals(submission, { ...result, evidenceAt })).toEqual([
      expect.objectContaining({ reasonCode: 'VENDOR_PRODUCTION_FAILED', scopeId: 'v', state: 'ACTIVE', errorCode: hold.reasonCode }),
    ]);
  } finally { fetchMock.mockRestore(); }
});
test('hold and production failure require positive evidence before recovery', () => {
  expect(vendorIssue(hold)).toBe('VENDOR_ON_HOLD');
  expect(vendorIssue({ vendorStatus: 'READY_TO_SHIP', productionStatus: 'PENDING' })).toBeNull();
  expect(vendorSignals(submission, { vendorStatus: 'UNKNOWN', evidenceAt })).toEqual([]);
  expect(vendorSignals(submission, { vendorStatus: 'READY_TO_SHIP', evidenceAt })).toEqual([]);
  expect(vendorSignals(submission, { ...hold, reasonCode: 'private text', evidenceAt })[0].errorCode).toBeNull();
  expect(vendorSignals(submission, { vendorStatus: 'IN_PRODUCTION', evidenceAt })).toEqual([
    expect.objectContaining({ reasonCode: 'VENDOR_ON_HOLD', state: 'CLEARED' }),
  ]);
  expect(vendorSignals(submission, { vendorStatus: 'SHIPPED', evidenceAt }).map(x => x.state)).toEqual(['CLEARED', 'CLEARED']);
});
test('only MangoTee PROCESSING positively confirms the hold ended without proving production success', () => {
  const data = { status: 'PROCESSING', tracking_status: 'PENDING', updated_at: evidenceAt.toISOString() };
  for (const evidence of [mango.normalizeMangoteeTracking('test', { data }), mango.normalizeTracking('MANGOTEE', { data })]) {
    expect(vendorSignals(submission, evidence)).toEqual([
      expect.objectContaining({ reasonCode: 'VENDOR_ON_HOLD', state: 'CLEARED' }),
    ]);
  }
  expect(vendorSignals(submission, { provider: 'PRINTWAY', vendorStatus: 'PROCESSING', evidenceAt })).toEqual([]);
});

test('carrier exception requires the same shipment and explicit transport to clear', () => {
  const shipment = { ...submission, _id: 's', vendorSubmissionId: 'v', carrier: 'USPS', trackingNumber: 'ABC123456' };
  const input = { carrier: 'USPS', trackingNumber: 'ABC123456', evidenceAt };
  expect(carrierSignal(shipment, { ...input, vendorStatus: 'DELIVERY_EXCEPTION' })).toMatchObject({ scopeId: 's', reasonCode: 'SHIPMENT_EXCEPTION', state: 'ACTIVE' });
  expect(carrierSignal(shipment, { ...input, vendorStatus: 'IN_TRANSIT' }).state).toBe('CLEARED');
  expect(carrierSignal(shipment, { ...input, vendorStatus: 'IN_TRANSIT', carrier: 'UPS' })).toBeNull();
  expect(carrierSignal(shipment, { ...input, vendorStatus: 'IN_TRANSIT', trackingNumber: 'ABC123457' })).toBeNull();
  for (const partial of [{}, { carrier: 'USPS' }, { trackingNumber: input.trackingNumber }]) {
    expect(carrierSignal(shipment, { ...partial, vendorStatus: 'SHIPPED', evidenceAt })).toBeNull();
    expect(carrierSignal(shipment, { ...partial, vendorStatus: 'EXCEPTION', evidenceAt })).toBeNull();
  }
  expect(carrierSignal(shipment, { ...input, vendorStatus: 'LABEL_CREATED', shipmentStatus: 'SHIPPED' })).toBeNull();
});
