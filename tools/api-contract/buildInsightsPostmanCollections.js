const fs = require('fs');
const path = require('path');
const { withBatchSearchExamples } = require('./batchSearchExamples');
const { buildRouteInventory } = require('./routeInventory');

const root = path.resolve(__dirname, '../..');
const modules = ['finance', 'report', 'audit', 'notification', 'workScore', 'customer', 'system'];
const oid = (name) => `{{${name}}}`;
const variables = [
  ['baseUrl', 'http://localhost:3000'], ['accessToken', ''],
  ['shopId', '64f000000000000000000001'], ['orderId', '64f000000000000000000002'],
  ['orderItemId', '64f000000000000000000003'], ['batchId', '64f000000000000000000004'],
  ['eventId', '64f000000000000000000005'], ['id', '64f000000000000000000006'],
  ['scoreId', '64f000000000000000000007'], ['sourceType', 'transactions'],
];

const bodyByRoute = {
  'POST /api/finance/orders/recalculate-bulk': { orderIds: [oid('orderId')] },
  'PUT /api/finance/monthly-revenue-targets/:month': { targetAmount: 5000000 },
  'PATCH /api/customers/:customerId/care-status': { careStatus: 'NEEDS_FOLLOW_UP' },
  'POST /api/customers/:customerId/notes': { body: 'Follow up on the latest order', type: 'CARE' },
  'PATCH /api/work-scores/:scoreId/override': { points: 8, scoreLevel: 'STANDARD', reason: 'Corrected after manual review.', expectedVersion: 0 },
  'PATCH /api/work-scores/:scoreId/void': { reason: 'Source task was cancelled.', expectedVersion: 0 },
};

const descriptionByRoute = {
  'GET /api/finance/monthly-revenue-targets/:month': 'Requires global REPORTS:READ. The response includes canEdit for global ADMIN or SUPER_ADMIN roles. Target amounts are USD cents.',
  'PUT /api/finance/monthly-revenue-targets/:month': 'Requires global REPORTS:READ and a global ADMIN or SUPER_ADMIN role. Send a positive integer in USD cents.',
};

const queryByRoute = {
  'GET /api/reports/product-sales': { month: '2026-12' },
  'GET /api/finance/cash-flow': { page: '1', limit: '20' },
  'GET /api/customers': { page: '1', limit: '20' },
  'GET /api/customers/:customerId/timeline': { page: '1', limit: '50' },
  'GET /api/customers/export.csv': { page: '1', limit: '100' },
  'GET /api/system/logs': { process: 'lng-web-be', stream: 'out', lines: '100' },
  'GET /api/dashboard/overview': {
    dateFrom: '2026-11-30T17:00:00.000Z', dateTo: '2026-12-15T16:59:59.999Z',
    previousDateFrom: '2026-11-15T17:00:00.000Z', previousDateTo: '2026-11-30T16:59:59.999Z',
    financeDateFrom: '2026-10-31T17:00:00.000Z', month: '2026-12', timeZone: 'Asia/Ho_Chi_Minh',
  },
  'GET /api/finance/import-batches': { page: '1', limit: '20' },
  'GET /api/finance/imported-data/:sourceType': { page: '1', limit: '20' },
  'GET /api/finance/snapshots': { page: '1', limit: '20', dateFrom: '2026-08-01', dateTo: '2026-08-31' },
  'GET /api/audit/events': { dateFrom: '2026-08-01', dateTo: '2026-08-31', limit: '20' },
  'GET /api/notifications': { unreadOnly: 'false', page: '1', limit: '20' },
  'GET /api/work-scores': { scoreStatus: 'ACTIVE', page: '1', limit: '20', sortBy: 'scoredAt', sortOrder: 'desc' },
};

function reportQuery(routePath) {
  if (!routePath.startsWith('/api/reports/') || routePath.endsWith('/health') || routePath.endsWith('/filter-options')) return {};
  return routePath.endsWith('/vendor/performance')
    ? { dateFrom: '2026-08-01', dateTo: '2026-08-31', page: '1', limit: '20' }
    : { dateFrom: '2026-08-01', dateTo: '2026-08-31' };
}

function routeId(route) { return `${route.method} ${route.path}`; }
function requestFor(route) {
  const params = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  const rendered = route.path.replace(/:([A-Za-z0-9_]+)/g, '{{$1}}');
  const queryObject = queryByRoute[routeId(route)] || reportQuery(route.path);
  if (routeId(route) === 'GET /api/reports/finance/by-seller') queryObject.includeSellerAvatars = 'true';
  const query = Object.entries(queryObject).map(([key, value]) => ({ key, value }));
  const request = {
    description: descriptionByRoute[routeId(route)] ?? (route.authenticated ? `Bearer token required.${route.permissions.length ? ` Permissions (${route.authorizationMode}): ${route.permissions.join(', ')}.` : ''}` : 'Public endpoint.'),
    method: route.method, header: [],
    url: { raw: `${oid('baseUrl')}${rendered}${query.length ? `?${query.map(({ key, value }) => `${key}=${value}`).join('&')}` : ''}`, host: [oid('baseUrl')], path: rendered.split('/').filter(Boolean), ...(query.length && { query }), ...(params.length && { variable: params.map((key) => ({ key, value: oid(key) })) }) },
  };
  if (route.authenticated) request.auth = { type: 'bearer', bearer: [{ key: 'token', value: oid('accessToken'), type: 'string' }] };
  if (route.method === 'POST' && route.path.startsWith('/api/finance/imports/')) {
    request.body = { mode: 'formdata', formdata: [
      { key: 'file', type: 'file', src: [] },
      { key: 'shopId', value: oid('shopId'), type: 'text' },
      { key: 'salesChannelCode', value: 'AMAZON', type: 'text' },
      { key: 'marketplaceCode', value: 'US', type: 'text' },
      { key: 'sourceRef', value: 'postman-import', type: 'text' },
      { key: 'dryRun', value: 'true', type: 'text' },
    ] };
  } else if (Object.hasOwn(bodyByRoute, routeId(route))) {
    request.header.push({ key: 'Content-Type', value: 'application/json' });
    request.body = { mode: 'raw', raw: JSON.stringify(bodyByRoute[routeId(route)], null, 2), options: { raw: { language: 'json' } } };
  }
  return request;
}

function folder(routePath) { return (routePath.split('/')[3] || 'health').split('-').map((word) => word[0].toUpperCase() + word.slice(1)).join(' '); }
function buildCollection(moduleName) {
  const groups = new Map();
  const collectionVariables = [...variables];
  if (moduleName === 'finance') {
    collectionVariables.push(['referenceId', ''], ['refundId', ''], ['settlementId', ''], ['month', '2026-12']);
  }
  if (moduleName === 'customer') collectionVariables.push(['customerId', '']);
  for (const route of buildRouteInventory().filter(({ module }) => module === moduleName)) {
    const name = folder(route.path);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push({ name: routeId(route), request: requestFor(route) });
  }
  const item = withBatchSearchExamples([...groups].map(([name, requests]) => ({ name, item: requests })));
  return { info: { name: `LNG Web BE - ${moduleName}`, description: 'Complete reporting and operational insight API routes with frontend-ready request examples.', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: collectionVariables.map(([key, value]) => ({ key, value })), item };
}

function main() {
  for (const moduleName of modules) fs.writeFileSync(path.join(root, `docs/api/postman/${moduleName}.postman_collection.json`), `${JSON.stringify(buildCollection(moduleName), null, 2)}\n`);
}
if (require.main === module) main();
module.exports = { buildCollection };
