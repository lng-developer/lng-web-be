jest.mock('../../../src/modules/hr/models/overtimeRequest.model', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
}));

const OvertimeRequest = require('../../../src/modules/hr/models/overtimeRequest.model');
const repository = require('../../../src/modules/hr/repositories/overtime.repository');

describe('overtime repository', () => {
  test('applies the selected team with the authorized scopes before pagination', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    const limit = jest.fn().mockReturnValue({ lean });
    const skip = jest.fn().mockReturnValue({ limit });
    OvertimeRequest.find.mockReturnValue({ sort: jest.fn().mockReturnValue({ skip }) });
    OvertimeRequest.countDocuments.mockResolvedValue(0);
    const teamId = '660000000000000000000004';
    const scopeFilters = [
      { 'requesterSnapshot.teamId': teamId },
      { 'requesterSnapshot.teamId': '660000000000000000000005' },
    ];

    await repository.listRequests({ teamId, scopeFilters });

    expect(OvertimeRequest.find).toHaveBeenCalledWith({
      'requesterSnapshot.teamId': teamId,
      $or: scopeFilters,
    });
  });

  test('queries overlap by absolute range without restricting workDateKey', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    OvertimeRequest.find.mockReturnValue({ lean });
    const profileId = '660000000000000000000001';
    const plannedStartAt = new Date('2026-07-20T18:00:00.000Z');
    const plannedEndAt = new Date('2026-07-20T19:00:00.000Z');

    await repository.findOverlappingRequests(profileId, plannedStartAt, plannedEndAt);

    expect(OvertimeRequest.find).toHaveBeenCalledWith({
      profileId,
      status: { $in: ['PENDING', 'APPROVED'] },
      plannedStartAt: { $lt: plannedEndAt },
      plannedEndAt: { $gt: plannedStartAt },
    });
    expect(lean).toHaveBeenCalledTimes(1);
  });
});
