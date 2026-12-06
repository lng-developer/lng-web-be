const service = require('../services/amazonTrackingSubmission.service');
const repository = require('../repositories/amazonTrackingSubmission.repository');
jest.mock('../repositories/amazonTrackingSubmission.repository');

describe('tracking batch history access', () => {
  const shopId = '507f1f77bcf86cd799439011';
  beforeEach(() => jest.clearAllMocks());
  test('filters a globally authorized reader to the requested shop and returns summaries', async () => {
    repository.listSubmissions.mockResolvedValue({ items: [{ _id: 'batch', shopId, rows: [{ secret: true }], tsv: 'large feed' }], total: 1, page: 2, limit: 10 });
    const result = await service.listSubmissions({ shopId, page: 2, limit: 10 }, { permissions: ['SHIPMENTS:READ'] });
    expect(repository.listSubmissions).toHaveBeenCalledWith({ shopIds: [shopId], page: 2, limit: 10 });
    expect(result.items[0]).toMatchObject({ id: 'batch', shopId });
    expect(result.items[0]).not.toHaveProperty('tsv');
    expect(result.items[0]).not.toHaveProperty('rows');
  });
  test('rejects a different shop', async () => {
    await expect(service.listSubmissions({ shopId }, { scopes: [{ scopeType: 'shop', scopeId: 'another', permissions: ['ORDERS:READ'] }] })).rejects.toThrow('Forbidden');
    expect(repository.listSubmissions).not.toHaveBeenCalled();
  });
  test('returns no batches for expired or missing scopes', async () => {
    const result = await service.listSubmissions({ page: 1, limit: 20 }, { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:READ'], validUntil: '2020-01-01' }] });
    expect(result).toEqual({ items: [], total: 0, page: 1, limit: 20 });
    expect(repository.listSubmissions).not.toHaveBeenCalled();
  });
  test('restricts unfiltered history to accessible shops', async () => {
    repository.listSubmissions.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    await service.listSubmissions({ page: 1, limit: 20 }, { scopes: [{ scopeType: 'shop', scopeId: shopId, permissions: ['ORDERS:WRITE'] }] });
    expect(repository.listSubmissions).toHaveBeenCalledWith({ shopIds: [shopId], page: 1, limit: 20 });
  });
  test('detail accepts shipment readers but denies other shops', async () => {
    repository.findById.mockResolvedValue({ _id: 'batch', shopId, rows: [] });
    await expect(service.getSubmission('batch', { permissions: ['SHIPMENTS:READ'] })).resolves.toMatchObject({ id: 'batch', rows: [] });
    await expect(service.getSubmission('batch', { scopes: [] })).rejects.toThrow('Forbidden');
  });

  test('shows outcomes and diagnostics only for the linked tracking command and permitted shop', async () => {
    const rows = ['order-a', 'order-b', 'order-b'].map((externalOrderId, index) => ({
      externalOrderId, externalItemId: `item-${index + 1}`, trackingNumber: `track-${index + 1}`,
    }));
    const tsv = [
      'order-id\torder-item-id\ttracking-number\tcarrier-code\tship_from_address_line1',
      ...rows.map(row => [row.externalOrderId, row.externalItemId, row.trackingNumber, 'USPS', 'private address'].join('\t')),
    ].join('\r\n');
    repository.findByCommandId.mockResolvedValue({
      _id: 'batch', shopId, commandId: 'command', status: 'SUCCEEDED',
      rows: [{ externalOrderId: 'omitted-order' }, ...rows], rowCount: 3, tsv,
      result: { importedCount: 2, failedCount: 1, processingReport: [
        '\tNumber of records processed\t\t3',
        '\tNumber of records successful\t\t2',
        'original-record-number\torder-id\torder-item-id\terror-code\terror-type\terror-message',
        '3\torder-b\titem-3\t123\tError\tInvalid carrier',
        '2\torder-b\titem-2\t456\tWarning\tCarrier normalized',
        '\tunknown\t\t789\tWarning\tBatch warning',
      ].join('\r\n') },
    });
    const result = await service.getCommandTrackingResult('command', { permissions: ['SHIPMENTS:READ'] });
    expect(repository.findByCommandId).toHaveBeenCalledWith('command');
    expect(result).not.toHaveProperty('tsv');
    expect(JSON.stringify(result)).not.toContain('private address');
    expect(result).toMatchObject({
      rowCount: 3, importedCount: 2, failedCount: 1,
      rows: [
        { orderId: 'order-a', status: 'CONFIRMED', issues: [] },
        { orderId: 'order-b', status: 'CONFIRMED', issues: [{ severity: 'WARNING', message: 'Carrier normalized' }] },
        { orderId: 'order-b', trackingNumber: 'track-3', status: 'FAILED', issues: [{ severity: 'ERROR', code: '123', message: 'Invalid carrier' }] },
      ],
      issues: [{ severity: 'WARNING', message: 'Batch warning' }],
    });
    await expect(service.getCommandTrackingResult('command', { scopes: [] })).rejects.toThrow('Forbidden');
    await expect(service.getCommandTrackingResult('command', { tokenType: 'EXTENSION', permissions: ['ORDERS:READ'] })).rejects.toThrow('Forbidden');
  });

  test('keeps uncertain outcomes and unmatched Amazon errors at batch level', async () => {
    repository.findByCommandId.mockResolvedValue({
      _id: 'batch', shopId, status: 'FAILED', rowCount: 2,
      rows: ['order-a', 'order-b'].map(externalOrderId => ({ externalOrderId })),
      result: { importedCount: 1, failedCount: 1, processingReport: [
        '\tNumber of records processed\t\t2',
        '\tNumber of records successful\t\t1',
        'original-record-number\torder-id\torder-item-id\terror-code\terror-type\terror-message',
        '2\tunknown\t\t123\tError\tInvalid tracking number',
      ].join('\n') },
    });
    const result = await service.getCommandTrackingResult('command', { permissions: ['ORDERS:READ'] });
    expect(result.rows.map(row => row.status)).toEqual(['UNREPORTED', 'UNREPORTED']);
    expect(result.issues).toEqual([{ severity: 'ERROR', code: '123', message: 'Invalid tracking number' }]);
  });
});
