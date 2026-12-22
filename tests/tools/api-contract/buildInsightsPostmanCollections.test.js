const { buildCollection } = require('../../../tools/api-contract/buildInsightsPostmanCollections');

const expectedCounts = { finance: 34, report: 20, audit: 5, notification: 4, workScore: 9, customer: 11, system: 3 };
const requests = (collection) => collection.item.flatMap((folder) => folder.item);

describe('insight Postman collections', () => {
  test.each(Object.entries(expectedCounts))('%s covers its registered routes', (moduleName, count) => {
    const items = requests(buildCollection(moduleName));
    expect(items).toHaveLength(count);
    expect(new Set(items.map(({ name }) => name)).size).toBe(count);
  });

  test('product sales request includes the required calendar month', () => {
    const sales = requests(buildCollection('report'))
      .find(({ name }) => name === 'GET /api/reports/product-sales');
    expect(sales?.request.url.query).toEqual([
      { key: 'month', value: expect.stringMatching(/^\d{4}-(0[1-9]|1[0-2])$/) },
    ]);
  });

  test.each(['transactions', 'settlements', 'ads'])('finance %s import uses multipart', (source) => {
    const upload = requests(buildCollection('finance'))
      .find(({ name }) => name === `POST /api/finance/imports/${source}`);
    expect(upload.request.body.mode).toBe('formdata');
    expect(upload.request.body.formdata).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'file', type: 'file' }),
      expect.objectContaining({ key: 'dryRun', value: 'true' }),
    ]));
  });
});
