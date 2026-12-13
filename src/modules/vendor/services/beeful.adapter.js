const { fetchReadOnly, assertOutboundAllowed } = require('../../../shared/utils/outboundPolicy');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const { validationError, conflict } = require('./vendorError.helpers');
const { toBeefulVariantDto, toBeefulOrderDto } = require('../dtos/vendor.dto');

const provider = 'BEEFUL';
const baseUrl = 'https://be.grabink.co/api/external';
const upstreamError = message => new AppError(message, 502, true, errorCodes.APP_ERROR);

function assertCredential(credential) {
  if (!credential?.accessToken || String(credential.baseUrl).replace(/\/+$/, '') !== baseUrl) {
    throw validationError('BeeFul requires the Grabink API URL and a token');
  }
}

async function read(credential, { orderNumber, reference } = {}) {
  assertCredential(credential);
  const endpoint = baseUrl + '/order' + (reference ? '' : '/' + (orderNumber ? encodeURIComponent(orderNumber) : 'products'));
  const url = new URL(endpoint);
  url.searchParams.set(orderNumber || reference ? 'api_key' : 'api-key', credential.accessToken);
  if (reference) url.searchParams.set('codes', reference);
  // Grabink puts credentials in query strings. Never propagate the upstream URL or body in errors.
  const response = await fetchReadOnly(url.href, {
    method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000),
  }, {
    enabled: reference || orderNumber ? process.env.BEEFUL_ORDER_READ_ENABLED === 'true'
      : process.env.BEEFUL_CATALOG_READ_ENABLED === 'true',
    endpoint,
  }).catch(() => { throw upstreamError('BeeFul request failed'); });
  if (orderNumber && response.status === 404) return null;
  if (!response.ok) throw upstreamError('BeeFul request failed (HTTP ' + response.status + ')');
  return response.json().catch(() => { throw upstreamError('Invalid BeeFul response'); });
}

async function readVariants(credential) {
  const rows = await read(credential);
  if (!Array.isArray(rows) || rows.some(row => !row?.sku || row.variant_id == null)) {
    throw upstreamError('Invalid BeeFul catalog');
  }
  return rows;
}

async function fetchInventory(credential) {
  const styles = new Map();
  const stock = new Map();
  for (const row of await readVariants(credential)) {
    const style = String(row.style ?? '').trim().toUpperCase();
    const sku = String(row.sku).trim().toUpperCase();
    if (!/^[A-Z0-9_.-]{1,60}$/.test(style) || !sku || !row.name || !row.size || !row.color
      || !Number.isSafeInteger(row.stock) || row.stock < 0) throw upstreamError('Invalid BeeFul SKU data');
    if (stock.has(sku)) throw upstreamError('Duplicate BeeFul SKU ' + sku);
    stock.set(sku, row.stock);
    if (!styles.has(style)) styles.set(style, []);
    styles.get(style).push({ ...toBeefulVariantDto(row), sku, style });
  }
  if (!styles.size) throw upstreamError('Empty BeeFul catalog');
  return { styles, stock };
}

function assertStock(stock, lines) {
  const totals = new Map();
  for (const { sku, quantity } of lines) {
    const key = String(sku || '').trim().toUpperCase();
    if (!key || !Number.isSafeInteger(quantity) || quantity < 1) throw validationError('Invalid BeeFul SKU or quantity');
    totals.set(key, (totals.get(key) || 0) + quantity);
  }
  for (const [sku, quantity] of totals) {
    if (!stock.has(sku)) throw conflict('BeeFul cannot verify stock for SKU ' + sku);
    const available = stock.get(sku);
    if (available < quantity) throw conflict('BeeFul SKU ' + sku + ' out of stock: need ' + quantity + ', available ' + available);
  }
}

async function createOrder(credential, payload) {
  assertOutboundAllowed();
  assertCredential(credential);
  const response = await fetch(baseUrl + '/order', {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    signal: AbortSignal.timeout(30000), body: JSON.stringify({ ...payload, api_key: credential.accessToken }),
  }).catch(() => { throw upstreamError('Verify BeeFul order before retrying'); });
  if ([401, 403, 422, 429].includes(response.status)) {
    throw validationError('BeeFul rejected the order (HTTP ' + response.status + ')');
  }
  const order = response.ok ? await response.json().catch(() => null) : null;
  if (order?.code !== payload.ref_id || !order?.strOrderId || order.status !== 'new') {
    throw conflict('Verify BeeFul order ' + payload.ref_id + ' before retrying');
  }
  return toBeefulOrderDto(order);
}

async function fetchCatalog({ credential, query = {} } = {}) {
  const rows = await readVariants(credential);
  const { page = 1, limit = 50 } = query;
  const term = query.q?.trim().toLowerCase();
  const matches = term ? rows.filter(row => [row.sku, row.name, row.brand, row.style, row.productCode, row.color]
    .some(field => String(field ?? '').toLowerCase().includes(term))) : rows;
  return {
    items: matches.slice((page - 1) * limit, page * limit).map(toBeefulVariantDto),
    pagination: { page, limit, total: matches.length, pages: Math.ceil(matches.length / limit) },
  };
}

async function fetchOrder({ credential, orderNumber } = {}) {
  // The vendor also exposes GET /order/cancel/{id}. Allow only one order reference segment.
  if (typeof orderNumber !== 'string' || !/^[A-Za-z0-9_#+.-]{1,200}$/.test(orderNumber)
    || /^(?:\.{1,2}|cancel|products)$/i.test(orderNumber)) throw validationError('Invalid BeeFul order reference');
  const order = await read(credential, { orderNumber });
  if (order && order.code !== orderNumber && order.strOrderId !== orderNumber) {
    throw upstreamError('BeeFul order reference mismatch');
  }
  return order;
}

// The codes endpoint includes the carrier, pickup time and per-line production cost.
async function fetchSubmittedOrder(externalId, { credential, reference }) {
  if (!externalId || typeof reference !== 'string' || !/^[A-Za-z0-9_#+.-]{1,200}$/.test(reference)) {
    throw validationError('Missing BeeFul order identity');
  }
  const rows = await read(credential, { reference });
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.code !== reference || rows[0].strOrderId !== externalId) {
    throw upstreamError('BeeFul order missing or mismatched');
  }
  return toBeefulOrderDto(rows[0]);
}

async function testConnection({ credential } = {}) {
  await fetchCatalog({ credential, query: { limit: 1 } });
  return { provider };
}

module.exports = Object.freeze({ provider, baseUrl, testConnection, fetchCatalog, fetchInventory, fetchOrder, fetchSubmittedOrder, assertStock, createOrder });
