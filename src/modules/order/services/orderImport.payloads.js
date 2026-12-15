const { externalOrderSources } = require('../constants/externalOrderSources');
const { orderStatuses } = require('../constants/orderStatuses');
const { computeAddressKey } = require('../repositories/addressValidationCache.repository');
const {
  compactObject,
  getImportSources,
  getInitialItemStatus,
  getItemRawRecordIds,
  getOrderRawRecordIds,
  normalizeAmazonAsin,
  normalizeTrimmed,
} = require('./orderImport.helpers');

function buildOrderCreatePayload(dto, identity, now) {
  return compactObject({
    shopId: dto.shopId,
    shopConnectionId: dto.shopConnectionId,
    ...identity,
    externalAccountId: dto.externalAccountId,
    externalStatus: dto.externalStatus,
    paymentStatus: dto.paymentStatus,
    importSources: getImportSources(dto),
    orderedAt: dto.orderedAt,
    shipByDate: dto.shipByDate,
    deliveredByDate: dto.deliveredByDate,
    buyer: dto.buyer,
    shippingAddress: dto.shippingAddress,
    lastImportedAddressKey: dto.shippingAddress?.addressLine1 ? computeAddressKey(dto.shippingAddress) : undefined,
    shippingService: dto.shippingService,
    addressValidationStatus: dto.addressValidationStatus,
    status: orderStatuses.IMPORTED,
    rawRecordIds: getOrderRawRecordIds(dto),
    externalData: dto.externalData,
    importedAt: now,
    lastImportedAt: now,
  });
}

function shippingAddressChanged(dto, order) {
  if (!dto.shippingAddress?.addressLine1) return false;
  const incoming = computeAddressKey(dto.shippingAddress);
  if (order.addressValidationStatus === 'OVERRIDDEN' && order.lastImportedAddressKey) {
    return incoming !== order.lastImportedAddressKey;
  }
  return incoming !== order.externalData?.addressValidation?.inputKey
    && (!order.shippingAddress || incoming !== computeAddressKey(order.shippingAddress));
}

function buildOrderUpdatePayload(dto, now, order = {}) {
  const locked = order.addressValidationStatus === 'OVERRIDDEN';
  const changed = !locked && shippingAddressChanged(dto, order);
  const validation = order.externalData?.addressValidation;
  const keepAddress = !changed && dto.shippingAddress && order.shippingAddress
    && order.addressValidationStatus === 'VALID';
  const shippingAddress = keepAddress ? {
    ...order.shippingAddress,
    ...compactObject({
      name: dto.shippingAddress.name,
      phoneMasked: dto.shippingAddress.phoneMasked,
      company: dto.shippingAddress.company,
      addressType: dto.shippingAddress.addressType,
    }),
  } : dto.shippingAddress;
  let externalData = dto.externalData;
  if (changed) externalData = { ...(dto.externalData ?? order.externalData), addressValidation: null };
  else if (validation) externalData = dto.externalData ? { ...dto.externalData, addressValidation: validation } : undefined;
  return {
    expectedUpdatedAt: order.updatedAt,
    set: compactObject({
      shopConnectionId: dto.shopConnectionId,
      externalAccountId: dto.externalAccountId,
      externalStatus: dto.externalStatus,
      paymentStatus: dto.paymentStatus,
      orderedAt: dto.orderedAt,
      shipByDate: dto.shipByDate,
      deliveredByDate: dto.deliveredByDate,
      buyer: dto.buyer,
      shippingAddress: locked ? undefined : shippingAddress,
      lastImportedAddressKey: dto.shippingAddress?.addressLine1 ? computeAddressKey(dto.shippingAddress) : undefined,
      shippingService: dto.shippingService,
      addressValidationStatus: changed ? 'NOT_CHECKED' : undefined,
      externalData,
      lastImportedAt: now,
    }),
    addToSet: {
      importSources: getImportSources(dto),
      rawRecordIds: getOrderRawRecordIds(dto),
    },
  };
}

function buildItemBasePayload(item, dto, identity, orderId, importSources, now) {
  return compactObject({
    orderId,
    shopId: dto.shopId,
    shopConnectionId: dto.shopConnectionId,
    ...identity,
    externalItemId: normalizeTrimmed(item.externalItemId),
    externalAccountId: dto.externalAccountId,
    externalProductId: item.externalProductId,
    externalListingId: item.externalListingId,
    externalVariantId: item.externalVariantId,
    asin: item.asin,
    sku: item.sku,
    title: item.title,
    quantity: item.quantity,
    marketplaceQuantity: item.quantity,
    variantRaw: item.variantRaw,
    customizationRawSummary: item.customizationRawSummary,
    price: item.price,
    listingId: item.listingId,
    externalStatus: item.externalStatus,
    shipByDate: item.shipByDate,
    rawRecordId: item.rawRecordId,
    rawRecordIds: getItemRawRecordIds(item),
    importSources,
    externalData: item.externalData,
    lastImportedAt: now,
  });
}

function buildItemCreatePayload(item, dto, identity, orderId, importSources, now) {
  return {
    ...buildItemBasePayload(item, dto, identity, orderId, importSources, now),
    status: getInitialItemStatus(item),
    importedAt: now,
  };
}

function buildItemUpdatePayload(item, dto, now, importSources) {
  const asin = dto.source === externalOrderSources.AMAZON_EXTENSION_REPORT
    ? normalizeAmazonAsin(item.asin)
    : item.asin;
  return {
    set: compactObject({
      shopConnectionId: dto.shopConnectionId,
      externalAccountId: dto.externalAccountId,
      externalProductId: item.externalProductId,
      externalListingId: item.externalListingId,
      externalVariantId: item.externalVariantId,
      asin,
      sku: item.sku,
      title: item.title,
      quantity: item.quantity,
      marketplaceQuantity: item.quantity,
      variantRaw: item.variantRaw,
      customizationRawSummary: item.customizationRawSummary,
      price: item.price,
      listingId: item.listingId,
      externalStatus: item.externalStatus,
      shipByDate: item.shipByDate,
      rawRecordId: item.rawRecordId,
      externalData: item.externalData,
      lastImportedAt: now,
    }),
    addToSet: {
      importSources,
      rawRecordIds: getItemRawRecordIds(item),
    },
  };
}

module.exports = {
  buildItemCreatePayload,
  buildItemUpdatePayload,
  buildOrderCreatePayload,
  buildOrderUpdatePayload,
  shippingAddressChanged,
};
