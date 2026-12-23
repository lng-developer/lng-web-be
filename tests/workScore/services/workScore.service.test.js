const mockRepository = {
  adjust: jest.fn(),
  findById: jest.fn(),
  upsertSourceScore: jest.fn(),
};
const mockRuleRepository = {
  findActive: jest.fn(),
  list: jest.fn(),
  upsert: jest.fn(),
};

jest.mock('../../../src/modules/workScore/repositories/workScore.repository', () => mockRepository);
jest.mock('../../../src/modules/workScore/repositories/workScoreRule.repository', () => mockRuleRepository);
jest.mock('../../../src/modules/hr/public', () => ({
  listEmployeeProfilesByAccountIds: jest.fn().mockResolvedValue([{ fullName: 'Worker' }]),
}));
jest.mock('../../../src/modules/organization/public', () => ({
  listAccountOrganizationSummaries: jest.fn().mockResolvedValue([{}]),
}));

const service = require('../../../src/modules/workScore/services/workScore.service');

const baseDesign = {
  designTaskId: '660000000000000000000001',
  submissionId: '660000000000000000000002',
  assetId: '660000000000000000000003',
  shopId: '660000000000000000000004',
  workerId: '660000000000000000000005',
  taskType: 'PSD_TEMPLATE',
  priority: 'HIGH',
};

describe('workScore.service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRepository.upsertSourceScore.mockReset();
    mockRuleRepository.findActive.mockReset();
    mockRuleRepository.findActive.mockResolvedValue(null);
  });

  test('records Design points using the existing task and priority rule', async () => {
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);

    const row = await service.recordDesignSubmissionScore(baseDesign);

    expect(row).toMatchObject({ basePoints: 3, finalPoints: 3.75, scoreLevel: 'HARD' });
  });

  test('uses the priority-specific Design rule without applying a multiplier', async () => {
    mockRuleRepository.findActive.mockResolvedValueOnce({
      _id: 'rule-id',
      points: 7,
    });
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);

    const row = await service.recordDesignSubmissionScore(baseDesign);

    expect(mockRuleRepository.findActive).toHaveBeenCalledWith({
      sourceType: 'DESIGN_SUBMISSION',
      taskType: 'PSD_TEMPLATE',
      priority: 'HIGH',
      scaleDifficultyLevel: null,
    });
    expect(row).toMatchObject({ basePoints: 7, finalPoints: 7, scoreLevel: 'STANDARD' });
  });

  test('falls back to the generic Design rule when no priority-specific rule exists', async () => {
    mockRuleRepository.findActive
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'generic-rule', points: 5 });
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);

    const row = await service.recordDesignSubmissionScore(baseDesign);

    expect(mockRuleRepository.findActive).toHaveBeenNthCalledWith(1, {
      sourceType: 'DESIGN_SUBMISSION',
      taskType: 'PSD_TEMPLATE',
      priority: 'HIGH',
      scaleDifficultyLevel: null,
    });
    expect(mockRuleRepository.findActive).toHaveBeenNthCalledWith(2, {
      sourceType: 'DESIGN_SUBMISSION',
      taskType: 'PSD_TEMPLATE',
      priority: null,
      scaleDifficultyLevel: null,
    });
    expect(row).toMatchObject({ basePoints: 5, finalPoints: 5 });
  });

  test('records one independent point for each Scale output', async () => {
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);
    const result = await service.recordProductionScaleScores({
      productionTaskId: baseDesign.designTaskId,
      shopId: baseDesign.shopId,
      outputs: [1, 2, 3].map((value) => ({
        fileCheckId: `66000000000000000000001${value}`,
        assetId: `66000000000000000000002${value}`,
        workerId: baseDesign.workerId,
      })),
    });

    expect(result).toHaveLength(3);
    expect(result.every((row) => row.finalPoints === 1)).toBe(true);
    expect(mockRepository.upsertSourceScore).toHaveBeenCalledTimes(3);
  });

  test('uses configured Production Scale difficulty rule', async () => {
    mockRuleRepository.findActive.mockResolvedValueOnce({
      _id: 'hard-rule',
      points: 3,
    });
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);

    const [row] = await service.recordProductionScaleScores({
      productionTaskId: baseDesign.designTaskId,
      shopId: baseDesign.shopId,
      outputs: [{
        fileCheckId: '660000000000000000000011',
        assetId: '660000000000000000000012',
        workerId: baseDesign.workerId,
        contextSnapshot: { scaleDifficultyLevel: 'HARD' },
      }],
    });

    expect(mockRuleRepository.findActive).toHaveBeenCalledWith({
      sourceType: 'PRODUCTION_SCALE',
      taskType: null,
      priority: null,
      scaleDifficultyLevel: 'HARD',
    });
    expect(row).toMatchObject({ basePoints: 3, finalPoints: 3, scoreLevel: 'HARD' });
  });

  test('falls back to generic Production Scale rule when difficulty rule is missing', async () => {
    mockRuleRepository.findActive
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'generic-rule', points: 2 });
    mockRepository.upsertSourceScore.mockImplementation(async (row) => row);

    const [row] = await service.recordProductionScaleScores({
      productionTaskId: baseDesign.designTaskId,
      shopId: baseDesign.shopId,
      outputs: [{
        fileCheckId: '660000000000000000000011',
        assetId: '660000000000000000000012',
        workerId: baseDesign.workerId,
      }],
    });

    expect(row.finalPoints).toBe(2);
  });

  test('override appends immutable history and rejects stale versions', async () => {
    const current = { _id: 'score-id', __v: 2, finalPoints: 1, scoreLevel: 'STANDARD', status: 'ACTIVE', adjustments: [] };
    mockRepository.findById.mockResolvedValue(current);
    mockRepository.adjust.mockResolvedValueOnce({ ...current, __v: 3 }).mockResolvedValueOnce(null);

    await service.overrideScore('score-id', {
      points: 2,
      scoreLevel: 'HARD',
      reason: 'Complex output',
      expectedVersion: 2,
    }, { system: true, accountId: '660000000000000000000009' });

    expect(mockRepository.adjust.mock.calls[0][2].adjustments).toHaveLength(1);
    await expect(service.overrideScore('score-id', {
      points: 3,
      reason: 'Second edit',
      expectedVersion: 2,
    }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('cannot override a voided score', async () => {
    mockRepository.findById.mockResolvedValue({ _id: 'score-id', status: 'VOIDED' });
    await expect(service.overrideScore('score-id', {
      points: 2,
      reason: 'No',
      expectedVersion: 1,
    }, { system: true })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('void appends history instead of replacing prior adjustments', async () => {
    const prior = { type: 'OVERRIDE' };
    const current = { _id: 'score-id', finalPoints: 2, scoreLevel: 'HARD', status: 'ACTIVE', adjustments: [prior] };
    mockRepository.findById.mockResolvedValue(current);
    mockRepository.adjust.mockImplementation(async (id, version, patch) => patch);

    const saved = await service.voidScore('score-id', { reason: 'Duplicate', expectedVersion: 4 }, { system: true });

    expect(saved.adjustments).toHaveLength(2);
    expect(saved.adjustments[1]).toMatchObject({ type: 'VOID', oldStatus: 'ACTIVE', newStatus: 'VOIDED' });
  });
});

test('only a fully scoped IDEA can earn one score without a shop', async () => {
  const contextSnapshot = { taskType: 'IDEA', ideaScope: 'TEAM', requestedByAccountId: baseDesign.workerId,
    ownerTeamId: baseDesign.designTaskId, designTeamId: baseDesign.submissionId, title: 'Fishing' };
  const idea = { ...baseDesign, shopId: null, taskType: 'IDEA', priority: 'NORMAL', contextSnapshot };
  mockRuleRepository.findActive.mockResolvedValue(null);
  mockRepository.upsertSourceScore.mockImplementation(async row => row);
  const score = await service.recordDesignSubmissionScore(idea);
  expect(score).toMatchObject({ shopId: null, finalPoints: 2, contextSnapshot, workerId: idea.workerId });
  const WorkScore = require('../../../src/modules/workScore/models/workScore.model');
  await expect(new WorkScore(score).validate()).resolves.toBeUndefined();
  for (const invalid of [{ ...idea, taskType: 'PSD_TEMPLATE' }, { ...idea, contextSnapshot: {} },
    { ...idea, contextSnapshot: { ...contextSnapshot, ownerTeamId: null } }]) {
    await expect(service.recordDesignSubmissionScore(invalid)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(new WorkScore({ ...score, sourceType: 'PRODUCTION_SCALE' }).validate()).rejects.toThrow(/shopId/);
  await expect(new WorkScore({ ...score, contextSnapshot: {} }).validate()).rejects.toThrow(/shopId/);
  mockRuleRepository.findActive.mockResolvedValueOnce({ points: 8 });
  await expect(service.recordDesignSubmissionScore(idea)).resolves.toMatchObject({ finalPoints: 8 });
});
