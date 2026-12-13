const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');

const provider = 'TWINKLPRINT';
const baseUrl = 'https://pubapi.twinklprint.com/api/v3';
const invalid = message => new AppError(message, 400, true, errorCodes.VALIDATION_ERROR);

async function request(credential, path, { method = 'GET', body, signal } = {}) {
  if (!credential?.accessToken) throw invalid('TwinklPrint token is required');
  const response = await fetch(baseUrl + path, {
    method, redirect: 'error', signal: signal || AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || Number(result.statusCode) >= 400) {
    const status = response.ok ? Number(result?.statusCode) || 502 : response.status;
    const error = new AppError(`TwinklPrint request failed (HTTP ${status})`, 502, true, errorCodes.APP_ERROR);
    error.vendorHttpStatus = status;
    error.retryAfter = response.headers?.get?.('retry-after') || result?.retry_after;
    throw error;
  }
  return result;
}

async function testConnection({ credential }) {
  const { printTech, printSize, shippingMethod } = credential.metadata;
  for (const [path, value] of [['print-techs', printTech], ['print-sizes', printSize], ['shipping-methods', shippingMethod]]) {
    const { data } = await request(credential, '/' + path);
    if (!Array.isArray(data) || !data.includes(value)) throw invalid(`TwinklPrint does not support ${value} for ${path}`);
  }
}

async function fetchCatalog({ credential, query }) {
  const { page = 1, limit = 25, q = '' } = query;
  const params = new URLSearchParams({ page, limit, name: q });
  const { data, pagination } = await request(credential, '/products?' + params);
  if (!Array.isArray(data) || !Number.isInteger(pagination?.total)) throw invalid('Invalid TwinklPrint product list');
  return {
    items: data.filter(product => product.product_code && product.name).map(product => ({
      id: product.product_code, sku: product.product_code, name: product.name, imageUrl: product.url_images || null,
    })),
    pagination: { page, limit, total: pagination.total },
  };
}

async function fetchVariants(credential, product) {
  const rows = [];
  const skus = new Set();
  const { printTech } = credential.metadata;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ page, limit: 1000, print_tech: printTech });
    const { data, pagination } = await request(credential, '/skus/' + encodeURIComponent(product.id) + '?' + params);
    if (!Array.isArray(data) || !data.length || !Number.isInteger(pagination?.total)) {
      throw invalid(`Incomplete TwinklPrint SKU list for ${product.id}`);
    }
    for (const variant of data) {
      const sku = variant.sku?.trim().toUpperCase();
      if (!sku || skus.has(sku) || !Number.isFinite(variant.price) || variant.price < 0) {
        throw invalid(`Invalid TwinklPrint SKU or price for ${product.id}`);
      }
      skus.add(sku);
      rows.push({
        code: product.id, name: product.name, externalProductId: product.id,
        sku, costCenterCode: sku, size: variant.size, color: variant.color,
        baseCostAmount: variant.price.toFixed(2), currency: 'USD',
        printMethod: ({ 'DTG Print': 'DTG', 'DTF Print': 'DTF', SUBLIMATION: 'SUBLIMATION' })[printTech] || 'OTHER',
        costCenterStatus: variant.stock === false || (variant.status && !/^active$/i.test(variant.status)) ? 'INACTIVE' : 'ACTIVE',
      });
    }
    if (rows.length === pagination.total) return rows;
    if (rows.length > pagination.total) throw invalid('Inconsistent TwinklPrint SKU count');
  }
}

async function getOrder(externalId, { credential, signal } = {}) {
  if (!externalId || ['.', '..'].includes(externalId)) throw invalid('Invalid TwinklPrint order ID');
  const { data } = await request(credential, '/orders/' + encodeURIComponent(externalId), { signal });
  if (data?.OrderId !== externalId) throw new Error('TwinklPrint returned a different order ID');
  return data;
}

async function createOrder(credential, payload) {
  const { data } = await request(credential, '/orders/create', { method: 'POST', body: [payload] });
  return data;
}

async function placeOrder(credential, orderId) {
  const { data } = await request(credential, '/orders/place?order_id=' + encodeURIComponent(orderId), { method: 'POST' });
  return data;
}

module.exports = { provider, baseUrl, testConnection, fetchCatalog, fetchVariants, getOrder, createOrder, placeOrder };
