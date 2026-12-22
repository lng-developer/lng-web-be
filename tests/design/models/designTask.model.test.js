const DesignTask = require('../../../src/modules/design/models/designTask.model');

describe('DesignTask model', () => {
  test('only independent Ideas may omit listing and shop and they require complete ownership', async () => {
    for (const taskType of ['PSD_TEMPLATE', 'IDEA', 'MOCKUP', 'CLONE', 'PNG_ASSET']) {
      await expect(new DesignTask({ taskType }).validate()).rejects.toMatchObject({
        errors: { listingId: expect.anything(), shopId: expect.anything() },
      });
    }
    const task = new DesignTask({ taskType: 'IDEA', ideaScope: 'TEAM' });
    expect(task.revision).toBe(0);
    await expect(task.validate()).rejects.toMatchObject({ errors: expect.objectContaining(Object.fromEntries([
      'requestedByAccountId', 'ownerTeamId', 'designTeamId', 'title', 'brief', 'productTypeGroupId', 'requestedOutputs',
    ].map(key => [key, expect.anything()]))) });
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
