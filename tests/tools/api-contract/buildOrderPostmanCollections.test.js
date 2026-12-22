const { buildCollection } = require('../../../tools/api-contract/buildOrderPostmanCollections');

const expectedCounts = { order: 43, customization: 13, integration: 24 };
const requests = (collection) => collection.item.flatMap((folder) => folder.item);

describe('order pipeline Postman collections', () => {
  test('quantity edit includes the concurrency guard and reason', () => {
    const entry = requests(buildCollection('order'))
      .find(({ name }) => name === 'PATCH /api/orders/items/:orderItemId/quantity');
    expect(JSON.parse(entry.request.body.raw)).toEqual({ quantity: 2, expectedQuantity: 1, reason: 'Buyer selected pack 2' });
  });
  test.each(Object.entries(expectedCounts))('%s covers its registered routes', (moduleName, count) => {
    const items = requests(buildCollection(moduleName));
    expect(items).toHaveLength(count);
    expect(new Set(items.map(({ name }) => name)).size).toBe(count);
  });

  test('documents the required batch search body with the order list query filters', () => {
    const items = requests(buildCollection('order'));
    const list = items.find(({ name }) => name === 'GET /api/orders').request;
    const search = items.find(({ name }) => name === 'POST /api/orders/_search').request;

    expect(search.url.query).toEqual(list.url.query);
    expect(search.header).toContainEqual({ key: 'Content-Type', value: 'application/json' });
    expect(JSON.parse(search.body.raw)).toEqual({
      batchSearch: { field: 'orderId', values: ['113-0000000-0000000'] },
    });
  });

  test.each(['manual-excel', 'etsy-sold-order-items'])('%s import uses multipart upload', (suffix) => {
    const upload = requests(buildCollection('integration'))
      .find(({ name }) => name.endsWith(`/external-order-imports/${suffix}`));
    expect(upload.request.body.mode).toBe('formdata');
    expect(upload.request.body.formdata).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'file', type: 'file' }),
    ]));
  });

  test.each(['device-control/poll', 'device-control/renew', 'device-control/finish', 'device-punches'])(
    '%s uses the attendance device token', (path) => {
      const { request } = requests(buildCollection('integration'))
        .find(({ name }) => name === `POST /api/hr/integrations/sql-attendance/${path}`);
      expect(request.header).toContainEqual({ key: 'X-Device-Token', value: '{{attendanceDeviceToken}}' });
      expect(request.body.mode).toBe('raw');
      expect(request.auth).toBeUndefined();
    },
  );
});
