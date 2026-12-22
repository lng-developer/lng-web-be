const DesignTask = require('../../../src/modules/design/models/designTask.model');

describe('DesignTask model', () => {
  test('only independent Ideas may omit listing and shop and they require complete ownership', () => {
    for (const taskType of ['PSD_TEMPLATE', 'IDEA', 'MOCKUP', 'CLONE', 'PNG_ASSET']) {
      expect(new DesignTask({ taskType }).validateSync().errors).toMatchObject({
        listingId: expect.anything(), shopId: expect.anything(),
      });
    }
    const task = new DesignTask({ taskType: 'IDEA', ideaScope: 'TEAM' });
    expect(task.revision).toBe(0);
    expect(Object.keys(task.validateSync().errors)).toEqual(expect.arrayContaining([
      'requestedByAccountId', 'ownerTeamId', 'designTeamId', 'title', 'brief', 'productTypeGroupId', 'requestedOutputs',
    ]));
  });
  test('defaults priority to NORMAL, status to REQUESTED, and submissions to empty list', () => {
    const task = new DesignTask({
      listingId: '660000000000000000510002',
      shopId: '660000000000000000510003',
      taskType: 'PSD_TEMPLATE',
    });

    expect(task.priority).toBe('NORMAL');
    expect(task.status).toBe('REQUESTED');
    expect(task.submissions).toEqual([]);

    expect(new DesignTask({
      listingId: '660000000000000000510002',
      shopId: '660000000000000000510003',
      taskType: 'PSD_TEMPLATE',
      priority: 'URGENT',
    }).priority).toBe('URGENT');
  });
});
