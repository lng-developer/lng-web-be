const twinklprintFees = require('../utils/twinklprintFees');

function toId(value) {
  return value === undefined || value === null ? null : String(value);
}

function toOptionDto(row) {
  return { id: toId(row._id || row.id), code: row.code, name: row.name };
}

function toCompactVendor(value) {
  if (!value) return null;
  if (typeof value === 'object' && (value.code || value.name)) {
    return {
      id: toId(value._id || value.id),
      code: value.code,
      name: value.name,
      providerKey: value.providerKey || null,
      fulfillmentType: value.fulfillmentType || null,
      status: value.status,
    };
  }
  return { id: toId(value) };
}

function toCompactProductTypeGroup(value) {
  if (!value) return null;
  if (typeof value === 'object' && (value.code || value.name)) {
    return {
      id: toId(value._id || value.id),
      code: value.code,
      name: value.name,
      printMethod: value.printMethod || null,
      status: value.status,
    };
  }
  return { id: toId(value) };
}

function toVendorDto(vendor, { detail = false } = {}) {
  if (!vendor) return null;

  const dto = {
    id: toId(vendor._id || vendor.id),
    code: vendor.code,
    name: vendor.name,
    providerKey: vendor.providerKey || null,
    fulfillmentType: vendor.fulfillmentType || null,
    unitSurchargeAmount: vendor.unitSurchargeAmount ?? null,
    status: vendor.status,
  };

  if (detail) {
    dto.metadata = vendor.metadata || {};
    dto.createdAt = vendor.createdAt;
    dto.updatedAt = vendor.updatedAt;
  }

  return dto;
}

function toVendorProductDto(product, { detail = false, costCenterCount = 0 } = {}) {
  if (!product) return null;

  const dto = {
    id: toId(product._id || product.id),
    vendor: toCompactVendor(product.vendorId),
    productTypeGroup: toCompactProductTypeGroup(product.productTypeGroupId),
    code: product.code,
    name: product.name,
    externalProductId: product.externalProductId || null,
    mangoteeProductionLineId: product.mangoteeProductionLineId || null,
    imageUrl: product.imageUrl || null,
    productUrl: product.productUrl || null,
    designTemplateUrl: product.designTemplateUrl || null,
    minProductionDays: product.minProductionDays ?? null,
    maxProductionDays: product.maxProductionDays ?? null,
    baseCostAmount: product.baseCostAmount,
    unitSurchargeAmount: product.unitSurchargeAmount ?? null,
    currency: product.currency,
    costCenterCount,
    status: product.status,
  };

  if (detail) {
    dto.metadata = product.metadata || {};
    dto.createdAt = product.createdAt;
    dto.updatedAt = product.updatedAt;
  }

  return dto;
}

function toVendorCostCenterDto(costCenter, { detail = false } = {}) {
  if (!costCenter) return null;

  const dto = {
    id: toId(costCenter._id || costCenter.id),
    vendorProductId: toId(costCenter.vendorProductId),
    code: costCenter.code,
    name: costCenter.name,
    sku: costCenter.sku || null,
    lngCode: costCenter.lngCode || null,
    vendorSize: costCenter.vendorSize || null,
    vendorColor: costCenter.vendorColor || null,
    standardSize: costCenter.standardSize || null,
    standardColor: costCenter.standardColor || null,
    printMethod: costCenter.printMethod || costCenter.metadata?.burgerprints?.printMethod || null,
    attributes: costCenter.attributes || {},
    weight: costCenter.weight ?? null,
    weightUnit: costCenter.weightUnit || null,
    width: costCenter.width ?? null,
    length: costCenter.length ?? null,
    height: costCenter.height ?? null,
    dimensionUnit: costCenter.dimensionUnit || null,
    baseCostAmount: costCenter.baseCostAmount,
    unitSurchargeAmount: costCenter.unitSurchargeAmount ?? null,
    currency: costCenter.currency,
    domesticShipping: costCenter.domesticShipping || {},
    internationalShipping: costCenter.internationalShipping || {},
    priorityShipping: costCenter.priorityShipping || {},
    shippingRates: costCenter.shippingRates || [],
    facilityName: costCenter.metadata?.burgerprints?.partnerName || null,
    importTaxAmount: costCenter.importTaxAmount,
    additionalCosts: costCenter.additionalCosts || {},
    ...(costCenter.metadata?.twinklprint && { printSurcharges: twinklprintFees(costCenter.metadata.twinklprint) }),
    status: costCenter.status,
  };

  if (detail) {
    dto.costRateHistory = costCenter.costRateHistory || [];
    dto.metadata = costCenter.metadata || {};
    dto.createdAt = costCenter.createdAt;
    dto.updatedAt = costCenter.updatedAt;
  }

  return dto;
}

function toVendorIntegrationConfigDto(config) {
  if (!config) return null;

  const mode = config.mode
    || (config.providerKey === 'CUSTOM' ? 'GENERIC_API' : config.providerKey ? 'NATIVE' : 'MANUAL');

  return {
    id: toId(config._id || config.id),
    vendorId: toId(config.vendorId?._id || config.vendorId),
    mode,
    adapterKey: config.adapterKey || (mode === 'NATIVE' ? config.providerKey || null : null),
    providerKey: config.providerKey,
    baseUrl: config.baseUrl,
    orderEndpointUrl: config.orderEndpointUrl || null,
    trackingEndpointUrl: config.trackingEndpointUrl || null,
    pushOrderEndpointUrl: config.pushOrderEndpointUrl || null,
    authType: config.authType,
    status: config.status,
    expiresAt: config.expiresAt || null,
    lastCheckedAt: config.lastCheckedAt || null,
    lastError: config.lastError || null,
    accessTokenConfigured: Boolean(config.accessTokenEncrypted),
    refreshTokenConfigured: Boolean(config.refreshTokenEncrypted),
    usernameConfigured: Boolean(config.usernameEncrypted),
    passwordConfigured: Boolean(config.passwordEncrypted),
    apiKeyConfigured: Boolean(config.apiKeyEncrypted),
    apiSecretConfigured: Boolean(config.apiSecretEncrypted),
    metadata: config.metadata || {},
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  };
}

function toBeefulVariantDto(row) {
  const { sku, variant_id, name, brand, style, size, color, colorCode, productCode, hex, stock,
    height, length, width, weight, weight_unit, dimension_unit } = row;
  return { sku, variant_id, name, brand, style, size, color, colorCode, productCode, hex, stock,
    height, length, width, weight, weight_unit, dimension_unit };
}

function toBeefulOrderDto(order) {
  const { code, strOrderId, status, shippingMethod, shippingProvider, trackingId, cost, chargeShippingFee } = order;
  return {
    code, strOrderId, status, shippingMethod, shippingProvider, trackingId, cost, chargeShippingFee,
    ...(order.tracking && !order.tracking.deletedAt && { tracking: {
      trackingNumber: order.tracking.trackingNumber, pickedUpAt: order.tracking.pickedUpAt, deliveredAt: order.tracking.deliveredAt,
    } }),
    items: Array.isArray(order.items) ? order.items.map(({ sku, quantity, cost }) => ({ sku, quantity, cost })) : [],
  };
}

function toLenfulOrderDto(order) {
  if (!order) return null;
  return {
    id: toId(order.id),
    orderNumber: order.order_number || null,
    shortId: order.short_id || null,
    status: order.status || null,
    paymentStatus: order.payment_status ?? null,
    currency: order.currency || null,
    totalItems: order.total_items ?? null,
    totalPrice: order.total_price ?? null,
    createdAt: order.create_date || null,
    shippingMethod: order.shipping_method
      ? {
        name: order.shipping_method.name || null,
        description: order.shipping_method.description || null,
        price: order.shipping_method.price ?? null,
      }
      : null,
    items: (Array.isArray(order.line_items) ? order.line_items : []).map((item) => ({
      id: toId(item.id),
      productId: toId(item.product_id),
      productName: item.product_name || null,
      quantity: item.quantity ?? null,
      fulfillmentQuantity: item.fulfillment_quantity ?? null,
      status: item.status || null,
      variant: item.variant
        ? { id: toId(item.variant.id), name: item.variant.name || null, sku: item.variant.sku || null }
        : null,
    })),
  };
}

function toPaginatedResponse(result, mapper) {
  return {
    items: (result.items || []).map(mapper),
    pagination: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
  };
}

module.exports = {
  toCompactVendor,
  toCompactProductTypeGroup,
  toId,
  toOptionDto,
  toPaginatedResponse,
  toVendorDto,
  toVendorCostCenterDto,
  toVendorIntegrationConfigDto,
  toVendorProductDto,
  toBeefulOrderDto,
  toBeefulVariantDto,
  toLenfulOrderDto,
};
