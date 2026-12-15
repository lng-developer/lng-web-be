const { uploadSignal, shipmentUploadSignals } = require('../services/uploadCaseSignal');

const rows = ['a', 'b'].map(id => ({
  shipmentId: id, externalOrderId: 'external', orderId: 'o', externalItemId: id,
  carrierCode: 'UPS', trackingNumber: 'ABC123456' + id,
}));
const shipments = rows.map(row => ({
  _id: row.shipmentId, orderId: 'o', orderItemId: row.externalItemId, shopId: 'h',
  marketplaceSubmissionId: 'batch', trackingNumber: row.trackingNumber, carrier: 'UPS',
  externalOrderId: 'external', status: 'SHIPPED',
}));
const items = rows.map(row => ({ _id: row.externalItemId, orderId: 'o', externalItemId: row.externalItemId }));
const processingReport = [
  'Number of records processed\t2', 'Number of records successful\t1',
  'original-record-number\torder-id\torder-item-id\terror-type\terror-message',
  '2\texternal\tb\tError\tinvalid item',
].join('\n');
const batch = { _id: 'batch', shopId: 'h', status: 'PARTIAL_FAILED', completedAt: new Date('2026-12-10'),
  rowCount: 2, shipmentIds: ['a', 'b'], rows, result: { processingReport } };
const evaluate = (submission = batch, packages = shipments, linked = items) =>
  shipmentUploadSignals(submission, packages, linked).map(s => [s.scopeId, s.state]);
test('only final row evidence can change a case', () => {
  expect(uploadSignal('FAILED')).toBe('ACTIVE');
  expect(uploadSignal('CONFIRMED')).toBe('CLEARED');
  for (const status of ['PENDING', 'UNREPORTED', 'SUCCEEDED', undefined]) expect(uploadSignal(status)).toBe('UNKNOWN');
  expect(evaluate()).toEqual([['a', 'CLEARED'], ['b', 'ACTIVE']]);
  expect(evaluate({ ...batch, status: 'SUCCEEDED', manualStatus: 'SUCCEEDED', result: { importedCount: 2 } }))
    .toEqual([['a', 'UNKNOWN'], ['b', 'UNKNOWN']]);
  expect(evaluate({ ...batch, result: { processingReport: processingReport.split('\n').slice(0, 2).join('\n') } }))
    .toEqual([['a', 'UNKNOWN'], ['b', 'UNKNOWN']]);
});
test('a newer generation, wrong carrier, changed number, order, or mismatched item cannot clear', () => {
  for (const patch of [{ marketplaceSubmissionId: 'retry' }, { carrier: 'DHL' }, { trackingNumber: 'ABC123456Z' },
    { orderItemId: 'b' }, { orderId: 'wrong' }, { shopId: 'wrong' }]) {
    expect(evaluate(batch, [{ ...shipments[0], ...patch }])).not.toContainEqual(['a', 'CLEARED']);
  }
});
test('network errors are uncertain and deterministic pre-upload failures must identify one package', () => {
  const failed = { ...batch, status: 'FAILED', result: null, rowCount: 1, shipmentIds: ['a'], rows: [rows[0]] };
  expect(evaluate({ ...failed, errorMessage: 'Upload timeout' }, [shipments[0]])).toEqual([['a', 'UNKNOWN']]);
  expect(evaluate({ ...failed, errorMessage: 'Feed validation failed' }, [shipments[0]])).toEqual([['a', 'ACTIVE']]);
});
