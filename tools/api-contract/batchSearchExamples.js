const searchSuffix = '/_search';

function withBatchSearchExamples(folders) {
  const entries = folders.flatMap(({ item }) => item);
  const byName = new Map(entries.map(({ name, request }) => [name, request]));

  for (const { name, request } of entries) {
    if (!name.startsWith('POST ') || !name.endsWith(searchSuffix) || request.body) continue;

    const listRequest = byName.get(`GET ${name.slice('POST '.length, -searchSuffix.length)}`);
    if (!request.url.query?.length && listRequest?.url.query?.length) {
      request.url.query = listRequest.url.query.map((parameter) => ({ ...parameter }));
      const activeQuery = request.url.query.filter(({ disabled }) => !disabled);
      if (activeQuery.length) {
        request.url.raw += `?${activeQuery.map(({ key, value }) => `${key}=${value}`).join('&')}`;
      }
    }

    request.header.push({ key: 'Content-Type', value: 'application/json' });
    request.body = {
      mode: 'raw',
      raw: JSON.stringify({ batchSearch: { field: 'orderId', values: ['113-0000000-0000000'] } }, null, 2),
      options: { raw: { language: 'json' } },
    };
  }

  return folders;
}

module.exports = { withBatchSearchExamples };
