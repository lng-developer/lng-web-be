const express = require('express');
const request = require('supertest');
const { registerSearchRoute, referenceFilter, matchedReferences } = require('../../src/shared/utils/batchSearch');

const app = express();
app.use(express.json());
const guard = (req, res, next) => req.get('x-read') ? next() : res.sendStatus(403);
registerSearchRoute(app, '/', guard, (req, res) => res.json({ query: req.query, batch: req.batchSearch }));
app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ code: error.code }));
const post = (batchSearch) => request(app).post('/_search?page=2').set('x-read', 'yes').send({ batchSearch });

test('keeps the read guard, query filters and normal GET path', async () => {
  await request(app).post('/_search').send({}).expect(403);
  await request(app).get('/').set('x-read', 'yes').expect(200, { query: {} });
  await post({ field: 'customer', values: [' Ann Smith ', 'Ann Smith', 'Ann'] })
    .expect(200, { query: { page: '2' }, batch: { field: 'customer', values: ['Ann Smith', 'Ann'] } });
});

test.each([{}, { field: 'unknown', values: ['a'] }, { field: 'sku', values: [] },
  { field: 'sku', values: [{ $ne: null }] }, { field: 'sku', values: ['  '] },
  { field: 'sku', values: Array(1001).fill('a') }, { field: 'sku', values: ['a'], partial: true },
])('invalid batch %# is rejected', async batch => {
  await post(batch).expect(400);
});

test('matches only visible items, distinct codes, and whole order references', () => {
  const refs = [
    { value: 'a', orderId: '1', orderItemId: '11' }, { value: 'b', orderId: '1', orderItemId: '12' },
    { value: 'c', orderId: '2', orderItemId: null }, { value: 'd', orderId: '3', orderItemId: '31' },
  ];
  const rows = [{ orderId: '1', orderItemId: '12' }, { orderId: '2', orderItemId: '21' }];
  expect(matchedReferences(refs, rows)).toEqual(['b', 'c']);
  expect(matchedReferences(refs, [{ _id: '1' }], { orderId: '_id', orderItemId: null })).toEqual(['a', 'b']);
  expect(referenceFilter(refs)).toEqual({ $or: [{ orderItemId: { $in: ['11', '12', '31'] } }, { orderId: { $in: ['2'] } }] });
  expect(referenceFilter([], { orderId: '_id', orderItemId: null })).toEqual({ _id: { $in: [] } });
});
