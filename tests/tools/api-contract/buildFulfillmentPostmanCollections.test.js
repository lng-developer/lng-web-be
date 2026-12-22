const { buildCollection } = require('../../../tools/api-contract/buildFulfillmentPostmanCollections');

const expectedCounts = { design: 45, production: 36, vendorSubmission: 19, shipment: 27 };
const requests = (collection) => collection.item.flatMap((folder) => folder.item);

describe('fulfillment Postman collections', () => {
  test('team Idea options and guarded brief edit are included', () => {
    const items = requests(buildCollection('design'));
    expect(items.map(item => item.name)).toContain('GET /api/design/tasks/idea-options');
    const edit = items.find(item => item.name === 'PATCH /api/design/tasks/:taskId');
    expect(JSON.parse(edit.request.body.raw)).toMatchObject({ revision: 0, brief: expect.any(String) });
  });

  test('bulk CS assignment includes the required request fields', () => {
    const assignment = requests(buildCollection('production'))
      .find(({ name }) => name === 'PATCH /api/production/tasks/bulk-assign-cs');
    expect(JSON.parse(assignment.request.body.raw)).toMatchObject({
      taskIds: ['{{taskId}}'], csAssigneeId: '{{designerId}}',
    });
  });

  test.each(Object.entries(expectedCounts))('%s covers its registered routes', (moduleName, count) => {
    const items = requests(buildCollection(moduleName));
    expect(items).toHaveLength(count);
    expect(new Set(items.map(({ name }) => name)).size).toBe(count);
  });

  test.each([
    ['design', 'POST /api/design/assets'],
    ['production', 'POST /api/production/tasks/:taskId/file-checks/:fileCheckId/scaled-output-file'],
  ])('%s file endpoint uses multipart', (moduleName, routeName) => {
    const upload = requests(buildCollection(moduleName)).find(({ name }) => name === routeName);
    expect(upload.request.body).toMatchObject({ mode: 'formdata' });
    expect(upload.request.body.formdata).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'file', type: 'file' }),
    ]));
  });

  test.each(['csv', 'xlsx'])('PSD %s export uses bearer auth and queue filters', (format) => {
    const exportRequest = requests(buildCollection('design'))
      .find(({ name }) => name === `GET /api/design/tasks/psd-export.${format}`).request;
    expect(exportRequest.auth.type).toBe('bearer');
    expect(exportRequest.url.query).toEqual([
      { key: 'salesChannelCode', value: 'AMAZON' },
      { key: 'requireAsin', value: 'true' },
    ]);
  });

  test('public shipment webhook uses its shared-secret header without bearer auth', () => {
    const webhook = requests(buildCollection('shipment'))
      .find(({ name }) => name === 'POST /api/shipments/vendor-webhooks/:provider');
    expect(webhook.request.auth).toBeUndefined();
    expect(webhook.request.header).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'x-vendor-webhook-secret' }),
    ]));
  });
});
