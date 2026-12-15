const crypto = require('crypto');
jest.mock('../../../order/public', () => ({
  findItemsForMarketplaceConfirmation: jest.fn(),
  findItemsByIds: jest.fn(),
  listItemsByOrderIds: jest.fn(),
}));
jest.mock('../../../shipment/public');
jest.mock('../../../auth/public');
jest.mock('../repositories/amazonTrackingSubmission.repository');
jest.mock('../../extensionCommand/repositories/extensionCommand.repository');
const service = require('../services/amazonTrackingSubmission.service');
const order = require('../../../order/public');
const shipment = require('../../../shipment/public');
const authPort = require('../../../auth/public');
const repository = require('../repositories/amazonTrackingSubmission.repository');
const commands = require('../../extensionCommand/repositories/extensionCommand.repository');

const shopId = '507f1f77bcf86cd799439011';
const orderId = '507f1f77bcf86cd799439021';
const itemIds = ['507f1f77bcf86cd799439012', '507f1f77bcf86cd799439013'];
const shipmentIds = ['507f1f77bcf86cd799439014', '507f1f77bcf86cd799439015'];
const auth = { permissions: ['ORDERS:WRITE', 'ORDERS:READ'] };
let items;
let shipments;
beforeEach(() => {
  jest.resetAllMocks();
  shipment.normalizeTrackingForAmazon.mockImplementation(jest.requireActual('../../../shipment/public').normalizeTrackingForAmazon);
  authPort.canAccessScope.mockReturnValue(true);
  items = itemIds.map((_id, index) => ({ _id, orderId, externalItemId: `17576883483024${index}`, quantity: 2, quantityOverride: 2, marketplaceQuantity: 1 }));
  shipments = shipmentIds.map((_id, index) => ({ _id, shopId, orderId, orderItemId: itemIds[index], externalOrderId: '111-5476345-6321833', status: 'SHIPPED', carrier: 'USPS Ground Advantage', trackingNumber: `TRACK00${index}`, reportedShippedAt: new Date('2026-11-26'), marketplaceConfirmationStatus: 'PENDING' }));
  order.findItemsByIds.mockImplementation(async () => items);
  order.findItemsForMarketplaceConfirmation.mockImplementation(async () => items);
  order.listItemsByOrderIds.mockImplementation(async () => items);
  shipment.findByIds.mockImplementation(async (ids) => shipments.filter(({ _id }) => ids.includes(_id)));
  repository.create.mockImplementation(async (data) => ({ _id: 'draft', ...data }));
});

test('maps a split shipment to the US confirmation columns with the actual carrier and service', async () => {
  Object.assign(shipments[0], { carrier: 'DHL eCommerce', vendorShipMethod: 'DHL Parcel Expedited', trackingNumber: 'GM0123456789' });
  const preview = await service.previewSubmission({ shopId, shipmentIds: [shipmentIds[0]] }, auth);
  const [headers, line] = preview.tsv.split('\r\n').map(row => row.split('\t'));
  expect(headers).toHaveLength(19);
  expect(line).toHaveLength(headers.length);
  expect(headers.slice(0, 9)).toEqual([
    'order-id', 'order-item-id', 'quantity', 'ship-date', 'carrier-code', 'carrier-name',
    'tracking-number', 'ship-method', 'transparency_code',
  ]);
  expect(line.slice(0, 8)).toEqual([
    shipments[0].externalOrderId, items[0].externalItemId, '1', '2026-11-25',
    'DHL eCommerce', '', 'GM0123456789', 'DHL Parcel Expedited',
  ]);
  expect(line.slice(8).every(value => value === '')).toBe(true);
});

test('manual TSV exports one Amazon pack while internal quantities are two', async () => {
  await service.createManualDraft({ shopId, shipmentIds }, auth);
  const saved = repository.create.mock.calls[0][0];
  expect(saved.rows.map(row => row.quantity)).toEqual([1, 1]);
  expect(saved.tsv.trim().split('\r\n').slice(1).map(line => line.split('\t')[2])).toEqual(['1', '1']);
  expect(items.map(item => item.quantity)).toEqual([2, 2]);
});

test('automatic item-level tracking preview uses the marketplace quantities', async () => {
  const result = await service.previewSubmission({ shopId, shipmentIds }, auth);
  expect(result.items.map(item => item.quantity)).toEqual(['1', '1']);
  expect(result.tsv.trim().split('\r\n').slice(1).map(line => line.split('\t')[2])).toEqual(['1', '1']);
});

test('automatic submission persists original quantities in both rows and the uploaded file', async () => {
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  commands.createCommand.mockResolvedValue({ _id: 'command' });
  repository.updateById.mockResolvedValue({ _id: 'draft' });
  await service.createSubmission({ shopId, shipmentIds, agentId: 'agent' }, auth);
  const saved = repository.create.mock.calls[0][0];
  expect(saved.rows.map(row => row.quantity)).toEqual([1, 1]);
  expect(saved.tsv.trim().split('\r\n').slice(1).map(line => line.split('\t')[2])).toEqual(['1', '1']);
});

test.each([
  ['FASTUS', '9214490123456700000018', undefined],
  ['FASTUS', '9214490123456700000018', 'standard'],
  ['USPS', '9214490123456700000018', undefined],
  ['supplier', '4201234567899214490123456700000018', undefined],
  ['supplier', '9214490123456700000018', 'standard'],
  ['supplier', '4201234567899214490123456700000018', 'Standard'],
])('queues selected Mangotee %s tracking %s (%s) with the verified USPS service', async (carrier, trackingNumber, vendorShipMethod) => {
  Object.assign(shipments[0], { provider: 'MANGOTEE', carrier, trackingNumber, vendorShipMethod });
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  commands.createCommand.mockResolvedValue({ _id: 'command' });
  repository.updateById.mockResolvedValue({ _id: 'draft' });

  const payload = { shopId, shipmentIds: [shipmentIds[0]], agentId: 'agent', allowBacklogTrackingFallback: true };
  const preview = await service.previewSubmission(payload, auth);
  expect(preview.items[0]).toMatchObject({
    isReady: true, issues: [], carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage',
    trackingNumber: '9214490123456700000018',
  });
  await service.createSubmission(payload, auth);

  const saved = repository.create.mock.calls[0][0];
  expect(saved.rows).toMatchObject([{
    carrierCode: 'USPS', shipMethod: 'USPS Ground Advantage', trackingNumber: '9214490123456700000018',
  }]);
  expect(saved.tsv).toContain('\tUSPS\t\t9214490123456700000018\tUSPS Ground Advantage\t');
  expect(commands.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'UPLOAD_TRACKING', status: 'QUEUED' }));
});

test.each([
  ['FedEx', null, 'TRACK001', 'missing_ship_method'],
  ['USPS', 'UPS Ground', 'TRACK001', 'carrier_method_mismatch'],
  ['UPS', 'UPS Ground', '9214490123456700000018', 'tracking_carrier_mismatch'],
  ['USPS', 'USPS Priority Mail', '9214490123456700000018', 'tracking_method_mismatch'],
])('keeps %s visible but blocks an incomplete or conflicting shipment (%s)', async (carrier, vendorShipMethod, trackingNumber, issue) => {
  Object.assign(shipments[0], { provider: 'LENFUL', carrier, vendorShipMethod, trackingNumber });
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  const payload = { shopId, shipmentIds: [shipmentIds[0]], agentId: 'agent', allowBacklogTrackingFallback: true };
  const preview = await service.previewSubmission(payload, auth);
  expect(preview.items[0]).toMatchObject({ carrierCode: carrier, issues: [issue], isReady: false });
  expect(preview.rowCount).toBe(0);
  await expect(service.createSubmission(payload, auth)).rejects.toThrow(issue);
  expect(repository.create).not.toHaveBeenCalled();
});

test('preview does not group an unresolved item into an order-wide confirmation', async () => {
  items[0].marketplaceQuantity = null;
  shipments[1].trackingNumber = shipments[0].trackingNumber;
  const result = await service.previewSubmission({ shopId, shipmentIds }, auth);
  expect(result.tsv.trim().split('\r\n')[1].split('\t').slice(1, 3)).toEqual([items[1].externalItemId, '1']);
  expect(result.items.some(row => row.issues.includes('missing_marketplace_quantity'))).toBe(true);
  expect(new Set(result.items.map(row => row.key)).size).toBe(result.items.length);
});

test('only confirms the selected items even when they share a tracking number', async () => {
  shipments[1].trackingNumber = shipments[0].trackingNumber;
  shipment.findByIds.mockResolvedValue([shipments[0]]);
  const selection = { shopId, shipmentIds: [shipmentIds[0]] };
  const result = await service.previewSubmission(selection, auth);
  const toItems = tsv => tsv.trim().split('\r\n').slice(1).map(line => line.split('\t').slice(1, 3));
  expect(toItems(result.tsv)).toEqual([[items[0].externalItemId, '1']]);
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  commands.createCommand.mockResolvedValue({ _id: 'command' });
  repository.updateById.mockResolvedValue({ _id: 'draft' });
  await service.createSubmission({ ...selection, agentId: 'agent' }, auth);
  expect(toItems(repository.create.mock.calls[0][0].tsv)).toEqual(toItems(result.tsv));
});

test('groups a complete order with matching shipment details in both preview and upload', async () => {
  shipments[1].trackingNumber = shipments[0].trackingNumber;
  const preview = await service.previewSubmission({ shopId, shipmentIds }, auth);
  expect(preview.rowCount).toBe(1);
  expect(preview.items[0]).toMatchObject({ shipmentIds, itemCount: 2, externalItemId: '', quantity: '' });
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  commands.createCommand.mockResolvedValue({ _id: 'command' });
  repository.updateById.mockResolvedValue({ _id: 'draft' });
  await service.createSubmission({ shopId, shipmentIds, agentId: 'agent' }, auth);
  expect(repository.create.mock.calls[0][0].tsv).toBe(preview.tsv);
});

test('blocks draft and automatic dispatch when an overridden item has no original evidence', async () => {
  items[0].marketplaceQuantity = null;
  await expect(service.createManualDraft({ shopId, shipmentIds }, auth)).rejects.toThrow(/marketplace quantity/i);
  commands.findAgentById.mockResolvedValue({ _id: 'agent', shopId });
  await expect(service.createSubmission({ shopId, shipmentIds, agentId: 'agent' }, auth)).rejects.toThrow(/marketplace quantity/i);
  expect(repository.create).not.toHaveBeenCalled();
  expect(commands.createCommand).not.toHaveBeenCalled();
});

function oldDraft(quantity = 2) {
  return { _id: '507f1f77bcf86cd799439016', shopId, status: 'DRAFT', explicitTrackingData: true, rows: [{ shipmentId: shipmentIds[0], orderItemId: itemIds[0], externalOrderId: shipments[0].externalOrderId, externalItemId: items[0].externalItemId }],
    tsv: `order-id\torder-item-id\tquantity\r\n${shipments[0].externalOrderId}\t${items[0].externalItemId}\t${quantity}\r\n` };
}

test('rejects downloading a stale draft containing the internal quantity', async () => {
  repository.findById.mockResolvedValue(oldDraft());
  await expect(service.getSubmission('draft', auth)).rejects.toThrow(/recreate/i);
});

test('allows an existing draft with the correct marketplace quantity', async () => {
  repository.findById.mockResolvedValue(oldDraft(1));
  await expect(service.getSubmission('draft', auth)).resolves.toMatchObject({ id: '507f1f77bcf86cd799439016' });
});

test('validates persisted drafts through shipment linkage when row schema omits orderItemId', async () => {
  const Model = require('../models/amazonTrackingSubmission.model');
  const persisted = new Model(oldDraft(1)).toObject();
  expect(persisted.rows[0].orderItemId).toBeUndefined();
  repository.findById.mockResolvedValue(persisted);
  await expect(service.getSubmission('draft', auth)).resolves.toMatchObject({ tsv: persisted.tsv });
  expect(shipment.findByIds).toHaveBeenCalledWith([shipmentIds[0]]);
});

test('blocks a queued stale payload before the extension receives its TSV', async () => {
  commands.findAgentForToken.mockResolvedValue({ _id: 'agent' });
  commands.findCommandById.mockResolvedValue({ _id: 'command', agentId: 'agent', leaseTokenHash: crypto.createHash('sha256').update('lease').digest('hex') });
  repository.findByCommandId.mockResolvedValue(oldDraft());
  await expect(service.getLeasedPayload('command', { clientId: 'client', leaseToken: 'lease' }, { tokenType: 'EXTENSION', extensionTokenId: 'token' })).rejects.toThrow(/recreate/i);
});

test('blocks legacy upload files even when marketplace quantities match', async () => {
  commands.findAgentForToken.mockResolvedValue({ _id: 'agent' });
  commands.findCommandById.mockResolvedValue({ _id: 'command', agentId: 'agent', leaseTokenHash: crypto.createHash('sha256').update('lease').digest('hex') });
  const legacy = { ...oldDraft(1), explicitTrackingData: false };
  repository.findByCommandId.mockResolvedValue(legacy);
  repository.findById.mockResolvedValue(legacy);
  await expect(service.getLeasedPayload('command', { clientId: 'client', leaseToken: 'lease' }, { tokenType: 'EXTENSION', extensionTokenId: 'token' })).rejects.toThrow(/explicit shipping details/);
  await expect(service.getSubmission('draft', auth)).rejects.toThrow(/explicit shipping details/);
});

test('replacement tracking uses the original Amazon order and item for any vendor', async () => {
  items[0] = { ...items[0], replacementOfOrderItemId: 'original', marketplaceExternalOrderId: '113-9411149-2297056', marketplaceExternalItemId: '175559378622321' };
  shipments[0].externalOrderId = '113-9411149-2297056-R1';
  shipments[0].provider = 'ANY_VENDOR';
  const result = await service.previewSubmission({ shopId, shipmentIds: [shipmentIds[0]] }, auth);
  expect(result.tsv.trim().split('\r\n')[1].split('\t').slice(0, 3)).toEqual(['113-9411149-2297056', '175559378622321', '1']);
});

test('selected preview refuses missing shipments and shipments from another shop', async () => {
  const selection = { shopId, shipmentIds };
  shipments[1].shopId = '507f1f77bcf86cd799439099';
  await expect(service.previewSubmission(selection, auth)).rejects.toThrow('Select existing shipments from the same shop');
  shipments.pop();
  await expect(service.previewSubmission(selection, auth)).rejects.toThrow('Select existing shipments from the same shop');
  expect(order.findItemsByIds).not.toHaveBeenCalled();
});
