const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const httpStatus = require('../../../../shared/constants/httpStatus');
const { safeRemoteFetchStream } = require('../../../../shared/network/safeRemoteFetchStream');

const PROVIDER = 'MERCHIZE';
const MAX_IMAGE_BYTES = 10_000_000;

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function firstValue(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
}

function outputForSlot(fileChecks = [], slotKey = 'FRONT') {
  return fileChecks.find((entry) => String(entry.slotKey || '').toUpperCase() === slotKey)
    || (slotKey === 'FRONT' ? fileChecks.find((entry) => entry.outputVendorUrl || entry.outputUrl) : null);
}

function outputUrlForSlot(fileChecks, slotKey) {
  const check = outputForSlot(fileChecks, slotKey);
  return firstValue(
    check?.outputVendorUrl,
    check?.outputUrl,
    check?.outputAssetId && process.env.API_PUBLIC_BASE_URL
      ? `${String(process.env.API_PUBLIC_BASE_URL).replace(/\/+$/, '')}/api/media/assets/${check.outputAssetId}/download`
      : null,
  ) || null;
}

function validateImageUrl(value) {
  const url = new URL(value);
  const hosts = ['media-amazon.com', 'images-amazon.com', 'ssl-images-amazon.com',
    'etsystatic.com', 'res.cloudinary.com', 'cdn.shopify.com'];
  if (process.env.WASABI_ENDPOINT) hosts.push(new URL(process.env.WASABI_ENDPOINT).hostname);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new Error('Unverified Merchize image origin');
  }
}

async function imageSize(image, snapshot, getAsset) {
  const listing = snapshot.listingSnapshot || snapshot.listing || {};
  const front = outputForSlot(snapshot.fileChecks);
  const assetId = image === listing.previewVendorUrl ? listing.previewAssetId
    : image === outputUrlForSlot(snapshot.fileChecks) ? front?.outputAssetId : null;
  if (assetId) {
    const asset = await getAsset(assetId);
    if (Number.isSafeInteger(asset?.size) && asset.size > 0) return asset.size;
  }
  const { stream, metadata } = await safeRemoteFetchStream(image, {
    maxBytes: MAX_IMAGE_BYTES, timeoutMs: 5000, idleTimeoutMs: 5000, validateUrl: validateImageUrl,
  });
  const declared = metadata.contentLength;
  if (Number.isSafeInteger(declared) && declared > 0) {
    stream.destroy();
    return declared;
  }
  let bytes = 0;
  for await (const chunk of stream) bytes += chunk.length;
  if (bytes === 0) throw new Error('Merchize image is empty');
  return bytes;
}

async function validateImageSizes(payload, snapshot = {}, getAsset) {
  const snapshots = snapshot.bundledItems?.length ? snapshot.bundledItems : [snapshot];
  const sizes = new Map();
  for (const [index, item] of payload.items.entries()) {
    const details = { field: `items[${index}].image`, maxBytes: MAX_IMAGE_BYTES };
    let size;
    try {
      if (!sizes.has(item.image)) sizes.set(item.image, await imageSize(item.image, snapshots[index], getAsset));
      size = sizes.get(item.image);
    } catch (error) {
      if (error.code === 'REMOTE_STREAM_TOO_LARGE') size = MAX_IMAGE_BYTES + 1;
      else throw appError('Could not verify Merchize product image size. Use a preview with a verified size.', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
    }
    if (size > MAX_IMAGE_BYTES) {
      throw appError('Merchize product image must not exceed 10 MB', httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
    }
  }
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
    importPending: true,
  };
}

async function fetchImportResult(receiptId, { credential, reference } = {}) {
  const base = String(credential?.baseUrl || '').replace(/\/+$/, '');
  if (!base || !credential?.accessToken || !reference) throw new Error('Merchize import lookup needs credentials and a reference');
  const url = new URL(`${base}/importer/importers`);
  url.search = new URLSearchParams({ page: '1', limit: '20', type: 'api', external_number: reference }).toString();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${credential.accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(6000), redirect: 'error',
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true || !Array.isArray(body.data?.importers)) {
    throw new Error('Merchize import lookup is unavailable');
  }
  const match = body.data.importers.find(item => item._id === receiptId);
  if (['failed', 'cancelled', 'canceled'].includes(match?.status)) {
    // Keep signed asset URLs and vendor error payloads out of the persisted failure reason.
    const failureReason = /image.{0,80}must not exceed 10\s?mb/i.test(String(match.error || ''))
      ? 'Merchize image must not exceed 10 MB' : 'Merchize rejected this import. Check the order import log for details.';
    return { status: 'failed', failureReason };
  }
  if (match?.status === 'done') return { status: 'done', identifier: match.identifier };
  return { status: 'pending' };
}

async function fetchOrderDetail(externalId, {
  credential, reference, vendorOrderCode, identifier: submittedIdentifier, allowCodeLookup = false,
} = {}) {
  const base = String(credential?.baseUrl || '').replace(/\/+$/, '');
  const token = credential?.accessToken;
  if (!base || !token || !reference) throw new Error('Merchize cost lookup needs credentials and an order reference');
  const identifier = String(submittedIdentifier || credential.metadata?.identifier || process.env.MERCHIZE_IDENTIFIER || 'lng-web-be').trim();
  async function lookup(order) {
    const response = await fetch(`${base}/order/external/orders/list-orders-detail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders: [order] }),
      signal: AbortSignal.timeout(6000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) throw new Error('Merchize order detail is unavailable');
    return { status: response.status, body };
  }
  const { status, body } = await lookup({ code: '', external_number: reference, identifier });
  const referenceMiss = status === 200 && body.success === false
    && /^(Order import failed:|Order not found\.?$)/i.test(body.message)
    && (body.data == null || (Array.isArray(body.data) && !body.data.length));
  if (referenceMiss && allowCodeLookup === true && externalId && vendorOrderCode) {
    const { body: byCode } = await lookup({ code: vendorOrderCode, external_number: '', identifier: '' });
    if (byCode.success !== true || !Array.isArray(byCode.data)) throw new Error('Merchize order detail is unavailable');
    const [matched] = byCode.data;
    if (byCode.data.length !== 1 || matched?._id !== externalId || matched.code !== vendorOrderCode
      || (matched.external_number && matched.external_number !== reference)
      || (matched.identifier && matched.identifier !== identifier)
      || [matched.order_status, matched.production_status, matched.status].some(status => /^(cancelled|canceled|refunded)/i.test(status))) {
      throw new Error('Merchize order detail does not match submission');
    }
    return { ...matched, matchedByCode: true };
  }
  if (body.success === false || !Array.isArray(body.data)) throw new Error('Merchize order detail is unavailable');
  const matches = body.data.filter((row) => row.external_number === reference && row.identifier === identifier);
  if (matches.length !== 1 || !matches[0].code || (vendorOrderCode && matches[0].code !== vendorOrderCode)) {
    throw new Error('Merchize order detail does not match submission');
  }
  const { matchedByCode: _ignored, ...detail } = matches[0];
  return detail;
}

module.exports = {
  buildPayload,
  fetchImportResult,
  fetchOrderDetail,
  provider: PROVIDER,
  submitPayload,
  validateImageSizes,
  validatePayload,
};
