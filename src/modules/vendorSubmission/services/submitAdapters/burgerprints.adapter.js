const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');

const provider = 'BURGERPRINTS';
const slots = { FRONT: 'design_url_front', BACK: 'design_url_back', LEFT_SLEEVE: 'design_left_sleeve', RIGHT_SLEEVE: 'design_right_sleeve' };
const first = (...values) => values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
const invalid = (message, details) => new AppError(message, 400, true, errorCodes.VALIDATION_ERROR, details);

function buildItem(snapshot, catalogSku) {
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};
  const result = {
    catalog_sku: catalogSku ?? (snapshot.vendorCostCenter?.sku || ''),
    quantity: Number(snapshot.fulfillQty ?? item.quantity ?? 1),
  };
  for (const file of snapshot.fileChecks || []) {
    const url = first(file.outputVendorUrl, file.outputUrl);
    if (!url) continue;
    const slot = slots[String(file.slotKey || '').toUpperCase()];
    if (!slot || result[slot]) throw invalid('BurgerPrints unsupported or duplicate artwork slot', { slotKey: file.slotKey });
    result[slot] = url;
  }
  return result;
}

function buildPayload(submission = {}, { idempotencyKey, sandbox = false, catalogSkus, order } = {}) {
  const snapshot = submission.payloadSnapshot || {};
  const address = snapshot.orderSnapshot?.shippingAddress || snapshot.order?.shippingAddress || {};
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};
  let shippingMethod;
  if (!order?.salesChannelCode) throw invalid('Cannot determine order sales channel for BurgerPrints shipping');
  if (order.salesChannelCode === 'AMAZON') {
    const level = String(order.shippingService?.level || '').trim().toLowerCase();
    shippingMethod = level === 'standard' ? 'standard' : level === 'expedited' ? 'express' : null;
    if (!shippingMethod) throw invalid('Amazon shipping service is missing or unsupported for BurgerPrints', { shippingServiceLevel: level || null });
  }
  return {
    reference_order_id: String(first(snapshot.vendorClientOrderId, item.externalOrderId, snapshot.externalOrderId, idempotencyKey, submission.orderItemId, submission.id) || ''),
    shipping_name: first(address.name, address.fullName, address.recipientName) || '',
    shipping_address1: first(address.addressLine1, address.address1, address.address) || '',
    shipping_address2: first(address.addressLine2, address.address2) || '',
    shipping_city: first(address.city, address.cityName) || '',
    shipping_state: first(address.stateOrProvinceCode, address.stateCode, address.stateOrProvince, address.state, address.province) || '',
    shipping_zip: first(address.postalCode, address.zipCode, address.zip) || '',
    shipping_country: first(address.countryCode, address.country) || '',
    shipping_email: first(address.email, snapshot.orderSnapshot?.buyer?.emailMasked) || '',
    shipping_phone: first(address.phone, address.phoneNumber) || '',
    ...(shippingMethod ? { shipping_method: shippingMethod } : {}),
    items: (snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot]).map((itemSnapshot, index) => buildItem(itemSnapshot, catalogSkus?.[index])),
    sandbox: sandbox === true,
  };
}

function validatePayload(payload = {}) {
  const missing = [];
  for (const field of ['reference_order_id', 'shipping_name', 'shipping_address1', 'shipping_city', 'shipping_zip', 'shipping_country']) {
    if (!payload[field]) missing.push(field);
  }
  if (String(payload.shipping_country).toUpperCase() === 'US' && !payload.shipping_state) missing.push('shipping_state');
  if (!payload.items?.length) missing.push('items');
  (payload.items || []).forEach((item, index) => {
    if (!item.catalog_sku) missing.push(`items[${index}].catalog_sku`);
    if (!Number.isInteger(item.quantity) || item.quantity < 1) missing.push(`items[${index}].quantity`);
    if (!Object.values(slots).some((slot) => item[slot])) missing.push(`items[${index}].design`);
  });
  if (missing.length) throw invalid(`BurgerPrints payload is missing required fields: ${missing.join(', ')}`, { missing });
}

async function submitPayload(payload, { credential } = {}) {
  validatePayload(payload);
  const base = String(credential?.baseUrl || 'https://api.burgerprints.com/v2').replace(/\/+$/, '');
  if (!credential?.accessToken) throw invalid('BurgerPrints credentials are not configured');
  const response = await fetch(`${base}/order`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'api-key': credential.accessToken },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.is_success === false) {
    throw new AppError('BurgerPrints rejected order', 409, true, errorCodes.CONFLICT_ERROR, {
      statusCode: response.status, response: body,
    });
  }
  if (body?.is_success !== true || !body.order_id) throw new Error('BurgerPrints order response is incomplete');
  return { provider, externalId: String(body.order_id), response: body };
}

async function fetchOrderDetail(externalId, { credential } = {}) {
  const base = String(credential?.baseUrl || 'https://api.burgerprints.com/v2').replace(/\/+$/, '');
  if (!credential?.accessToken) throw invalid('BurgerPrints credentials are not configured');
  const response = await fetch(`${base}/order/${encodeURIComponent(externalId)}`, {
    headers: { Accept: 'application/json', 'api-key': credential.accessToken },
    signal: AbortSignal.timeout(6000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || Number(body?.code) !== 200 || !body?.data) {
    throw new Error('BurgerPrints order detail is unavailable');
  }
  return body.data;
}

module.exports = { provider, buildPayload, validatePayload, submitPayload, fetchOrderDetail };
