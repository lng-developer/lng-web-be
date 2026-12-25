jest.mock('../../../src/modules/auth/public', () => ({
  extensionAllows: (auth, type) => type === 'IMPORT_ADS_SPEND',
  canAction: (auth, permission) => permission === 'EXTENSION_COMMANDS:IMPORT_ADS_SPEND',
  canAccessScope: () => true,
}));
jest.mock('../../../src/modules/integration/amazonTrackingSubmission/public', () => ({}));
jest.mock('../../../src/modules/integration/extensionCommand/repositories/extensionCommand.repository', () => ({
  findAgentForToken: jest.fn(), findAgentById: jest.fn(), listCommands: jest.fn(), updateClaimed: jest.fn(),
}));

const service = require('../../../src/modules/integration/extensionCommand/services/extensionCommand.service');
const repository = require('../../../src/modules/integration/extensionCommand/repositories/extensionCommand.repository');
const agent = { _id: 'agent', shopId: 'A' };
const auth = { actionRbac: true, tokenType: 'EXTENSION', extensionTokenId: 'token', scopes: [{ scopeId: 'A' }] };

test('extension list and completion constrain command type and shop, including payload type', async () => {
  repository.findAgentForToken.mockResolvedValue(agent);
  await service.listCurrentCommands({}, auth);
  expect(repository.listCommands).toHaveBeenCalledWith(expect.objectContaining({ allowedTypes: ['IMPORT_ADS_SPEND'], shopIds: ['A'] }));
  await expect(service.completeCommand('id', { trackingResults: [] }, auth)).rejects.toMatchObject({ statusCode: 403 });
  expect(repository.updateClaimed).not.toHaveBeenCalled();
  repository.findAgentForToken.mockResolvedValue({ ...agent, shopId: 'B' });
  await expect(service.listCurrentCommands({}, auth)).rejects.toMatchObject({ statusCode: 403 });
});

test('schedule writes cannot run a different finance source indirectly', async () => {
  repository.findAgentById.mockResolvedValue(agent);
  await expect(service.upsertFinanceSchedule('agent', 'SETTLEMENTS', { enabled: true }, { actionRbac: true }))
    .rejects.toMatchObject({ statusCode: 403 });
});
