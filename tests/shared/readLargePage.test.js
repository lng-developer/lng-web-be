const readLargePage = require('../../src/shared/utils/readLargePage');

test('balances large documents across bounded batches and restores database order', async () => {
  const keys = [100, 100, 100, 100, 100, 100, 5, 4, 3, 2, 1].map((kb, _id) => ({
    _id, updatedAt: new Date(1), bytes: kb * 1024,
  }));
  const readBatch = jest.fn(async ids => ids.map(id => keys[id]).reverse());
  expect(await readLargePage(50, async () => keys, readBatch)).toEqual(keys);
  expect(readBatch).toHaveBeenCalledTimes(6);
  for (const [ids] of readBatch.mock.calls) {
    expect(ids.filter(id => id < 6)).toHaveLength(1);
  }
});

test('uses the original query for unversioned legacy rows', async () => {
  const readPage = jest.fn().mockResolvedValueOnce([{ _id: 1 }]).mockResolvedValueOnce([{ _id: 1, data: 'legacy' }]);
  const readBatch = jest.fn();
  expect(await readLargePage(50, readPage, readBatch)).toEqual([{ _id: 1, data: 'legacy' }]);
  expect(readBatch).not.toHaveBeenCalled();
});
