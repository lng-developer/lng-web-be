const mockRepository = {
  adjust: jest.fn(),
  findById: jest.fn(),
  list: jest.fn(),
  summarize: jest.fn(),
};

jest.mock('../../../src/modules/workScore/repositories/workScore.repository', () => mockRepository);
jest.mock('../../../src/modules/organization/public', () => ({
  listTeamMembers: jest.fn(),
}));

const service = require('../../../src/modules/workScore/services/workScore.service');
const organizationPublic = require('../../../src/modules/organization/public');

const shopOne = '660000000000000000000001';
const shopTwo = '660000000000000000000002';
const worker = '660000000000000000000003';

describe('workScore authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRepository.list.mockResolvedValue({ items: [], total: 0 });
    mockRepository.summarize.mockResolvedValue({ totalPoints: 0, totalFiles: 0 });
    organizationPublic.listTeamMembers.mockResolvedValue({
      leaders: [{ accountId: worker }],
      members: [{ accountId: '660000000000000000000005' }],
    });
  });

  test('global reader can query all shops', async () => {
    await service.listScores({}, { permissions: ['WORK_SCORES:READ'] });
    expect(mockRepository.list).toHaveBeenCalledWith({});
  });

  test('adjust permission also grants the read needed by the adjustment workspace', async () => {
    await service.listScores({}, { permissions: ['WORK_SCORES:ADJUST'] });
    expect(mockRepository.list).toHaveBeenCalledWith({});
  });

  test('scoped reader is restricted to exact shops and cross-shop query is denied', async () => {
    const auth = { scopes: [{ scopeType: 'shop', scopeId: shopOne, permissions: ['WORK_SCORES:READ'] }] };
    await service.listScores({}, auth);
    expect(mockRepository.list).toHaveBeenCalledWith({ shopIds: [shopOne] });
    await expect(service.listScores({ shopId: shopTwo }, auth)).rejects.toMatchObject({ statusCode: 403 });
  });

  test('team-scoped DESIGN:WORK is self-only across all shops', async () => {
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['DESIGN:WORK'] }],
    };
    await service.summarizeScores({}, auth);
    expect(mockRepository.summarize).toHaveBeenCalledWith({ workerId: worker });
  });

  test('team-scoped PRODUCTION:SCALE_WORK is self-only across all shops', async () => {
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['PRODUCTION:SCALE_WORK'] }],
    };
    await service.summarizeScores({}, auth);
    expect(mockRepository.summarize).toHaveBeenCalledWith({ workerId: worker });
  });

  test('team-scoped PRODUCTION:READ is self-only across all shops', async () => {
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['PRODUCTION:READ'] }],
    };
    await service.summarizeScores({}, auth);
    expect(mockRepository.summarize).toHaveBeenCalledWith({ workerId: worker });
  });

  test('team-scoped WORK_SCORES:READ reads scores for team members only', async () => {
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['WORK_SCORES:READ'] }],
    };
    await service.listScores({}, auth);
    expect(mockRepository.list).toHaveBeenCalledWith({
      workerIds: [worker, '660000000000000000000005'],
      scoreTeams: ['660000000000000000000004'],
    });
  });

  test('team-scoped WORK_SCORES:READ can read team member score detail across shops', async () => {
    mockRepository.findById.mockResolvedValue({ _id: 'score-id', shopId: shopTwo, workerId: '660000000000000000000005', status: 'ACTIVE' });
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['WORK_SCORES:READ'] }],
    };
    await expect(service.getScore('score-id', auth)).resolves.toMatchObject({ _id: 'score-id' });
  });

  test('team-scoped WORK_SCORES:READ cannot read outside-team score detail', async () => {
    mockRepository.findById.mockResolvedValue({ _id: 'score-id', shopId: shopTwo, workerId: 'other-worker', status: 'ACTIVE' });
    const auth = {
      accountId: worker,
      scopes: [{ scopeType: 'team', scopeId: '660000000000000000000004', permissions: ['WORK_SCORES:READ'] }],
    };
    await expect(service.getScore('score-id', auth)).rejects.toMatchObject({ statusCode: 403 });
  });

  test('detail and adjustment repeat exact shop authorization', async () => {
    mockRepository.findById.mockResolvedValue({ _id: 'score-id', shopId: shopTwo, workerId: worker, status: 'ACTIVE' });
    const auth = { scopes: [{ scopeType: 'shop', scopeId: shopOne, permissions: ['WORK_SCORES:ADJUST'] }] };
    await expect(service.voidScore('score-id', { reason: 'Duplicate', expectedVersion: 0 }, auth))
      .rejects.toMatchObject({ statusCode: 403 });
  });
});

test('shopless idea score detail follows self and team reads, never a shop grant', async () => {
  const score = { workerId: worker, shopId: null, contextSnapshot: { ideaScope: 'TEAM' } };
  mockRepository.findById.mockResolvedValue(score);
  const scope = { scopeType: 'team', scopeId: shopTwo, permissions: ['DESIGN:WORK'] };
  await expect(service.getScore('one', { accountId: worker, scopes: [scope] })).resolves.toEqual(score);
  await expect(service.getScore('one', { accountId: shopTwo, scopes: [scope] })).rejects.toMatchObject({ statusCode: 403 });
  const shop = { scopeType: 'shop', scopeId: shopOne, permissions: ['WORK_SCORES:READ', 'WORK_SCORES:ADJUST'] };
  await expect(service.getScore('one', { scopes: [shop] })).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.overrideScore('one', { points: 6, reason: 'reviewed', expectedVersion: 0 },
    { scopes: [shop] })).rejects.toMatchObject({ statusCode: 403 });
});

test('team adjustment is confined to the actual design team of the shopless score', async () => {
  const score = { _id: 'one', workerId: worker, shopId: null, teamId: shopTwo, status: 'ACTIVE',
    finalPoints: 2, scoreLevel: 'STANDARD', contextSnapshot: { ideaScope: 'TEAM', designTeamId: shopTwo } };
  mockRepository.findById.mockResolvedValue(score);
  mockRepository.adjust.mockResolvedValue({ ...score, finalPoints: 4 });
  const adjust = scopeId => service.overrideScore('one', { points: 4, reason: 'reviewed', expectedVersion: 0 },
    { accountId: shopOne, scopes: [{ scopeType: 'team', scopeId, permissions: ['WORK_SCORES:ADJUST'] }] });
  await expect(adjust(shopOne)).rejects.toMatchObject({ statusCode: 403 });
  await expect(adjust(shopTwo)).resolves.toMatchObject({ finalPoints: 4 });
});

test('own workers keep personal scores alongside a shop grant while expired scopes grant nothing', async () => {
  const own = { scopeType: 'own', scopeId: null, permissions: ['DESIGN:WORK'] };
  const shop = { scopeType: 'shop', scopeId: shopOne, permissions: ['WORK_SCORES:READ'] };
  const auth = { accountId: worker, scopes: [own, shop] };
  const score = { shopId: null, workerId: worker, contextSnapshot: { ideaScope: 'TEAM', designTeamId: shopTwo } };
  mockRepository.findById.mockResolvedValue(score);
  await expect(service.getScore('one', auth)).resolves.toEqual(score);
  await service.summarizeScores({}, auth);
  expect(mockRepository.summarize).toHaveBeenCalledWith(expect.objectContaining({ managerShopIds: [shopOne], selfId: worker }));
  const expired = scopes => ({ accountId: worker, scopes: scopes.map(s => ({ ...s, validUntil: '2020-01-01' })) });
  const team = { ...own, scopeType: 'team', scopeId: shopTwo };
  await expect(service.listScores({}, expired([own, shop, team]))).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.getScore('one', expired([team]))).rejects.toMatchObject({ statusCode: 403 });
});
