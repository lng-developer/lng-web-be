const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const httpStatus = require('../../../../shared/constants/httpStatus');

const PROVIDER = 'MERCHIZE';

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function firstValue(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
}

function outputUrlForSlot(fileChecks = [], slotKey = 'FRONT') {
  const check = fileChecks.find((entry) => String(entry.slotKey || '').toUpperCase() === slotKey)
    || (slotKey === 'FRONT' ? fileChecks.find((entry) => entry.outputVendorUrl || entry.outputUrl) : null);
  return firstValue(
    check?.outputVendorUrl,
    check?.outputUrl,
    check?.outputAssetId && process.env.API_PUBLIC_BASE_URL
      ? `${String(process.env.API_PUBLIC_BASE_URL).replace(/\/+$/, '')}/api/media/assets/${check.outputAssetId}/download`
      : null,
  ) || null;
}

function shippingInfo(snapshot = {}) {
  const address = snapshot.orderSnapshot?.shippingAddress || snapshot.order?.shippingAddress || {};
  return {
    full_name: firstValue(address.name, address.fullName, address.recipientName) || '',
    address_1: firstValue(address.addressLine1, address.address1, address.address) || '',
    address_2: firstValue(address.addressLine2, address.address2) || '',
    city: firstValue(address.city, address.cityName) || '',
    state: firstValue(address.stateOrProvinceCode, address.state, address.province) || '',
    postcode: firstValue(address.postalCode, address.zipCode, address.zip) || '',
    country: firstValue(address.countryCode, address.country) || '',
    email: firstValue(address.email, snapshot.orderSnapshot?.buyer?.emailMasked) || '',
    phone: firstValue(address.phone, address.phoneNumber) || '',
  };
}

function itemImage(snapshot = {}) {
  const listing = snapshot.listingSnapshot || snapshot.listing || {};
  return firstValue(
    snapshot.orderItemSnapshot?.productImageUrl,
    snapshot.orderItem?.productImageUrl,
    listing.previewVendorUrl,
    listing.thumbnailUrl,
    outputUrlForSlot(snapshot.fileChecks || [], 'FRONT'),
  ) || null;
}

function buildMerchizeItem(snapshot = {}) {
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};
  const listing = snapshot.listingSnapshot || snapshot.listing || {};
  const costCenter = snapshot.vendorCostCenter || {};
  const merchizeSku = firstValue(costCenter.sku, costCenter.lngCode, costCenter.code);
  const title = firstValue(item.title, listing.title, snapshot.vendorProduct?.name, 'Custom Product');
  const printMethod = firstValue(costCenter.printMethod, listing.printMethod);

  return {
    name: title,
    product_id: merchizeSku || null,
    sku: merchizeSku || null,
    merchize_sku: merchizeSku || null,
    quantity: Number(snapshot.fulfillQty || item.quantity || 1),
    price: item.price?.itemPriceAmount ? Number(item.price.itemPriceAmount) / 100 : null,
    currency: item.price?.currency || 'USD',
    image: itemImage(snapshot),
    design_front: outputUrlForSlot(snapshot.fileChecks || [], 'FRONT'),
    design_back: outputUrlForSlot(snapshot.fileChecks || [], 'BACK'),
    attributes: [
      { name: 'product', option: title },
      ...(printMethod ? [{ name: 'Print Method', option: String(printMethod) }] : []),
      ...(firstValue(costCenter.standardColor, costCenter.vendorColor)
        ? [{ name: 'Color', option: String(firstValue(costCenter.standardColor, costCenter.vendorColor)) }]
        : []),
      ...(firstValue(costCenter.standardSize, costCenter.vendorSize)
        ? [{ name: 'Size', option: String(firstValue(costCenter.standardSize, costCenter.vendorSize)) }]
        : []),
    ],
  };
}

function buildPayload(submission = {}, { idempotencyKey } = {}) {
  const snapshot = submission.payloadSnapshot || {};
  const item = snapshot.orderItemSnapshot || snapshot.orderItem || {};

  const items = Array.isArray(snapshot.bundledItems) && snapshot.bundledItems.length > 0
    ? snapshot.bundledItems.map(buildMerchizeItem)
    : [buildMerchizeItem(snapshot)];

  return {
    order_id: String(firstValue(snapshot.merchizeExternalOrderId, item.externalOrderId, snapshot.externalOrderId, idempotencyKey, submission.orderItemId, submission.id) || ''),
    identifier: firstValue(snapshot.identifier, process.env.MERCHIZE_IDENTIFIER, 'lng-web-be'),
    shipping_info: shippingInfo(snapshot),
    tags: Array.isArray(snapshot.tags) ? snapshot.tags : [],
    items,
  };
}

function validatePayload(payload = {}) {
  const missing = [];
  if (!payload.order_id) missing.push('order_id');
  for (const field of ['full_name', 'address_1', 'city', 'state', 'postcode', 'country']) {
    if (!payload.shipping_info?.[field]) missing.push(`shipping_info.${field}`);
  }
  if (!payload.items?.length) missing.push('items');
  (payload.items || []).forEach((item, index) => {
    if (!item.merchize_sku && !item.product_id && !item.sku) missing.push(`items[${index}].merchize_sku`);
    if (!item.image) missing.push(`items[${index}].image`);
    if (!item.design_front && !item.design_back && !item.design_sleeve && !item.design_hood) {
      missing.push(`items[${index}].design_front`);
    }
    if (!item.attributes?.length) missing.push(`items[${index}].attributes`);
  });
  if (missing.length) {
    throw appError(`Merchize payload is missing required fields: ${missing.join(', ')}`, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, { missing });
  }
}

function externalIdFrom(body = {}) {
  return firstValue(body.data?._id, body._id, body.id, body.order_id, body.data?.order_id, body.data?.data?.order_id);
}

async function submitPayload(payload, { credential } = {}) {
  validatePayload(payload);
  const token = credential?.accessToken;
  const base = String(credential?.baseUrl || '').replace(/\/+$/, '');
  if (!token || !base) {
    throw appError('Merchize credentials are not configured', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR);
  }
  const response = await fetch(credential?.pushOrderEndpointUrl || `${base}/order/external/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(async () => ({ message: await response.text().catch(() => '') }));
  if (!response.ok || body.success === false || body.data?.status === 'failed') {
    throw appError('Merchize rejected order', httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, {
      statusCode: response.status,
      message: body.data?.error || body.message || null,
      response: body,
    });
  }
  return {
    provider: PROVIDER,
    externalId: externalIdFrom(body),
    response: body,
  };
}

async function fetchOrderDetail(_externalId, { credential, reference, vendorOrderCode } = {}) {
  const base = String(credential?.baseUrl || '').replace(/\/+$/, '');
  const token = credential?.accessToken;
  if (!base || !token || !reference) throw new Error('Merchize cost lookup needs credentials and an order reference');
  const identifier = String(credential.metadata?.identifier || process.env.MERCHIZE_IDENTIFIER || 'lng-web-be').trim();
  const response = await fetch(`${base}/order/external/orders/list-orders-detail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ orders: [{ code: '', external_number: reference, identifier }] }),
    signal: AbortSignal.timeout(6000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success === false || !Array.isArray(body?.data)) {
    throw new Error('Merchize order detail is unavailable');
  }
  const matches = body.data.filter((row) => row.external_number === reference && row.identifier === identifier);
  if (matches.length !== 1 || !matches[0].code || (vendorOrderCode && matches[0].code !== vendorOrderCode)) {
    throw new Error('Merchize order detail does not match submission');
  }
  return matches[0];
}

module.exports = {
  buildPayload,
  fetchOrderDetail,
  provider: PROVIDER,
  submitPayload,
  validatePayload,
};
