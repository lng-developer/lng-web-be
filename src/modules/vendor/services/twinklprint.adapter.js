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
    if (path.startsWith('/orders/place?') && status === 400 && typeof result?.message === 'string'
      && /does not have enough balance to fulfill the request/i.test(result.message)) {
      error.insufficientBalance = true;
    }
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

async function fetchVariants(credential, id, printTech, signal) {
  if (!id || !printTech || id === '.' || id === '..') throw invalid('Missing TwinklPrint product or print technology');
  const variants = new Map();
  let total;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ page, limit: 1000, print_tech: printTech });
    const { data, pagination } = await request(credential, '/skus/' + encodeURIComponent(id) + '?' + params, { signal });
    total ??= pagination?.total;
    if (!Array.isArray(data) || !data.length || !Number.isSafeInteger(total) || pagination?.total !== total) {
      throw invalid('Incomplete TwinklPrint SKU list for ' + id);
    }
    for (const variant of data) {
      const sku = typeof variant?.sku === 'string' && variant.sku.trim().toUpperCase();
      if (!sku || variants.has(sku)) throw invalid('Invalid TwinklPrint SKU for ' + id);
      variants.set(sku, variant);
    }
    if (variants.size === total) return variants;
    if (variants.size > total) throw invalid('Inconsistent TwinklPrint SKU count');
  }
}

function unavailable(variant) {
  return variant.stock === false || Boolean(variant.status && !/^active$/i.test(variant.status));
}

async function fetchStock(credential, productCode, printTech) {
  const variants = await fetchVariants(credential, productCode, printTech, AbortSignal.timeout(10000));
  const stock = new Map();
  for (const [sku, variant] of variants) {
    stock.set(sku, unavailable(variant) ? false : variant.stock === true ? true : null);
  }
  return stock;
}

async function fetchProduct(credential, id) {
  let product;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ page, limit: 100, product_code: id });
    const { data, pagination } = await request(credential, '/products?' + params);
    product = data?.find(row => row.product_code === id);
    if (product) break;
    if (!data?.length || !(page * 100 < pagination?.total)) throw invalid('TwinklPrint product not found: ' + id);
  }
  const supported = [...new Set((product.print_services || []).map(s => s.print_tech).filter(Boolean))];
  const printTech = supported.length === 1 ? supported[0] : credential.metadata.printTech;
  if (!supported.includes(printTech) || !product.name) throw invalid('Select a supported TwinklPrint print technology for ' + id);
  const printMethod = ({ 'DTG Print': 'DTG', 'DTF Print': 'DTF', SUBLIMATION: 'SUBLIMATION', Embroidery: 'EMBROIDERY' })[printTech] || 'OTHER';
  const rows = [];
  for (const [sku, variant] of await fetchVariants(credential, id, printTech)) {
    const amount = Math.round(variant.price * 100);
    if (!Number.isFinite(variant.price) || variant.price < 0 || !Number.isSafeInteger(amount)) {
      throw invalid('Invalid TwinklPrint SKU or price for ' + id);
    }
    const options = [variant.size, variant.color].filter(Boolean).join(' / ');
    rows.push({
      sku, name: options ? product.name + ' - ' + options : product.name,
      vendorSize: variant.size || null, vendorColor: variant.color || null,
      baseCostAmount: amount, currency: 'USD', printMethod,
      status: unavailable(variant) ? 'INACTIVE' : 'ACTIVE',
      twinklprint: { printTech, stock: variant.stock, status: variant.status, printServices: variant.print_services || [] },
    });
  }
  const imageUrl = product.url_images;
  return {
    rows, name: product.name, externalProductId: id,
    ...(URL.canParse(imageUrl) && new URL(imageUrl).protocol === 'https:' ? { imageUrl } : {}),
    baseCostAmount: Math.min(...rows.map(row => row.baseCostAmount)), currency: 'USD',
    twinklprint: { category: product.category, subCategory: product.sub_category, printTech, printServices: product.print_services },
  };
}

// The seller catalog returns shipping on sku/products, with account overrides on sku/pricing.
function shippingRates(product, pricing) {
  const overrides = pricing?.shippings ?? pricing?.shippingInfos;
  if (!Array.isArray(product?.shipping) || !Array.isArray(overrides)) throw invalid('Incomplete TwinklPrint shipping response');
  function cents(value) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(String(value)) || !['number', 'string'].includes(typeof value)) {
      throw invalid('Invalid TwinklPrint shipping price');
    }
    const amount = Math.round(Number(value) * 100);
    if (!Number.isSafeInteger(amount)) throw invalid('Invalid TwinklPrint shipping price');
    return amount;
  }
  const rates = {};
  for (const method of product.shipping) {
    const field = method.name === 'Standard' ? 'domesticShipping' : method.name === 'Priority' ? 'priorityShipping' : null;
    if (!field) continue;
    const matches = overrides.filter(entry => entry.id === method.id);
    if (!method.id || rates[field] || matches.length > 1) throw invalid('Ambiguous TwinklPrint shipping rate');
    const [price] = matches;
    rates[field] = {
      economyAmount: cents(price?.final_base_price ?? method.final_base_price ?? price?.base_price ?? method.base_price),
      additionalAmount: cents(price?.final_addition_price ?? method.final_addition_price ?? price?.addition_price ?? method.addition_price),
    };
  }
  if (!rates.domesticShipping) throw invalid('Missing TwinklPrint Standard shipping rate');
  return rates;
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

module.exports = { provider, baseUrl, testConnection, fetchCatalog, fetchProduct, fetchStock, shippingRates, getOrder, createOrder, placeOrder };
