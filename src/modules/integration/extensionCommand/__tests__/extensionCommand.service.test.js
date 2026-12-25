jest.mock('../../../auth/public', () => ({ canAccessScope: jest.fn(), getExtensionTokenMetadataByIds: jest.fn() }));
jest.mock('../repositories/extensionCommand.repository');
jest.mock('../../../../shared/utils/logger', () => ({ info: jest.fn() }));

const authPublic = require('../../../auth/public');
const repository = require('../repositories/extensionCommand.repository');
const logger = require('../../../../shared/utils/logger');
const service = require('../services/extensionCommand.service');

describe('extension command management', () => {
  test('Catalog agent visibility does not grant unrelated command history access in that shop', async () => {
    repository.listAgents.mockResolvedValue([{ _id: 'agent-1', shopId: 'catalog-shop' }]);
    authPublic.canAccessScope.mockImplementation((_, permission) => permission === 'CATALOG:READ');
    await expect(service.listCommands({ page: 1, limit: 20 }, {})).resolves.toEqual({
      items: [], total: 0, page: 1, limit: 20,
      summary: { total: 0, inProgress: 0, running: 0, succeeded: 0, needsAttention: 0 },
    });
  });
  test('extension command history is restricted to its authenticated agent and shop', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.listCommands.mockResolvedValue({ items: [{ _id: 'cmd-1' }] });
    await expect(service.listCurrentCommands({ clientId: 'rdc-1' }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' }))
      .resolves.toEqual({ items: [{ _id: 'cmd-1' }] });
    expect(repository.listCommands).toHaveBeenCalledWith({ agentId: 'agent-1', shopIds: ['shop-1'], page: 1, limit: 100 });
    await expect(service.listCurrentCommands({ clientId: 'rdc-1' }, {})).rejects.toMatchObject({ statusCode: 403 });
  });
  test('renews only the owned running lease and keeps the uploaded batch attached', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1' });
    repository.updateClaimed.mockImplementation(async ({ patch }) => patch);
    const before = Date.now();
    const result = await service.renewCommand('command-1', {
      clientId: 'rdc-1', leaseToken: 'secret-lease', importJobId: '507f1f77bcf86cd799439011',
    }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });
    // Five-minute inactivity + one-minute throttling + network margin.
    expect(result.leaseExpiresAt.getTime()).toBeGreaterThanOrEqual(before + 420000);
    expect(result.importJobId).toBe('507f1f77bcf86cd799439011');
    expect(repository.updateClaimed).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1', commandId: 'command-1', statuses: ['RUNNING'],
      leaseTokenHash: expect.not.stringContaining('secret-lease'),
    }));
  });

  test('does not resurrect an expired or foreign lease', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1' });
    repository.updateClaimed.mockResolvedValue(null);
    await expect(service.renewCommand('command-1', { clientId: 'rdc-1', leaseToken: 'wrong' },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.renewCommand('command-1', {}, {})).rejects.toMatchObject({ statusCode: 403 });
  });

  test('marks a mixed Etsy tracking batch as partially failed and stores its item results', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', provider: 'ETSY' });
    repository.updateClaimed.mockImplementation(async ({ patch }) => patch);

    const results = [
      { orderId: '4231418315', trackingNumber: '9214490374008505076402', carrier: 'USPS', etsyStatus: 'VERIFIED' },
      { orderId: '4231418316', trackingNumber: '9214490374008505076403', carrier: 'USPS', etsyStatus: 'FAILED', errorMessage: 'not visible' },
    ];
    const result = await service.completeCommand('command-1', {
      clientId: 'etsy-1', label: 'Etsy worker', leaseToken: 'x'.repeat(20), success: false, trackingResults: results,
    }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });

    expect(result.status).toBe('PARTIAL_FAILED');
    expect(result.trackingResults).toEqual(results);
  });

  test('keeps non-tracking Etsy command completion compatible without tracking results', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', provider: 'ETSY' });
    repository.updateClaimed.mockImplementation(async ({ patch }) => patch);

    const result = await service.completeCommand('command-1', {
      clientId: 'etsy-1', label: 'Etsy worker', leaseToken: 'x'.repeat(20), success: true,
    }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });

    expect(result.status).toBe('SUCCEEDED');
  });
  test('lists offline agents with redacted token metadata', async () => {
    repository.listAgents.mockResolvedValue([{ _id: '507f1f77bcf86cd799439012', extensionTokenId: '507f1f77bcf86cd799439013', shopId: '507f1f77bcf86cd799439011', clientId: 'rdc-1', label: 'RDC 01', lastSeenAt: new Date(Date.now() - 91_000) }]);
    authPublic.canAccessScope.mockReturnValue(true);
    authPublic.getExtensionTokenMetadataByIds.mockResolvedValue([{ id: '507f1f77bcf86cd799439013', name: 'RDC 01 token', tokenHint: 'ab12' }]);

    await expect(service.listManagementAgents({})).resolves.toEqual({ items: [expect.objectContaining({ status: 'OFFLINE', token: expect.objectContaining({ tokenHint: 'ab12' }) })] });
  });

  test('lists management agents for a Finance reader', async () => {
    repository.listAgents.mockResolvedValue([{ _id: 'agent-1', extensionTokenId: 'token-1', shopId: 'shop-1', clientId: 'rdc-1', label: 'RDC 01', lastSeenAt: new Date() }]);
    authPublic.canAccessScope.mockImplementation((_, permission) => permission === 'FINANCE:READ');
    authPublic.getExtensionTokenMetadataByIds.mockResolvedValue([]);

    await expect(service.listManagementAgents({})).resolves.toEqual({ items: [expect.objectContaining({ clientId: 'rdc-1' })] });
  });

  test('logs a single reconnection after an agent was offline', async () => {
    const lastSeenAt = new Date(Date.now() - 91_000);
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', lastSeenAt });
    repository.upsertAgent.mockResolvedValue({ _id: 'agent-1' });

    await service.heartbeat(
      { clientId: 'rdc-1', label: 'RDC 01', version: '0.3.0' },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1', scopes: [{ scopeType: 'shop', scopeId: 'shop-1' }] },
    );

    expect(repository.upsertAgent).toHaveBeenCalledWith(expect.objectContaining({ lastReconnectedAt: expect.any(Date) }));
    expect(logger.info).toHaveBeenCalledWith('extension_agent_reconnected', expect.objectContaining({ agentId: 'agent-1', clientId: 'rdc-1', shopId: 'shop-1' }));
  });

  test('expires the agent’s stale Etsy lease during heartbeat', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1' });
    repository.upsertAgent.mockResolvedValue({ _id: 'agent-1', provider: 'ETSY' });

    await service.heartbeat(
      { clientId: 'etsy-1', label: 'Etsy worker', provider: 'ETSY', protocolVersion: 1 },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1', scopes: [{ scopeType: 'shop', scopeId: 'shop-1' }] },
    );

    expect(repository.releaseExpired).toHaveBeenCalledWith('agent-1', expect.any(Date), 'ETSY');
  });

  test('queues a manual import with the agent-scoped active key', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.createCommand.mockResolvedValue({ _id: 'command-1' });

    await expect(service.queueCurrentOrderImport(
      { clientId: 'rdc-1', label: 'RDC 01', numDays: 1 },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1' },
    )).resolves.toEqual({ _id: 'command-1' });

    expect(repository.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: 'IMPORT_NEW_ORDERS', shopId: 'shop-1', agentId: 'agent-1', numDays: 1, activeOrderKey: 'agent-1:IMPORT_NEW_ORDERS',
    }));
  });

  test('rejects a duplicate active import before Amazon can be called', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.createCommand.mockRejectedValue({ code: 11000 });

    await expect(service.queueCurrentOrderImport(
      { clientId: 'rdc-1', label: 'RDC 01', numDays: 1 },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1' },
    )).rejects.toMatchObject({ statusCode: 409 });
  });

  test('auto-heals an orphan lock and succeeds in creating locked command on retry', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.createCommand
      .mockRejectedValueOnce({ code: 11000 })
      .mockResolvedValueOnce({ _id: 'command-healed' });
    repository.clearOrphanOrExpiredActiveLock.mockResolvedValue(true);

    const result = await service.queueCurrentOrderImport(
      { clientId: 'rdc-1', label: 'RDC 01', numDays: 1 },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1' },
    );

    expect(result).toEqual({ _id: 'command-healed' });
    expect(repository.clearOrphanOrExpiredActiveLock).toHaveBeenCalledWith('agent-1', expect.any(Date), 'agent-1:IMPORT_NEW_ORDERS');
  });

  test('queues a dated Ads import with the same agent lock', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.createCommand.mockResolvedValue({ _id: 'command-ads' });

    await expect(service.queueCurrentAdsImport(
      { clientId: 'rdc-1', label: 'RDC 01', dateFrom: '2026-08-23', dateTo: '2026-08-23' },
      { tokenType: 'EXTENSION', extensionTokenId: 'token-1' },
    )).resolves.toEqual({ _id: 'command-ads' });

    expect(repository.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: 'IMPORT_ADS_SPEND', shopId: 'shop-1', agentId: 'agent-1', dateFrom: '2026-08-23', dateTo: '2026-08-23', activeOrderKey: 'agent-1:IMPORT_ADS_SPEND:2026-08-23:2026-08-23',
    }));
  });

  test('records a transaction failure without advancing its checkpoint', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.updateClaimed.mockResolvedValue({
      _id: 'command-1',
      type: 'IMPORT_TRANSACTIONS',
      financeScheduleId: 'schedule-1',
      agentId: 'agent-1',
      dateTo: '2026-09-08',
    });

    await service.completeCommand('command-1', {
      clientId: 'rdc-1',
      label: 'RDC 01',
      leaseToken: 'x'.repeat(20),
      success: false,
    }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });

    expect(repository.markFinanceScheduleCompleted).toHaveBeenCalledWith(expect.objectContaining({
      source: 'TRANSACTIONS',
      success: false,
      lastSuccessfulDate: null,
    }));
  });

  test('advances a transaction checkpoint only after a successful command', async () => {
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.updateClaimed.mockResolvedValue({
      _id: 'command-1',
      type: 'IMPORT_TRANSACTIONS',
      financeScheduleId: 'schedule-1',
      agentId: 'agent-1',
      dateTo: '2026-09-08',
    });

    await service.completeCommand('command-1', {
      clientId: 'rdc-1',
      label: 'RDC 01',
      leaseToken: 'x'.repeat(20),
      success: true,
    }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });

    expect(repository.markFinanceScheduleCompleted).toHaveBeenCalledWith(expect.objectContaining({
      source: 'TRANSACTIONS',
      success: true,
      lastSuccessfulDate: '2026-09-08',
    }));
  });

  test.each([
    ['fixed-time success', 'FIXED_TIMES', true, '2026-09-16', '2026-09-18T00:00:00Z'],
    ['a future fixed time within 30 seconds', 'FIXED_TIMES', true, '2026-09-16', '2026-09-17T00:45:00Z', '07:45'],
    ['fixed-time failure', 'FIXED_TIMES', false, '2026-09-10', '2026-09-18T00:00:00Z'],
    ['fixed-time backfill', 'FIXED_TIMES', true, '2026-09-10', '2026-09-17T00:45:58Z'],
    ['interval success', 'INTERVAL', true, '2026-09-16', '2026-09-18T00:44:58Z'],
    ['interval failure', 'INTERVAL', false, '2026-09-10', '2026-09-18T00:44:58Z'],
  ])('sets the next transaction run after %s', async (_scenario, scheduleType, success, dateTo, nextRunAt, fixedTime = '07:00') => {
    const now = new Date('2026-09-17T00:44:58Z');
    jest.useFakeTimers().setSystemTime(now);
    try {
      repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
      repository.findFinanceScheduleById.mockResolvedValueOnce({
        scheduleType, fixedTimes: [fixedTime], timezone: 'Asia/Ho_Chi_Minh', intervalMinutes: 1440,
      });
      repository.updateClaimed.mockResolvedValue({ type: 'IMPORT_TRANSACTIONS', agentId: 'agent-1', financeScheduleId: 'schedule-1', dateTo });
      await service.completeCommand('command-1', { clientId: 'rdc-1', label: 'RDC 01', leaseToken: 'x'.repeat(20), success }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });
      expect(repository.markFinanceScheduleCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
        nextRunAt: new Date(nextRunAt), lastSuccessfulDate: success ? dateTo : null,
      }));
    } finally { jest.useRealTimers(); }
  });

  test.each(['IMPORT_TRANSACTIONS', 'IMPORT_SETTLEMENTS'])('a manual %s import does not change its schedule', async (type) => {
    repository.markFinanceScheduleCompleted.mockClear();
    repository.findAgentForToken.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.updateClaimed.mockResolvedValue({ type, agentId: 'agent-1', dateTo: '2026-09-16' });
    await service.completeCommand('command-1', { clientId: 'rdc-1', label: 'RDC 01', leaseToken: 'x'.repeat(20), success: true }, { tokenType: 'EXTENSION', extensionTokenId: 'token-1' });
    expect(repository.markFinanceScheduleCompleted).not.toHaveBeenCalled();
  });

  test('lets a Finance operator enable only its shop settlement schedule', async () => {
    const financeAuth = { accountId: 'account-1' };
    repository.findAgentById.mockResolvedValue({ _id: 'agent-1', shopId: 'shop-1' });
    repository.findFinanceSchedule.mockResolvedValue({ _id: 'schedule-1', enabled: false });
    repository.upsertFinanceSchedule.mockResolvedValue({ _id: 'schedule-1', source: 'SETTLEMENTS', enabled: true });
    authPublic.canAccessScope.mockImplementation((_auth, permission) => permission === 'FINANCE:WRITE');

    await expect(service.upsertFinanceSchedule('agent-1', 'SETTLEMENTS', { enabled: true }, financeAuth))
      .resolves.toEqual(expect.objectContaining({ source: 'SETTLEMENTS', enabled: true }));

    expect(repository.upsertFinanceSchedule).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1',
      source: 'SETTLEMENTS',
      enabled: true,
    }));
  });

  test('lists commands for a Finance reader', async () => {
    repository.listAgents.mockResolvedValue([{ _id: 'agent-1', shopId: 'shop-1' }]);
    repository.listCommands.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    authPublic.canAccessScope.mockImplementation((_auth, permission) => permission === 'FINANCE:READ');

    await expect(service.listCommands({ page: 1, limit: 20 }, { accountId: 'account-1' }))
      .resolves.toEqual({ items: [], total: 0, page: 1, limit: 20 });
  });
});

describe('per-client pause', () => {
  const user = { accountId: 'u' };
  const auth = { tokenType: 'EXTENSION', extensionTokenId: 'token', scopes: [{ scopeType: 'shop', scopeId: 'shop' }] };
  const agent = { _id: 'agent', shopId: 'shop', clientId: 'pc', paused: true, lastSeenAt: new Date() };
  beforeEach(() => {
    jest.clearAllMocks();
    authPublic.canAccessScope.mockReturnValue(true);
    repository.findAgentById.mockResolvedValue(agent);
    repository.findAgentForToken.mockResolvedValue(agent);
  });

  test('requires an operator with write scope on the client shop', async () => {
    authPublic.canAccessScope.mockReturnValue(false);
    await expect(service.setAgentPaused('agent', true, user)).rejects.toMatchObject({ statusCode: 403 });
    expect(authPublic.canAccessScope).toHaveBeenCalledWith(user, 'ORDERS:WRITE', { scopeType: 'shop', scopeId: 'shop' });
    authPublic.canAccessScope.mockReturnValue(true);
    await expect(service.setAgentPaused('agent', false, auth)).rejects.toMatchObject({ statusCode: 403 });
    expect(repository.setAgentPaused).not.toHaveBeenCalled();
  });

  test('keeps paused clients manageable and excludes them from active destinations', async () => {
    const other = { ...agent, _id: 'other', paused: false };
    repository.listAgents.mockResolvedValue([agent, other]);
    authPublic.getExtensionTokenMetadataByIds.mockResolvedValue([]);
    expect((await service.listManagementAgents(user)).items.map(a => a.status)).toEqual(['PAUSED', 'ONLINE']);
    await expect(service.listAgents(user)).resolves.toEqual([other]);
  });

  test('blocks new claims and all manual starts, but allows renewal of a running command', async () => {
    const input = { clientId: 'pc', agentId: 'agent', shopId: 'shop', type: 'IMPORT_NEW_ORDERS' };
    await expect(service.claimNext(input, auth)).resolves.toBeNull();
    expect(repository.claimNext).not.toHaveBeenCalled();
    await expect(service.createCommand(input, user)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.queueCurrentOrderImport(input, auth)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.queueCurrentAdsImport(input, auth)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.requestFinanceScheduleNow('agent', 'ADS', user)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.requestTrackingScheduleNow('agent', user)).rejects.toMatchObject({ statusCode: 409 });
    expect(repository.createCommand).not.toHaveBeenCalled();
    repository.updateClaimed.mockResolvedValueOnce({ status: 'RUNNING' });
    await expect(service.renewCommand('cmd', { ...input, leaseToken: 'abc' }, auth)).resolves.toMatchObject({ status: 'RUNNING' });
  });

  test.each(['Order', 'Finance', 'Tracking'])('leaves the %s schedule intact without retrying offline', async kind => {
    repository['listDue' + kind + 'Schedules'].mockResolvedValueOnce([{ agentId: 'agent', _id: 'due' }]);
    await service['dispatchDue' + kind + 'Schedules']();
    expect(repository['claimDue' + kind + 'Schedule']).not.toHaveBeenCalled();
    expect(repository['postpone' + kind + 'Schedule']).not.toHaveBeenCalled();
  });
});
