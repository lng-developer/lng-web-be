jest.mock('../../../src/modules/media/repositories/mediaAsset.repository');
const repository = require('../../../src/modules/media/repositories/mediaAsset.repository');
const service = require('../../../src/modules/media/services/mediaAsset.service');

test('rejects unverified, foreign or already-bound assets when the atomic claim fails', async () => {
  repository.bindProductionOutput.mockResolvedValue(null);
  await expect(service.bindProductionOutput('asset', { accountId: 'account', taskId: 'task' }, {}))
    .rejects.toMatchObject({ code: 'MEDIA_ASSET_NOT_READY' });
});

test('binds an eligible asset in the caller transaction', async () => {
  const asset = { _id: 'asset', ownerId: 'task' };
  const session = {};
  const ownership = { accountId: 'account', taskId: 'task', shopId: 'shop' };
  repository.bindProductionOutput.mockResolvedValue(asset);
  await expect(service.bindProductionOutput('asset', ownership, session)).resolves.toEqual(asset);
  expect(repository.bindProductionOutput).toHaveBeenLastCalledWith('asset', ownership, session);
});
