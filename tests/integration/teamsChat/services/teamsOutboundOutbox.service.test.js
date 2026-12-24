jest.mock('../../../../src/config', () => ({ ...jest.requireActual('../../../../src/config'), teams: { enabled: true, outboxEnabled: true } }));
const { teams } = require('../../../../src/config');
jest.mock('../../../../src/modules/integration/teamsChat/repositories/teamsOutboundMessage.repository', () => ({
  enqueue: jest.fn(), claimDue: jest.fn(), markSent: jest.fn(), retry: jest.fn(), fail: jest.fn(),
}));
jest.mock('../../../../src/modules/integration/teamsChat/services/teamsSync.service', () => ({ dispatchMessageToTeams: jest.fn() }));

const repository = require('../../../../src/modules/integration/teamsChat/repositories/teamsOutboundMessage.repository');
const teamsSync = require('../../../../src/modules/integration/teamsChat/services/teamsSync.service');
const service = require('../../../../src/modules/integration/teamsChat/services/teamsOutboundOutbox.service');

describe('Teams outbound outbox', () => {
  beforeEach(() => jest.clearAllMocks());
  test('creates one idempotent job for a direct Portal message', async () => {
    await service.enqueue({ conversation: { id: 'conv-1', type: 'DIRECT', participantAccountIds: ['a', 'b'] }, message: { id: 'msg-1', body: 'hello', senderAccountId: 'a' } });
    expect(repository.enqueue).toHaveBeenCalledWith(expect.objectContaining({ lngMessageId: 'msg-1', conversationId: 'conv-1', body: 'hello' }));
  });
  test('marks a successful Graph dispatch sent', async () => {
    repository.claimDue.mockResolvedValueOnce({ id: 'job-1', conversation: { id: 'conv-1', type: 'DIRECT' }, message: { id: 'msg-1', body: 'hello' } }).mockResolvedValueOnce(null);
    teamsSync.dispatchMessageToTeams.mockResolvedValue({ status: 'SYNCED' });
    await service.processDue();
    expect(repository.markSent).toHaveBeenCalledWith('job-1');
  });
  test('backs off transient failures instead of blocking chat', async () => {
    repository.claimDue.mockResolvedValueOnce({ id: 'job-1', attempts: 0, conversation: { id: 'conv-1', type: 'DIRECT' }, message: { id: 'msg-1', body: 'hello' } }).mockResolvedValueOnce(null);
    teamsSync.dispatchMessageToTeams.mockResolvedValue({ status: 'FAILED', error: 'timeout' });
    await service.processDue();
    expect(repository.retry).toHaveBeenCalledWith('job-1', expect.any(Date), 'timeout');
  });
});

test('disabled Teams never starts the timer, enqueues or claims existing retries', async () => {
  const scheduler = require('../../../../src/modules/integration/teamsChat/services/teamsOutboundOutboxScheduler.service');
  jest.clearAllMocks();
  jest.useFakeTimers();
  teams.enabled = false;
  try {
    scheduler.startTeamsOutboundOutboxScheduler();
    await jest.advanceTimersByTimeAsync(11000);
    await service.enqueue({ conversation: { type: 'DIRECT' }, message: { id: 'm', body: 'test' } });
    await expect(service.processDue()).resolves.toEqual({ processed: 0 });
    expect(repository.enqueue).not.toHaveBeenCalled();
    expect(repository.claimDue).not.toHaveBeenCalled();
    expect(teamsSync.dispatchMessageToTeams).not.toHaveBeenCalled();
  } finally {
    await scheduler.stopTeamsOutboundOutboxScheduler();
    teams.enabled = true;
    jest.useRealTimers();
  }
});

test('does not schedule another retry for a disabled dispatch', async () => {
  repository.claimDue.mockResolvedValueOnce({ _id: 'disabled' }).mockResolvedValueOnce(null);
  teamsSync.dispatchMessageToTeams.mockResolvedValueOnce({ status: 'DISABLED' });
  await service.processDue();
  expect(repository.fail).toHaveBeenCalledWith('disabled', 'DISABLED');
  expect(repository.retry).not.toHaveBeenCalled();
});
