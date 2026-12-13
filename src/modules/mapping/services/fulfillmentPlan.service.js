const AppError = require('../../../shared/errors/appError');
const { performance } = require('node:perf_hooks');
const mongoose = require('mongoose');
const config = require('../../../config');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const operationTimings = require('../../../shared/utils/operationTimings');
const { withDistributedLock } = require('../../../shared/utils/distributedLock');
const logger = require('../../../shared/utils/logger');
const { parseSku } = require('../../../shared/utils/sku');
const authPublic = require('../../auth/public');
const catalogPublic = require('../../catalog/public');
const customizationPublic = require('../../customization/public');
const orderPublic = require('../../order/public');
const vendorPublic = require('../../vendor/public');
const fulfillmentSideEffectQueue = require('./fulfillmentSideEffectQueue.service');
const repository = require('../repositories/fulfillmentPlan.repository');
const sideEffectRequests = require('../repositories/fulfillmentSideEffectRequest.repository');
const {
  costCenterMatchReasons,
  costCenterNormalizationPatterns,
  fulfillmentBlockingReasons,
  fulfillmentCheckStatuses,
  fulfillmentPlanSelectionModes,
  fulfillmentPipelineStageBlockers,
  fulfillmentPlanStatuses,
  fulfillmentTimelineEvents,
  fulfillmentTimelineSources,
  productTypeCodeReplacements,
} = require('../constants/fulfillmentPlan.constants');
const {
  confidenceLevels,
  mappingPermissions,
  mappingScopeTypes,
  matchTargets,
  semanticRoles,
} = require('../constants/mappingRule.constants');
const {
  compactCostCenter,
  compactListing,
  compactTemplate,
  compactVendorProduct,
  toFulfillmentPlanDto,
  toId,
  toPreviewDto,
} = require('../dtos/fulfillmentPlan.dto');
const mappingRuleService = require('./mappingRule.service');
const { applySkuNormalizeRules } = require('./skuNormalization.helpers');
const { isOrderRuleEffective } = require('./sellerMapping.helpers');

const MAPPING_READ = mappingPermissions.READ;
const MAPPING_WRITE = mappingPermissions.WRITE;
const SHOP_SCOPE_TYPE = mappingScopeTypes.SHOP;
const PRIORITY_LABEL_TOKENS = Object.freeze(['PRIORITY', 'RUSH', 'EXPEDITE']);
const PRIORITY_POSITIVE_VALUE_PATTERNS = Object.freeze([
  /\bYES\b/,
  /\bRUSH\b/,
  /\bPRIORITY\b/,
  /\bEXPEDITE[D]?\b/,
  /\bI\s+NEED\b/,
]);
const PRIORITY_NEGATIVE_VALUE_PATTERNS = Object.freeze([
  /\bNO\b/,
  /\bNONE\b/,
  /\bFALSE\b/,
  /\bNO\s+THANKS?\b/,
  /\bDO\s+NOT\b/,
  /\bDON'?T\b/,
  /\bNOT\s+NEED\b/,
  /\bDONT\s+NEED\b/,
]);
const RECHECK_BATCH_DEFAULT_LIMIT = 10;
const RECHECK_BATCH_MAX_LIMIT = 100;
const compactCandidateSummary = Symbol('compactCandidateSummary');

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function validationError(message, details) {
  return appError(message, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

async function syncWorkbenchFulfillmentPlan(plan, options = {}, preloadedListing) {
  const fulfillmentPlan = toFulfillmentPlanDto(plan);
  if (!fulfillmentPlan?.orderId || !fulfillmentPlan?.orderItemId) return;
  const [catalogListing, listingVariant] = await Promise.all([
    idEquals(preloadedListing, fulfillmentPlan.listingId)
      ? preloadedListing
      : fulfillmentPlan.listingId ? catalogPublic.getListingById(fulfillmentPlan.listingId) : null,
    fulfillmentPlan.listingVariantId
      ? catalogPublic.getListingVariantById(fulfillmentPlan.listingVariantId)
      : null,
  ]);
  const patch = {
    fulfillmentPlan,
    listingVariant,
  };
  if (fulfillmentPlan.listing?.id) {
    patch.listing = {
      ...fulfillmentPlan.listing,
      productImageUrl: catalogListing?.previewImageUrl || catalogListing?.productImageUrl
        || fulfillmentPlan.listing.productImageUrl || null,
    };
  }
  await orderPublic.updateOrderWorkbenchItem(
    fulfillmentPlan.orderId,
    fulfillmentPlan.orderItemId,
    patch,
    { source: 'MAPPING', ...options },
  );
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function conflict(message, details) {
  return appError(message, httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, details);
}

function hasGlobalPermission(authContext = {}, permission) {
  if (authContext.system) return true;
  const permissions = authContext.permissions || [];
  return permissions.includes(permission) || (permission === MAPPING_READ && permissions.includes(MAPPING_WRITE));
}

function getScopedShopIds(authContext = {}, permission) {
  return [...new Set((authContext.scopes || [])
    .filter((scope) => (
      scope.scopeType === SHOP_SCOPE_TYPE
      && scope.scopeId
      && (scope.permissions || []).includes(permission)
    ))
    .map((scope) => String(scope.scopeId)))];
}

function assertCanAccessShop(shopId, permission, authContext) {
  if (!authContext || hasGlobalPermission(authContext, permission)) return;
  if (!authPublic.canAccessScope(authContext, permission, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId })) {
    throw forbidden();
  }
}

function isReadyPlan(plan) {
  return plan && [fulfillmentPlanStatuses.READY, fulfillmentPlanStatuses.CONFIRMED].includes(plan.status);
}

function recommendedFixTypes(blockingReasons = []) {
  const fixes = new Set();
  blockingReasons.forEach((reason) => {
    if ([
      fulfillmentBlockingReasons.SKU_CONFIG_AMBIGUOUS,
      fulfillmentBlockingReasons.LISTING_NOT_FOUND,
      fulfillmentBlockingReasons.LISTING_VARIANT_NOT_FOUND,
      fulfillmentBlockingReasons.LISTING_CONFIGURATION_REQUIRED,
    ].includes(reason)) {
      fixes.add('SKU_CONFIG');
    }
    if (['TEMPLATE_REQUIRED_INPUT_MISSING', fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY].includes(reason)) {
      fixes.add('SEMANTIC_RULE');
    }
    if (reason === fulfillmentBlockingReasons.NO_VENDOR_PRODUCT_CANDIDATE) fixes.add('VENDOR_PRODUCT');
    if (reason === fulfillmentBlockingReasons.NO_VENDOR_COST_CENTER_CANDIDATE) {
      fixes.add('VALUE_ALIAS');
      fixes.add('VENDOR_COST_CENTER');
    }
    if (reason === 'SELECTED_OPTION_OUT_OF_STOCK') fixes.add('CUSTOMIZATION_REVIEW');
  });
  return [...fixes];
}

function blockedStageFor(blockingReasons = []) {
  const fixType = recommendedFixTypes(blockingReasons)[0];
  return {
    SKU_CONFIG: 'PRODUCT_MAPPING',
    SEMANTIC_RULE: 'INPUT_SEMANTICS',
    VALUE_ALIAS: 'VALUE_ALIASES',
    VENDOR_PRODUCT: 'VENDOR_ROUTING',
    VENDOR_COST_CENTER: 'VENDOR_ROUTING',
  }[fixType] || null;
}

function pushBlock(preview, reason) {
  if (!preview.blockingReasons.includes(reason)) preview.blockingReasons.push(reason);
}

function hasOnlyCustomizationBlock(preview) {
  const reasons = preview.blockingReasons || [];
  return reasons.length > 0
    && reasons.every((reason) => reason === fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY);
}

function canPersistVendorSelection(preview) {
  return Boolean(preview.ready || hasOnlyCustomizationBlock(preview));
}

function canPersistManualOverride(preview, selectionMode) {
  if (selectionMode !== fulfillmentPlanSelectionModes.MANUAL) return false;
  const overridableBlocks = new Set([
    fulfillmentBlockingReasons.LISTING_NOT_FOUND,
    fulfillmentBlockingReasons.LISTING_VARIANT_NOT_FOUND,
    fulfillmentBlockingReasons.LISTING_CONFIGURATION_REQUIRED,
    fulfillmentBlockingReasons.INTERNAL_TEMPLATE_NOT_FOUND,
    fulfillmentBlockingReasons.SKU_CONFIG_AMBIGUOUS,
    fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY,
    fulfillmentBlockingReasons.NO_VENDOR_PRODUCT_CANDIDATE,
    fulfillmentBlockingReasons.NO_VENDOR_COST_CENTER_CANDIDATE,
    fulfillmentBlockingReasons.NO_HIGH_CONFIDENCE_VENDOR_CANDIDATE,
  ]);
  const reasons = preview.blockingReasons || [];
  return reasons.length > 0 && reasons.every((reason) => overridableBlocks.has(reason));
}

function idEquals(left, right) {
  return toId(left) === toId(right);
}

function itemNeedsCustomization(item) {
  return Boolean(item && item.customizationRawSummary && item.customizationRawSummary.hasCustomization);
}

function parseInternalSku(sku) {
  const parsed = parseSku(sku);
  return {
    employeeCode: parsed.employeeCode,
    configCode: parsed.configCode,
    dateCode: parsed.dateCode,
    sequence: parsed.sequence,
  };
}

function moneyAmount(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizePrintMethod(value) {
  return value ? String(value).trim().toUpperCase() : null;
}

function supportsPrintMethod(candidate = {}, printMethod) {
  const normalized = normalizePrintMethod(printMethod);
  if (!normalized) return true;
  const candidateMethod = normalizePrintMethod(candidate.printMethod || candidate.metadata?.burgerprints?.printMethod);
  if (candidateMethod === normalized) return true;
  if (normalized === "OTHER" && !candidateMethod) return true;
  return false;
}

function isTwoSidedConfig(configCode) {
  return String(configCode || '').trim().toUpperCase() === 'TSB';
}

function isTwoPositionConfig(configCode) {
  return ['TS2S', 'QZES'].includes(String(configCode || '').trim().toUpperCase());
}

function inputTextValues(customerInputs = {}, normalizedInputs = []) {
  const rawInputs = [
    ...(customerInputs.options || []),
    ...(customerInputs.texts || []),
    ...(customerInputs.images || []),
  ];
  return [
    ...rawInputs.flatMap((input) => [input.label, input.name, input.value]),
    ...normalizedInputs.flatMap((input) => [input.originalLabel, input.originalValue, input.value]),
  ].filter(Boolean).map((value) => String(value).toUpperCase());
}

function hasEmbroiderySignal(customerInputs = {}, normalizedInputs = []) {
  return inputTextValues(customerInputs, normalizedInputs).some((value) => value.includes('EMBROIDERY'));
}

function hasPrioritySignal(item = {}, customerInputs = {}, normalizedInputs = []) {
  if (item.fulfillmentOptions && item.fulfillmentOptions.priorityProduction === true) return true;
  if (item.orderOptions && item.orderOptions.priorityProduction === true) return true;
  const rawInputs = [
    ...(customerInputs.options || []),
    ...(customerInputs.texts || []),
    ...(normalizedInputs || []).map((input) => ({
      label: input.originalLabel,
      name: input.semanticRole,
      value: input.originalValue || input.value,
    })),
  ];

  return rawInputs.some((input) => {
    const label = String(input.label || input.name || '').toUpperCase();
    const value = String(input.value || '').toUpperCase();
    if (!PRIORITY_LABEL_TOKENS.some((token) => label.includes(token))) return false;
    if (PRIORITY_NEGATIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return false;
    return PRIORITY_POSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  });
}

function shippingProfileFor(order = {}, costCenter = {}) {
  const service = `${order.shippingService?.level || ''} ${order.shippingService?.name || ''}`.toUpperCase();
  const requested = /EXPEDITED|PRIORITY|EXPRESS/.test(service)
    ? 'priority'
    : String(order.shippingAddress?.countryCode || '').toUpperCase() === 'US'
      ? 'domestic'
      : 'international';
  const profiles = {
    priority: costCenter.priorityShipping,
    domestic: costCenter.domesticShipping,
    international: costCenter.internationalShipping,
  };
  const hasRates = (profile) => profile
    && (Number.isInteger(profile.economyAmount) || Number.isInteger(profile.additionalAmount));
  return hasRates(profiles[requested])
    ? { name: requested, rates: profiles[requested] }
    : { name: 'international', rates: profiles.international || {} };
}

function buildCostEstimate({ vendor, costCenter = {}, item = {}, order = {}, skuMapping = {}, customerInputs = {}, normalizedInputs = [] } = {}) {
  const priority = hasPrioritySignal(item, customerInputs, normalizedInputs);
  const twoSided = isTwoSidedConfig(skuMapping.configCode);
  const twoPosition = isTwoPositionConfig(skuMapping.configCode);
  const embroidery = ['EBM', 'EBMA'].includes(String(skuMapping.configCode || '').trim().toUpperCase())
    || hasEmbroiderySignal(customerInputs, normalizedInputs);
  const additionalCosts = costCenter.additionalCosts || {};
  const quantity = Math.max(1, Number(item.quantity) || 1);
  const burgerprints = vendorPublic.isBurgerprintsVendor(vendor);
  const burgerprintsRates = burgerprints ? vendorPublic.getBurgerprintsShipping(order, costCenter) : null;
  const shipping = burgerprints
    ? { name: burgerprintsRates ? `${costCenter.metadata?.burgerprints?.partnerId || 'unknown'}:${burgerprintsRates.method}` : null, rates: burgerprintsRates || {} }
    : shippingProfileFor(order, costCenter);
  const lines = [
    { code: 'BASE_COST', label: 'Base cost', amount: moneyAmount(costCenter.baseCostAmount) * quantity },
    {
      code: 'LNG_FULFILLMENT_FEE',
      label: 'LNG fulfillment fee',
      amount: config.finance.lngFulfillmentFeeAmount * quantity,
    },
    { code: 'TWO_SIDED_PRINT', label: 'Two-sided print', amount: twoSided ? moneyAmount(additionalCosts.twoSidedPrintAmount) * quantity : 0 },
    { code: 'TWO_POSITION_PRINT', label: 'Two-position print', amount: twoPosition ? moneyAmount(additionalCosts.twoPositionPrintAmount) * quantity : 0 },
    { code: 'EMBROIDERY', label: 'Embroidery', amount: embroidery ? moneyAmount(additionalCosts.embroideryAmount) * quantity : 0 },
    { code: 'SHIPPING_ECONOMY', label: 'Shipping economy', amount: moneyAmount(shipping.rates.economyAmount) },
    { code: 'SHIPPING_ADDITIONAL', label: 'Additional-unit shipping', amount: moneyAmount(shipping.rates.additionalAmount) * Math.max(quantity - 1, 0) },
    { code: 'IMPORT_TAX', label: 'Import tax', amount: moneyAmount(costCenter.importTaxAmount) * quantity },
    { code: 'EXTRA_FEE', label: 'Extra fee', amount: 0 },
  ];
  return {
    costRateVersion: costCenter.version ?? null,
    costRateEffectiveFrom: costCenter.effectiveFrom || null,
    currency: costCenter.currency || 'USD',
    totalAmount: lines.reduce((total, line) => total + line.amount, 0),
    lines,
    signals: {
      configCode: skuMapping.configCode || null,
      twoSided,
      twoPosition,
      embroidery,
      priority,
      lngFulfillmentFeeAmount: config.finance.lngFulfillmentFeeAmount,
      shippingProfile: shipping.name,
      ...(burgerprints ? { shippingRateKnown: Boolean(burgerprintsRates) } : {}),
      shippingAdditionalUnitAmount: moneyAmount(shipping.rates.additionalAmount),
      quantity,
    },
  };
}

function costLineAmount(lines = [], code) {
  return moneyAmount((lines || []).find((line) => line.code === code)?.amount);
}

function withCostLineAmount(lines = [], code, amount) {
  return (lines || []).map((line) => (line.code === code ? { ...line, amount } : line));
}

function planVendorId(plan = {}) {
  const snapshot = plan.snapshot || {};
  return toId(snapshot.vendor || snapshot.vendorProduct?.vendor || snapshot.vendorProduct?.vendorId);
}

function allocateOrderCostEstimates(plans = []) {
  const records = (plans || []).flatMap((plan) => {
    const estimate = plan.snapshot?.costEstimate;
    const additionalUnitAmount = estimate?.signals?.shippingAdditionalUnitAmount;
    const vendorId = planVendorId(plan);
    if (!isReadyPlan(plan) || !estimate || !vendorId || !Number.isInteger(additionalUnitAmount)) return [];
    return [{
      plan,
      estimate,
      itemId: String(plan.orderItemId),
      quantity: Math.max(1, Number(estimate.signals?.quantity) || 1),
      economyAmount: costLineAmount(estimate.lines, 'SHIPPING_ECONOMY'),
      additionalUnitAmount,
      groupKey: `${vendorId}:${estimate.signals?.shippingProfile || 'international'}`,
    }];
  });
  const groups = records.reduce((result, record) => {
    if (!result.has(record.groupKey)) result.set(record.groupKey, []);
    result.get(record.groupKey).push(record);
    return result;
  }, new Map());
  const estimates = new Map();

  groups.forEach((group) => {
    group.sort((left, right) => right.economyAmount - left.economyAmount || left.itemId.localeCompare(right.itemId));
    let remainingAdditionalUnits = Math.max(0, group.reduce((total, record) => total + record.quantity, 0) - 1);
    group.forEach((record, index) => {
      const economyAmount = index === 0 ? record.economyAmount : 0;
      const additionalUnits = Math.min(remainingAdditionalUnits, Math.max(0, record.quantity - (index === 0 ? 1 : 0)));
      remainingAdditionalUnits -= additionalUnits;
      const previousShipping = record.economyAmount + costLineAmount(record.estimate.lines, 'SHIPPING_ADDITIONAL');
      const lines = withCostLineAmount(
        withCostLineAmount(record.estimate.lines, 'SHIPPING_ECONOMY', economyAmount),
        'SHIPPING_ADDITIONAL',
        additionalUnits * record.additionalUnitAmount,
      );
      estimates.set(record.itemId, {
        ...record.estimate,
        lines,
        totalAmount: moneyAmount(record.estimate.totalAmount) - previousShipping + economyAmount + (additionalUnits * record.additionalUnitAmount),
      });
    });
  });
  return estimates;
}

async function applyOrderCostEstimates(orderId, options = {}, savedPlan, preloadedListing) {
  const args = options.session ? [options] : [];
  const items = await orderPublic.listItemsByOrder(orderId, ...args);
  const itemIds = (items || []).map((item) => item._id || item.id);
  const plans = savedPlan && itemIds.length === 1 && idEquals(itemIds[0], savedPlan.orderItemId)
    ? [savedPlan]
    : await repository.listByOrderItemIds(itemIds, ...args);
  const estimates = allocateOrderCostEstimates(plans);
  const updatedPlans = new Map();
  for (const plan of plans) {
    const estimate = estimates.get(String(plan.orderItemId));
    if (!estimate || JSON.stringify(estimate) === JSON.stringify(plan.snapshot?.costEstimate)) continue;
    const updatedPlan = await repository.upsertByOrderItem(plan.orderItemId, {
      snapshot: { ...plan.snapshot, costEstimate: estimate },
    }, ...args);
    updatedPlans.set(String(plan.orderItemId), updatedPlan);
    await syncWorkbenchFulfillmentPlan(updatedPlan, options, preloadedListing);
  }
  return updatedPlans;
}

async function syncOrderItemQuantity(orderItemId, quantity, { session } = {}) {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw validationError('Quantity must be a positive integer');
  const existing = await repository.findByOrderItem(orderItemId, { session });
  if (!existing) return;
  const plans = await repository.listByOrder(existing.orderId, { session });
  const order = await orderPublic.findById(existing.orderId);
  for (const plan of plans) {
    const snapshot = plan.snapshot || {};
    if (String(plan.orderItemId) === String(orderItemId)) {
      snapshot.orderItem = { ...snapshot.orderItem, quantity };
    }
    if (isReadyPlan(plan)) {
      const rates = await vendorPublic.listActiveVendorCostCenters(plan.vendorProductId);
      const costCenter = rates.find(rate => idEquals(rate, plan.vendorCostCenterId));
      if (!costCenter) throw conflict('Selected vendor cost center is unavailable for quantity update');
      const signals = snapshot.costEstimate?.signals || {};
      snapshot.costEstimate = buildCostEstimate({
        vendor: snapshot.vendor,
        costCenter: { ...costCenter, ...vendorPublic.selectCostRate(costCenter, order?.orderedAt) },
        item: { ...snapshot.orderItem, fulfillmentOptions: { priorityProduction: signals.priority === true } },
        order: order || {},
        skuMapping: { configCode: signals.configCode || parseInternalSku(snapshot.listing?.sku || snapshot.orderItem?.sku).configCode },
        customerInputs: signals.embroidery ? { options: [{ value: 'EMBROIDERY' }] } : {},
      });
    }
    plan.snapshot = snapshot;
  }
  const estimates = allocateOrderCostEstimates(plans);
  for (const plan of plans) {
    if (String(plan.orderItemId) !== String(orderItemId) && !isReadyPlan(plan)) continue;
    const estimate = estimates.get(String(plan.orderItemId));
    if (estimate) plan.snapshot.costEstimate = estimate;
    const updated = await repository.updateSnapshot(plan.orderItemId, plan.snapshot, { session });
    await syncWorkbenchFulfillmentPlan(updated, { session });
  }
}

function templateNeedsCustomization(template) {
  return Boolean(template && Array.isArray(template.requiredFields) && template.requiredFields.some((field) => field.required));
}

function parseVariantRawString(raw) {
  if (!raw || typeof raw !== "string") return {};
  const result = {};
  const matches = [...raw.matchAll(/(?:^|[,;\n])\s*([^:,]+?)\s*:\s*([\s\S]*?)(?=(?:[,;\n]\s*[^:,]+?\s*:)|$)/g)];
  for (const match of matches) {
    const key = match[1].trim();
    const val = match[2].trim();
    if (/(?:choose\s+)?size(?:s)?/i.test(key)) {
      result.standardSize = val;
    } else if (/(?:border\s+)?colou?r/i.test(key)) {
      result.standardColor = val;
    }
  }
  return result;
}

function termsFromItem(item, normalizedInputs = [], normalizationRules = []) {
  let variant = item.variantRaw || {};
  if (typeof variant === "string") {
    variant = parseVariantRawString(variant);
  } else if ((!variant.size && !variant.standardSize) && typeof item.variations === "string") {
    const fromVariations = parseVariantRawString(item.variations);
    variant = { ...fromVariations, ...variant };
  }
  const byRole = normalizedInputs.reduce((result, input) => {
    const role = input.semanticRole || input.role;
    if (role && !result[role]) result[role] = input.value;
    return result;
  }, {});

  const rawSize = byRole.SIZE || variant.standardSize || variant.size || variant.Size;
  const rawColor = byRole.COLOR || variant.standardColor || variant.color || variant.Color;

  const normalizedSize = normalizationRules && normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
    ? mappingRuleService.normalizeSemanticValue(rawSize, semanticRoles.SIZE, normalizationRules)
    : rawSize;
  const normalizedColor = normalizationRules && normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
    ? mappingRuleService.normalizeSemanticValue(rawColor, semanticRoles.COLOR, normalizationRules)
    : rawColor;

  return {
    sku: item.sku && String(item.sku).trim().toUpperCase(),
    size: normalizeComparableSize(normalizedSize),
    color: normalizeCostCenterValue(normalizedColor),
  };
}

function normalizeCostCenterValue(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return '';
  const withoutUnits = raw
    .replace(costCenterNormalizationPatterns.DIMENSION_UNITS, ' ')
    .replace(costCenterNormalizationPatterns.DIMENSION_MULTIPLY, 'X')
    .replace(costCenterNormalizationPatterns.WHITESPACE, ' ')
    .trim();
  const packMatch = withoutUnits.match(costCenterNormalizationPatterns.PACK_PCS);
  if (packMatch) return `${packMatch[1]} PCS`;
  const pcsMatch = withoutUnits.match(costCenterNormalizationPatterns.PCS);
  if (pcsMatch) return `${pcsMatch[1]} PCS`;
  return withoutUnits
    .replace(/(\d+),(\d+)/g, '$1.$2')
    .replace(costCenterNormalizationPatterns.NON_ALNUM_DECIMAL, '')
    .trim();
}

function normalizeComparableSize(value) {
  const normalized = normalizeCostCenterValue(value);
  const dimension = normalized.match(/(\d+(?:\.\d+)?)X(\d+(?:\.\d+)?)/);
  return dimension ? `${dimension[1]}X${dimension[2]}` : normalized;
}

function hasAtMostOneProductColor(rows) {
  if (!rows.length) return false;
  let firstColor;
  for (const row of rows) {
    const color = normalizeCostCenterValue(row.standardColor || row.vendorColor || row.attributes?.color);
    if (!color) continue;
    if (firstColor && firstColor !== color) return false;
    firstColor = color;
  }
  return true;
}

function scoreCostCenter(costCenter, terms, normalizedInputs, normalizationRules, singleColorProduct) {
  let score = 0;
  let matchTier = 0;
  const matchReasons = [];
  if (terms.sku && String(costCenter.sku || '').toUpperCase() === terms.sku) {
    score += 100;
    matchTier = Math.max(matchTier, 4);
    matchReasons.push(costCenterMatchReasons.SKU_EXACT);
  }
  if (terms.sku && String(costCenter.lngCode || '').toUpperCase() === terms.sku) {
    score += 95;
    matchTier = Math.max(matchTier, 4);
    matchReasons.push(costCenterMatchReasons.LNG_CODE_EXACT);
  }

  const ccStandardSize = normalizeComparableSize(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(costCenter.standardSize, semanticRoles.SIZE, normalizationRules)
      : costCenter.standardSize
  );
  const ccStandardColor = normalizeCostCenterValue(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(costCenter.standardColor, semanticRoles.COLOR, normalizationRules)
      : costCenter.standardColor
  );
  const ccVendorSize = normalizeComparableSize(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(costCenter.vendorSize, semanticRoles.SIZE, normalizationRules)
      : costCenter.vendorSize
  );
  const ccVendorColor = normalizeCostCenterValue(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(costCenter.vendorColor, semanticRoles.COLOR, normalizationRules)
      : costCenter.vendorColor
  );
  const attributes = costCenter.attributes || {};
  const ccAttrSize = normalizeComparableSize(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(attributes.size, semanticRoles.SIZE, normalizationRules)
      : attributes.size
  );
  const ccAttrColor = normalizeCostCenterValue(
    normalizationRules.length > 0 && typeof mappingRuleService.normalizeSemanticValue === 'function'
      ? mappingRuleService.normalizeSemanticValue(attributes.color, semanticRoles.COLOR, normalizationRules)
      : attributes.color
  );

  const standardSizeMatch = Boolean(terms.size && ccStandardSize === terms.size);
  const standardColorMatch = Boolean(terms.color && ccStandardColor === terms.color);
  const vendorSizeMatch = Boolean(terms.size && ccVendorSize === terms.size);
  const vendorColorMatch = Boolean(terms.color && ccVendorColor === terms.color);
  const attrSizeMatch = Boolean(terms.size && ccAttrSize === terms.size);
  const attrColorMatch = Boolean(terms.color && ccAttrColor === terms.color);
  if (standardSizeMatch) {
    score += 40;
    matchReasons.push(costCenterMatchReasons.STANDARD_SIZE);
  }
  if (standardColorMatch) {
    score += 40;
    matchReasons.push(costCenterMatchReasons.STANDARD_COLOR);
  }
  if ((terms.size || terms.color) && (!terms.size || standardSizeMatch) && (!terms.color || standardColorMatch)) {
    matchTier = Math.max(matchTier, 3);
  }
  if (vendorSizeMatch) {
    score += 30;
    matchReasons.push(costCenterMatchReasons.VENDOR_SIZE);
  }
  if (vendorColorMatch) {
    score += 30;
    matchReasons.push(costCenterMatchReasons.VENDOR_COLOR);
  }
  if ((terms.size || terms.color) && (!terms.size || vendorSizeMatch) && (!terms.color || vendorColorMatch)) {
    matchTier = Math.max(matchTier, 2);
  }
  if (attrSizeMatch) {
    score += 20;
    matchReasons.push(costCenterMatchReasons.ATTR_SIZE);
  }
  if (attrColorMatch) {
    score += 20;
    matchReasons.push(costCenterMatchReasons.ATTR_COLOR);
  }
  if ((terms.size || terms.color) && (!terms.size || attrSizeMatch) && (!terms.color || attrColorMatch)) {
    matchTier = Math.max(matchTier, 1);
  }
  const colorAgnostic = !costCenter.standardColor && !costCenter.vendorColor && !attributes.color;
  const isEffectivelyColorAgnostic = colorAgnostic || (!terms.color && singleColorProduct);
  const sizeMatched = (standardSizeMatch && vendorSizeMatch) || standardSizeMatch;
  const isBackVariant = /(_|-|\b)BACK$/i.test(String(costCenter.code || ''))
    || /(_|-|\b)BACK$/i.test(String(costCenter.sku || ''));
  const isBackRequested = /\bBACK\b/i.test(String(terms.sku || ''))
    || normalizedInputs.some((input) => /\bBACK\b/i.test(String(input.value || '')));
  if (isBackVariant && !isBackRequested) {
    score = Math.max(0, score - 10);
  } else if (!isBackVariant && isBackRequested) {
    score = Math.max(0, score - 10);
  }
  const confidence = score >= 80 || (isEffectivelyColorAgnostic && sizeMatched)
    ? confidenceLevels.HIGH
    : score >= 40 ? confidenceLevels.MEDIUM : confidenceLevels.LOW;
  return { score, matchReasons, confidence, matchTier };
}

async function loadOrderItem(orderItemId) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = await orderPublic.findItemById(orderItemId);
  if (!item) throw notFound('Order item not found');
  return item;
}

function emptyPreview(orderItemId) {
  return {
    orderItemId,
    orderId: null,
    ready: false,
    selectedVendorProductId: null,
    selectedVendorCostCenterId: null,
    checks: {
      listing: { ok: false, status: fulfillmentCheckStatuses.NOT_CHECKED },
      internalTemplate: { ok: false, status: fulfillmentCheckStatuses.NOT_CHECKED },
      customization: { ok: false, status: fulfillmentCheckStatuses.NOT_CHECKED },
      vendorProducts: { ok: false, count: 0 },
      costCenters: { ok: false, count: 0 },
    },
    blockingReasons: [fulfillmentBlockingReasons.ORDER_ITEM_NOT_FOUND],
    listing: null,
    listingVariantId: null,
    internalTemplate: null,
    vendorProductCandidates: [],
    costCenterCandidates: [],
    item: null,
  };
}

async function getCustomizationCheck(item, template, customizationView) {
  if (!itemNeedsCustomization(item) && !templateNeedsCustomization(template)) {
    return { ok: true, status: fulfillmentCheckStatuses.NOT_REQUIRED };
  }

  if (customizationView?.status) {
    return {
      ok: customizationView.status === 'PARSED',
      status: customizationView.status,
    };
  }

  try {
    const payload = await customizationPublic.assertCustomizationReady(item._id || item.id);
    return { ok: true, status: payload.status || fulfillmentCheckStatuses.READY };
  } catch (error) {
    return { ok: false, status: fulfillmentCheckStatuses.NOT_READY };
  }
}

async function getCustomizationView(item, authContext) {
  if (typeof customizationPublic.getOrderItemCustomizationView !== 'function') return {};
  try {
    return await customizationPublic.getOrderItemCustomizationView(item._id || item.id) || {};
  } catch (_error) {
    return {};
  }
}

async function getCustomerInputs(item, authContext) {
  const view = await getCustomizationView(item, authContext);
  return view && view.customerInputs ? view.customerInputs : {};
}

function routingRank(product, routingRules = []) {
  const vendorId = toId(product.vendorId);
  const matched = routingRules.filter((rule) => toId(rule.vendorId) === vendorId);
  if (!matched.length) return { specificity: 0, priority: 999999 };
  const best = matched[0];
  return { specificity: best.specificity || 0, priority: best.priority || 100 };
}

function sortCostCenters(left, right) {
  return (
    (right.matchTier || 0) - (left.matchTier || 0)
    || (right.routingSpecificity || 0) - (left.routingSpecificity || 0)
    || (left.routingPriority || 999999) - (right.routingPriority || 999999)
    || (right.matchScore || 0) - (left.matchScore || 0)
    || (left.baseCostAmount ?? 999999999) - (right.baseCostAmount ?? 999999999)
    || String(left._id || left.id).localeCompare(String(right._id || right.id))
  );
}

function costEstimateAmount(candidate) {
  return candidate?.costEstimate?.totalAmount ?? Number.MAX_SAFE_INTEGER;
}

function facilityRankingKey(candidate) {
  return [
    toId(candidate.vendorId),
    candidate.matchTier || 0,
    candidate.routingSpecificity || 0,
    candidate.routingPriority || 999999,
  ].join(':');
}

function burgerprintsFacilityGroup(candidate) {
  return candidate.costEstimate?.signals?.shippingRateKnown === undefined ? null : facilityRankingKey(candidate);
}

function rankBurgerprintsFacilities(ranked) {
  const positionsByGroup = new Map();
  ranked.forEach((candidate, index) => {
    const group = burgerprintsFacilityGroup(candidate);
    if (group === null) return;
    if (!positionsByGroup.has(group)) positionsByGroup.set(group, []);
    positionsByGroup.get(group).push(index);
  });
  for (const positions of positionsByGroup.values()) {
    if (positions.length < 2) continue;
    const facilities = positions.map((index) => ranked[index]).sort((left, right) => (
      Number(right.costEstimate.signals.shippingRateKnown) - Number(left.costEstimate.signals.shippingRateKnown)
      || costEstimateAmount(left) - costEstimateAmount(right)
      || sortCostCenters(left, right)
    ));
    positions.forEach((position, index) => { ranked[position] = facilities[index]; });
  }
  return ranked;
}

function buildAutoMatch(preview) {
  if (!canPersistVendorSelection(preview)) return null;
  const highConfidenceCandidates = preview.costCenterCandidates
    .filter((candidate) => candidate.confidence === confidenceLevels.HIGH
      && candidate.costEstimate?.signals?.shippingRateKnown !== false);
  const routedCandidates = highConfidenceCandidates
    .filter((candidate) => (candidate.routingSpecificity || 0) > 0);
  const candidates = routedCandidates.length > 0 ? routedCandidates : highConfidenceCandidates;
  const ranked = candidates.slice().sort(routedCandidates.length > 0
    ? sortCostCenters
    : (left, right) => costEstimateAmount(left) - costEstimateAmount(right) || sortCostCenters(left, right));
  const routingWinner = ranked[0];
  const [top] = routedCandidates.length > 0 ? rankBurgerprintsFacilities(ranked) : ranked;
  if (!top) return null;
  const facilityGroup = burgerprintsFacilityGroup(top);
  const tied = candidates.filter((candidate) => {
    const samePrice = costEstimateAmount(candidate) === costEstimateAmount(top);
    const sameScore = (candidate.matchScore || 0) === (top.matchScore || 0);
    if (routedCandidates.length === 0) {
      return samePrice && sameScore && (candidate.matchTier || 0) === (top.matchTier || 0);
    }
    if (facilityGroup !== null && burgerprintsFacilityGroup(candidate) === facilityGroup) {
      return samePrice && sameScore;
    }
    return (candidate.routingSpecificity || 0) === (routingWinner.routingSpecificity || 0)
      && (candidate.routingPriority || 999999) === (routingWinner.routingPriority || 999999)
      && (candidate.matchTier || 0) === (routingWinner.matchTier || 0)
      && (candidate.matchScore || 0) === (routingWinner.matchScore || 0)
      && (candidate.baseCostAmount ?? 999999999) === (routingWinner.baseCostAmount ?? 999999999);
  });
  if (tied.length !== 1) return null;
  return {
    vendorProductId: toId(top.vendorProductId),
    vendorCostCenterId: toId(top),
    confidence: top.confidence,
    score: top.matchScore || 0,
    matchReasons: top.matchReasons || [],
    costEstimate: top.costEstimate || null,
  };
}

function firstNormalizedValue(normalizedInputs = [], role) {
  const input = normalizedInputs.find((entry) => entry.semanticRole === role && entry.value);
  return input ? input.value : null;
}

function compactVendor(value) {
  if (!value) return null;
  return {
    id: toId(value._id || value.id),
    code: value.code || null,
    name: value.name || null,
  };
}

function toSearchCostCenter(costCenter = {}) {
  return {
    id: toId(costCenter._id || costCenter.id),
    vendorProductId: toId(costCenter.vendorProductId),
    code: costCenter.code || null,
    name: costCenter.name || null,
    sku: costCenter.sku || null,
    ...(costCenter.productionLine ? { productionLine: costCenter.productionLine } : {}),
    lngCode: costCenter.lngCode || null,
    vendorSize: costCenter.vendorSize || null,
    vendorColor: costCenter.vendorColor || null,
    standardSize: costCenter.standardSize || null,
    standardColor: costCenter.standardColor || null,
    baseCostAmount: costCenter.baseCostAmount ?? null,
    currency: costCenter.currency || null,
  };
}

function toSearchProduct(product = {}) {
  if (!product) return null;
  return {
    id: toId(product._id || product.id),
    code: product.code || null,
    name: product.name || null,
    productTypeGroupId: toId(product.productTypeGroupId),
  };
}

async function searchVendorCandidatesForOrderItem(orderItemId, query = {}, authContext) {
  const item = await loadOrderItem(orderItemId);
  assertCanAccessShop(item.shopId, MAPPING_READ, authContext);

  const normalizedInputs = query.manualBrowse
    ? []
    : (await mappingRuleService.buildNormalizedInputs({
      context: {
        shopId: item.shopId,
        salesChannelCode: item.salesChannelCode,
        marketplaceCode: item.marketplaceCode,
      },
      customerInputs: await getCustomerInputs(item, authContext),
      internalTemplate: {},
    })).normalizedInputs || [];
  const size = query.size || (!query.manualBrowse
    ? firstNormalizedValue(normalizedInputs, semanticRoles.SIZE)
    : null);
  const color = query.color || (!query.manualBrowse
    ? firstNormalizedValue(normalizedInputs, semanticRoles.COLOR)
    : null);
  const scoringInputs = [
    ...(size ? [{
      semanticRole: semanticRoles.SIZE,
      value: normalizeCostCenterValue(size),
      originalLabel: query.size ? 'Manual size' : null,
      originalValue: size,
      confidence: confidenceLevels.HIGH,
      reason: query.size ? 'MANUAL_SEARCH_FILTER' : 'NORMALIZED_INPUT',
      source: query.size ? 'MANUAL' : 'RULE',
    }] : []),
    ...(color ? [{
      semanticRole: semanticRoles.COLOR,
      value: normalizeCostCenterValue(color),
      originalLabel: query.color ? 'Manual color' : null,
      originalValue: color,
      confidence: confidenceLevels.HIGH,
      reason: query.color ? 'MANUAL_SEARCH_FILTER' : 'NORMALIZED_INPUT',
      source: query.color ? 'MANUAL' : 'RULE',
    }] : []),
  ];

  const [normalizationRules, result] = await Promise.all([
    mappingRuleService.listActiveNormalizationRulesForContext({
      shopId: item.shopId,
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
    }),
    vendorPublic.searchVendorCostCenters({
    localProductionLinesOnly: true,
    q: query.q || undefined,
    vendorId: query.vendorId || undefined,
    vendorProductId: query.vendorProductId || undefined,
    productTypeGroupId: query.productTypeGroupId || undefined,
    size: size || undefined,
    color: color || undefined,
    sku: query.sku || undefined,
    lngCode: query.lngCode || undefined,
    includeDifferentProductType: Boolean(query.includeDifferentProductType),
    includeTotal: query.includeTotal !== false,
    page: query.page || 1,
    limit: query.limit || 20,
  }),
  ]);

  const productResult = query.manualBrowse && query.vendorId
    ? await vendorPublic.listVendorProducts({
      vendorId: query.vendorId,
      status: 'ACTIVE',
      page: 1,
      limit: 100,
    })
    : null;

  const productCostCentersMap = new Map();
  for (const row of result.items || []) {
    const pId = String(row.vendorProduct?._id || row.vendorProduct?.id || row.vendorCostCenter?.vendorProductId || '');
    if (pId) {
      if (!productCostCentersMap.has(pId)) productCostCentersMap.set(pId, []);
      productCostCentersMap.get(pId).push(row.vendorCostCenter || {});
    }
  }

  const terms = termsFromItem(item, scoringInputs, normalizationRules);
  const singleColorProducts = new Set(
    [...productCostCentersMap].filter(([, centers]) => hasAtMostOneProductColor(centers)).map(([id]) => id),
  );
  const rows = (result.items || []).map((row) => {
    const costCenter = row.vendorCostCenter || {};
    const pId = String(row.vendorProduct?._id || row.vendorProduct?.id || costCenter.vendorProductId || '');
    const scored = scoreCostCenter(costCenter, terms, scoringInputs, normalizationRules, singleColorProducts.has(pId));
    return {
      vendor: compactVendor(row.vendor),
      vendorProduct: toSearchProduct(row.vendorProduct),
      vendorCostCenter: toSearchCostCenter(costCenter),
      match: {
        score: scored.score,
        confidence: scored.confidence,
        reasons: scored.matchReasons,
      },
    };
  });

  rows.sort((left, right) => (
    (right.match.score || 0) - (left.match.score || 0)
    || (left.vendorCostCenter.baseCostAmount ?? 999999999) - (right.vendorCostCenter.baseCostAmount ?? 999999999)
    || String(left.vendorCostCenter.id).localeCompare(String(right.vendorCostCenter.id))
  ));

  return {
    orderItemId: toId(item),
    signals: {
      sku: item.sku || null,
      productTypeGroupId: toId(query.productTypeGroupId),
      normalizedSize: size ? normalizeCostCenterValue(size) : null,
      normalizedColor: color ? normalizeCostCenterValue(color) : null,
    },
    items: rows,
    products: (productResult?.items || []).map(toSearchProduct),
    pagination: result.pagination || { total: rows.length, page: query.page || 1, limit: query.limit || 20 },
  };
}

function productTypeCodeFromValue(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function productTypeCodeCandidates(value) {
  const base = productTypeCodeFromValue(value);
  if (!base) return [];
  const candidates = new Set([base]);
  productTypeCodeReplacements.forEach(([from, to]) => {
    candidates.add(base.replace(new RegExp(from, 'g'), to));
  });
  return [...candidates].filter(Boolean);
}

async function resolveSelectedProductTypeGroupId(normalizedInputs = [], fallbackProductTypeGroupId) {
  const selectedProductType = normalizedInputs.find((input) => input.semanticRole === semanticRoles.PRODUCT_TYPE && input.value);
  if (!selectedProductType || typeof catalogPublic.findProductTypeGroupByCode !== 'function') {
    return fallbackProductTypeGroupId;
  }
  for (const groupCode of productTypeCodeCandidates(selectedProductType.value)) {
    const group = await catalogPublic.findProductTypeGroupByCode(groupCode);
    if (group && (group._id || group.id)) return toId(group);
  }
  return fallbackProductTypeGroupId;
}

function productTypeSignals(normalizedInputs = []) {
  return normalizedInputs
    .filter((input) => input.semanticRole === semanticRoles.PRODUCT_TYPE && input.value)
    .flatMap((input) => [String(input.value).trim().toUpperCase(), productTypeCodeFromValue(input.value)])
    .filter(Boolean);
}

function ruleAliases(rule = {}) {
  return [
    ...(rule.productTypeAliases || []),
    rule.platformProductType,
  ].flatMap((value) => [String(value || '').trim().toUpperCase(), productTypeCodeFromValue(value)])
    .filter(Boolean);
}

function skuRuleSpecificity(rule = {}) {
  return (rule.shopId ? 8 : 0)
    + (rule.salesChannelCode ? 4 : 0)
    + (rule.marketplaceCode ? 4 : 0)
    + (rule.countryCode ? 2 : 0);
}

function selectSkuConfigRule(rules = [], normalizedInputs = [], resolvedProductTypeGroupId = null) {
  if (!rules.length) return { rule: null, ambiguous: false, matchedAlias: null };
  if (rules.length === 1) return { rule: rules[0], ambiguous: false, matchedAlias: null };
  const signals = new Set(productTypeSignals(normalizedInputs));
  const resolvedGroupId = toId(resolvedProductTypeGroupId);
  const matches = signals.size ? rules.map((rule) => {
    const matchedAlias = ruleAliases(rule).find((alias) => signals.has(alias));
    const matchedProductTypeGroup = Boolean(resolvedGroupId && toId(rule.productTypeGroupId) === resolvedGroupId);
    return matchedAlias || matchedProductTypeGroup ? { rule, matchedAlias, matchedProductTypeGroup } : null;
  }).filter(Boolean) : rules.map((rule) => ({ rule, matchedAlias: null, matchedProductTypeGroup: false }));
  if (!matches.length) return { rule: null, ambiguous: true, matchedAlias: null };
  const sorted = [...matches].sort((left, right) => (
    Number(right.matchedProductTypeGroup) - Number(left.matchedProductTypeGroup)
    || skuRuleSpecificity(right.rule) - skuRuleSpecificity(left.rule)
    || (left.rule.priority ?? 100) - (right.rule.priority ?? 100)
  ));
  const top = sorted[0];
  const topGroupMatch = top.matchedProductTypeGroup;
  const topSpecificity = skuRuleSpecificity(top.rule);
  const topPriority = top.rule.priority ?? 100;
  const topMatches = sorted.filter((match) => (
    match.matchedProductTypeGroup === topGroupMatch
    && skuRuleSpecificity(match.rule) === topSpecificity
    && (match.rule.priority ?? 100) === topPriority
  ));
  const topTarget = `${toId(top.rule.productTypeGroupId) || ''}:${toId(top.rule.internalTemplateId) || ''}`;
  const targetTied = topMatches.filter((match) => (
    `${toId(match.rule.productTypeGroupId) || ''}:${toId(match.rule.internalTemplateId) || ''}` !== topTarget
  ));
  if (targetTied.length) return { rule: null, ambiguous: true, matchedAlias: null };
  return { rule: top.rule, ambiguous: false, matchedAlias: top.matchedAlias };
}

function mergeSkuParsingConfig(rules = []) {
  const mergeArray = (field) => [...new Set(rules.flatMap((rule) => rule[field] || []).filter(Boolean))];
  return {
    sizeKeys: mergeArray('sizeKeys'),
    colorKeys: mergeArray('colorKeys'),
    productTypeKeys: mergeArray('productTypeKeys'),
    productTypeColorKeys: mergeArray('productTypeColorKeys'),
    productTypeSizeKeys: mergeArray('productTypeSizeKeys'),
    combinationKeys: mergeArray('combinationKeys'),
  };
}

async function buildPreview(orderItemId, authContext, options = {}, preloadedItem) {
  assertValidObjectId(orderItemId, 'orderItemId');
  const item = preloadedItem === undefined ? await orderPublic.findItemById(orderItemId) : preloadedItem;
  if (!item) return emptyPreview(orderItemId);
  assertCanAccessShop(item.shopId, options.createMissingListing ? MAPPING_WRITE : MAPPING_READ, authContext);
  const orderPromise = item.orderId ? orderPublic.findById(item.orderId) : Promise.resolve(null);

  const preview = {
    orderItemId: item._id || item.id,
    orderId: item.orderId,
    ready: false,
    selectedVendorProductId: null,
    selectedVendorCostCenterId: null,
    checks: {
      listing: { ok: false, status: fulfillmentCheckStatuses.MISSING },
      internalTemplate: { ok: false, status: fulfillmentCheckStatuses.MISSING },
      customization: { ok: false, status: fulfillmentCheckStatuses.NOT_CHECKED },
      vendorProducts: { ok: false, count: 0 },
      costCenters: { ok: false, count: 0 },
    },
    blockingReasons: [],
    listing: null,
    internalTemplate: null,
    productTypeGroupId: null,
    skuNormalization: null,
    skuMapping: null,
    normalizedInputs: [],
    customerInputs: {},
    autoMatch: null,
    vendorProductCandidates: [],
    costCenterCandidates: [],
    item,
    order: undefined,
  };

  const [skuNormalizeRules, customizationView, order] = await Promise.all([
    mappingRuleService.listActiveSkuNormalizeRulesForContext({
      shopId: toId(item.shopId),
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
    }),
    getCustomizationView(item, authContext),
    orderPromise,
  ]);
  preview.skuNormalization = applySkuNormalizeRules(
    item.externalData?.originalSku || item.externalData?.skuNormalization?.originalSku || item.sku,
    skuNormalizeRules.filter((rule) => isOrderRuleEffective(rule, order?.orderedAt)),
    { asin: item.asin },
  );
  const catalogSku = applySkuNormalizeRules(
    item.externalData?.originalSku || item.externalData?.skuNormalization?.originalSku || item.sku,
    skuNormalizeRules.filter((rule) => isOrderRuleEffective(rule, order?.orderedAt)
      && !(rule.segmentRole === 'EMPLOYEE' && rule.outputAction === 'REPLACE_SEGMENT')),
  ).canonicalSku;
  const effectiveItem = { ...item, sku: preview.skuNormalization.canonicalSku };

  const parsedSku = parseInternalSku(preview.skuNormalization.canonicalSku);
  const findListingForOrderItem = catalogPublic.findListingForOrderItem || catalogPublic.findListingBySku;
  const listingPromise = (async () => {
    const primary = await findListingForOrderItem({
      shopId: item.shopId,
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      asin: item.asin,
      sku: catalogSku,
      etsyListingId: item.salesChannelCode === 'ETSY' ? item.externalListingId : null,
      fallbackSku: preview.skuNormalization.originalSku,
    });
    if (primary || catalogSku === preview.skuNormalization.originalSku) return primary;
    return findListingForOrderItem({
      shopId: item.shopId,
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      asin: item.asin,
      sku: preview.skuNormalization.originalSku,
      etsyListingId: item.salesChannelCode === 'ETSY' ? item.externalListingId : null,
    });
  })();
  const skuRulesPromise = parsedSku.configCode
    ? mappingRuleService.listActiveSkuConfigRulesForContext({
      shopId: toId(item.shopId),
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      configCode: parsedSku.configCode,
    })
    : Promise.resolve([]);
  let [listing, skuRules] = await Promise.all([listingPromise, skuRulesPromise]);

  if (listing) {
    preview.listing = listing;
    preview.checks.listing = { ok: true, status: fulfillmentCheckStatuses.FOUND };
  }

  let listingProductTypeGroupId = null;
  let listingTemplate = null;
  let normalizedTemplateId = listingTemplate ? toId(listingTemplate) : null;
  const customerInputs = customizationView && customizationView.customerInputs ? customizationView.customerInputs : {};
  preview.customerInputs = customerInputs;
  preview.listingPreviewImageUrl = customizationView?.listingPreviewImageUrl || customerInputs.listingPreviewImageUrl
    || (item.salesChannelCode === 'ETSY' ? item.externalData?.etsy?.listingImageUrl : null) || null;
  const normalized = await mappingRuleService.buildNormalizedInputs({
    context: {
      shopId: toId(item.shopId),
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      productTypeGroupId: listingProductTypeGroupId || null,
    },
    customerInputs,
    internalTemplate: listingTemplate || {},
    parsingConfig: mergeSkuParsingConfig(skuRules),
  });
  preview.normalizedInputs = normalized.normalizedInputs || [];
  (normalized.blockingReasons || []).forEach((reason) => pushBlock(preview, reason));
  const customizationProductTypeGroupId = await resolveSelectedProductTypeGroupId(preview.normalizedInputs, null);
  const selectedSkuRule = selectSkuConfigRule(skuRules, preview.normalizedInputs, customizationProductTypeGroupId);
  const skuRule = selectedSkuRule.rule;
  preview.skuMapping = {
    ...parsedSku,
    ruleId: skuRule ? toId(skuRule) : null,
    productTypeGroupId: skuRule ? toId(skuRule.productTypeGroupId) : null,
    internalTemplateId: skuRule ? toId(skuRule.internalTemplateId) : null,
    matchedAlias: selectedSkuRule.matchedAlias,
    ambiguous: selectedSkuRule.ambiguous,
  };
  if (preview.skuMapping.ambiguous) pushBlock(preview, fulfillmentBlockingReasons.SKU_CONFIG_AMBIGUOUS);

  const skuOrCustomizationProductTypeGroupId = preview.skuMapping.productTypeGroupId
    ? preview.skuMapping.productTypeGroupId
    : customizationProductTypeGroupId;
  let selectedProductTypeGroupId = skuOrCustomizationProductTypeGroupId;

  if (listing && typeof catalogPublic.resolveListingVariant === 'function') {
    const hasSelectedProductType = Boolean(preview.skuMapping.productTypeGroupId)
      || preview.normalizedInputs.some((input) => input.semanticRole === semanticRoles.PRODUCT_TYPE);
    const resolvedListing = await catalogPublic.resolveListingVariant(
      toId(listing),
      hasSelectedProductType ? skuOrCustomizationProductTypeGroupId : null,
      ...(options.backgroundSync ? [{ listing }] : []),
    );
    if (!resolvedListing || !resolvedListing.variant) {
      if (!hasSelectedProductType) {
        preview.order = order;
        pushBlock(preview, fulfillmentBlockingReasons.LISTING_VARIANT_NOT_FOUND);
        return preview;
      }
    }
    if (resolvedListing?.variant) {
      const variant = resolvedListing.variant;
      preview.listingVariantId = toId(variant);
      preview.printMethod = normalizePrintMethod(variant.printMethod || variant.productTypeGroupId?.printMethod);
      selectedProductTypeGroupId = toId(variant.productTypeGroupId);
      listingProductTypeGroupId = toId(variant.productTypeGroupId);
      listingTemplate = variant.internalTemplateId
        ? await catalogPublic.getInternalTemplateById(toId(variant.internalTemplateId))
        : null;
      preview.listing = {
        ...listing,
        productTypeGroupId: variant.productTypeGroupId,
        internalTemplateId: variant.internalTemplateId || null,
        psdTemplateAssetId: variant.psdTemplateAssetId || null,
        previewAssetId: variant.previewAssetId || null,
        printMethod: preview.printMethod || null,
      };
    }
  }
  if (!preview.printMethod && listing?.productTypeGroupId?.printMethod) {
    preview.printMethod = normalizePrintMethod(listing.productTypeGroupId.printMethod);
  }
  preview.productTypeGroupId = selectedProductTypeGroupId;
  preview.order = order;

  if (!selectedProductTypeGroupId) {
    if (!listing && options.createDraftListing) {
      listing = await catalogPublic.findOrCreateDraftListingForOrderItem({
        shopId: item.shopId,
        salesChannelCode: item.salesChannelCode,
        marketplaceCode: item.marketplaceCode,
        asin: item.asin,
        sku: catalogSku,
        etsyListingId: item.salesChannelCode === 'ETSY' ? item.externalListingId : null,
        fallbackSku: preview.skuNormalization.originalSku,
        title: item.title,
        productImageUrl: preview.listingPreviewImageUrl || preview.customerInputs?.listingPreviewImageUrl,
        currency: item.price?.currency || item.currency || null,
      }, authContext);
      if (listing) {
        preview.listing = listing;
        preview.checks.listing = { ok: true, status: fulfillmentCheckStatuses.FOUND };
        const listingId = toId(listing._id || listing.id);
        if (listingId && String(item.listingId || '') !== listingId && typeof orderPublic.updateItemListingId === 'function') {
          await orderPublic.updateItemListingId(orderItemId, listingId);
        }
      }
    }
    pushBlock(preview, listing
      ? fulfillmentBlockingReasons.LISTING_CONFIGURATION_REQUIRED
      : fulfillmentBlockingReasons.LISTING_NOT_FOUND);
    return preview;
  }

  if (!listing && options.createMissingListing && !preview.skuMapping.ambiguous) {
    listing = await catalogPublic.findOrCreateListingForOrderItem({
      shopId: item.shopId,
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      asin: item.asin,
      sku: catalogSku,
      etsyListingId: item.salesChannelCode === 'ETSY' ? item.externalListingId : null,
      fallbackSku: preview.skuNormalization.originalSku,
      title: item.title,
      productImageUrl: preview.listingPreviewImageUrl || preview.customerInputs?.listingPreviewImageUrl,
      currency: item.price?.currency || item.currency || null,
    }, authContext);
    if (listing) {
      preview.listing = listing;
      preview.checks.listing = { ok: true, status: fulfillmentCheckStatuses.FOUND };
      const listingId = toId(listing._id || listing.id);
      if (listingId && String(item.listingId || '') !== listingId && typeof orderPublic.updateItemListingId === 'function') {
        await orderPublic.updateItemListingId(orderItemId, listingId);
      }
    }
  }

  if (options.createMissingListing && listing) {
    const listingId = toId(listing._id || listing.id);
    if (listingId && String(item.listingId || '') !== listingId && typeof orderPublic.updateItemListingId === 'function') {
      await orderPublic.updateItemListingId(orderItemId, listingId);
    }
  }

  const internalTemplate = listingTemplate
    || (preview.skuMapping.internalTemplateId
      ? await catalogPublic.getInternalTemplateById(preview.skuMapping.internalTemplateId)
      : null);
  if (internalTemplate && toId(internalTemplate) !== normalizedTemplateId) {
    const normalizedWithTemplate = await mappingRuleService.buildNormalizedInputs({
      context: {
        shopId: toId(item.shopId),
        salesChannelCode: item.salesChannelCode,
        marketplaceCode: item.marketplaceCode,
        productTypeGroupId: selectedProductTypeGroupId || null,
      },
      customerInputs,
      internalTemplate,
      parsingConfig: mergeSkuParsingConfig(skuRules),
    });
    preview.normalizedInputs = normalizedWithTemplate.normalizedInputs || [];
    (normalizedWithTemplate.blockingReasons || []).forEach((reason) => pushBlock(preview, reason));
    normalizedTemplateId = toId(internalTemplate);
  }
  if (internalTemplate) {
    preview.internalTemplate = internalTemplate;
    preview.checks.internalTemplate = { ok: true, status: fulfillmentCheckStatuses.FOUND };
  }

  const [customization, vendorProducts, normalizationRules] = await Promise.all([
    getCustomizationCheck(item, internalTemplate, customizationView),
    ...(options.manualApply ? [] : [
      vendorPublic.listActiveVendorProductsByProductTypeGroup(selectedProductTypeGroupId),
      mappingRuleService.listActiveNormalizationRulesForContext({
        shopId: toId(item.shopId),
        salesChannelCode: item.salesChannelCode,
        marketplaceCode: item.marketplaceCode,
        productTypeGroupId: selectedProductTypeGroupId || null,
      }),
    ]),
  ]);
  preview.checks.customization = customization;
  if (!customization.ok) pushBlock(preview, fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY);

  if (options.manualApply) {
    // Manual Apply validates the selected vendor product and cost center before saving.
    preview.ready = preview.blockingReasons.length === 0;
    return preview;
  }

  preview.vendorProductCandidates = vendorProducts || [];
  preview.checks.vendorProducts = { ok: preview.vendorProductCandidates.length > 0, count: preview.vendorProductCandidates.length };
  if (preview.vendorProductCandidates.length === 0) pushBlock(preview, fulfillmentBlockingReasons.NO_VENDOR_PRODUCT_CANDIDATE);

  const routingTerms = termsFromItem(effectiveItem, preview.normalizedInputs, normalizationRules);
  const productIds = preview.vendorProductCandidates.map((product) => product._id || product.id).filter(Boolean);
  const loadLightweightCandidates = Boolean(options.lightweightCandidates)
    && typeof vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds === 'function';
  options.timing?.mark('previewContext');
  const [routingRules, costCenterRows] = await Promise.all([
    mappingRuleService.listActiveVendorRoutingRulesForContext({
      shopId: toId(item.shopId),
      salesChannelCode: item.salesChannelCode,
      marketplaceCode: item.marketplaceCode,
      productTypeGroupId: selectedProductTypeGroupId,
      asin: item.asin || null,
      configCode: preview.skuMapping.configCode || null,
      normalizedSize: routingTerms.size || null,
      normalizedColor: routingTerms.color || null,
    }),
    loadLightweightCandidates
      ? vendorPublic.listActiveVendorCostCenterMatchProbesByProductIds(productIds)
      : typeof vendorPublic.listActiveVendorCostCentersByProductIds === 'function'
      ? vendorPublic.listActiveVendorCostCentersByProductIds(productIds)
      : Promise.all(productIds.map((productId) => vendorPublic.listActiveVendorCostCenters(productId))).then((rows) => rows.flat()),
  ]);
  options.timing?.mark('routingAndCandidateRead');
  const costCentersByProductId = costCenterRows.reduce((result, row) => {
    const key = toId(row.vendorProductId);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
    return result;
  }, new Map());
  const costCentersByProduct = await Promise.all(preview.vendorProductCandidates.map(async (product) => {
    const productId = product._id || product.id;
    const route = routingRank(product, routingRules);
    const rows = (costCentersByProductId.get(toId(productId)) || [])
      .filter((row) => supportsPrintMethod(row, preview.printMethod));
    const vendor = product.vendorId || product.vendor;
    const availableRows = vendorPublic.isBurgerprintsVendor(vendor)
      ? await vendorPublic.filterAvailableVendorCostCenters(vendor, rows)
      : rows;
    const singleColorProduct = hasAtMostOneProductColor(rows);
    return availableRows.map((row) => ({
      ...row,
      vendorProductId: row.vendorProductId || productId,
      routingSpecificity: route.specificity,
      routingPriority: route.priority,
      ...(() => {
        const scored = scoreCostCenter(row, routingTerms, preview.normalizedInputs, normalizationRules, singleColorProduct);
        return {
          matchScore: scored.score,
          matchReasons: scored.matchReasons,
          confidence: scored.confidence,
          matchTier: scored.matchTier,
        };
      })(),
      costEstimate: loadLightweightCandidates ? null : buildCostEstimate({
        vendor: product.vendorId || product.vendor || {},
        vendorProduct: product,
        costCenter: typeof vendorPublic.selectCostRate === 'function'
          ? { ...row, ...vendorPublic.selectCostRate(row, preview.order?.orderedAt) }
          : row,
        item: effectiveItem,
        order: preview.order,
        skuMapping: preview.skuMapping,
        customerInputs: preview.customerInputs,
        normalizedInputs: preview.normalizedInputs,
      }),
    }));
  }));
  const scoredCandidates = costCentersByProduct.flat();
  preview.checks.costCenters = { ok: scoredCandidates.length > 0, count: scoredCandidates.length };
  if (loadLightweightCandidates) {
    const compactSummary = options[compactCandidateSummary];
    const productsById = new Map(preview.vendorProductCandidates.map((product) => [toId(product), product]));
    const topCandidate = compactSummary ? scoredCandidates.reduce((best, candidate) => (
      !best || sortCostCenters(candidate, best) < 0 ? candidate : best
    ), null) : null;
    const topProduct = productsById.get(toId(topCandidate?.vendorProductId));
    // A facility in the same ranking group can move ahead of the first candidate after pricing.
    const topFacilityGroup = topCandidate && vendorPublic.isBurgerprintsVendor(topProduct?.vendorId || topProduct?.vendor)
      ? facilityRankingKey(topCandidate) : null;
    const detailedIds = scoredCandidates
      .filter((candidate) => candidate.confidence === confidenceLevels.HIGH
        || candidate === topCandidate
        || (topFacilityGroup && facilityRankingKey(candidate) === topFacilityGroup))
      .map((candidate) => candidate._id || candidate.id)
      .filter(Boolean);
    const detailedRows = detailedIds.length && typeof vendorPublic.listActiveVendorCostCentersByIds === 'function'
      ? await vendorPublic.listActiveVendorCostCentersByIds(detailedIds)
      : [];
    const detailedById = new Map(detailedRows.map((row) => [toId(row), row]));
    if (compactSummary && detailedIds.some((id) => !detailedById.has(toId(id)))) {
      return buildPreview(orderItemId, authContext, { ...options, lightweightCandidates: false }, item);
    }
    preview.costCenterCandidates = scoredCandidates
      .flatMap((candidate) => {
        const costCenter = detailedById.get(toId(candidate));
        if (!costCenter) return compactSummary ? [candidate] : [];
        const vendorProduct = productsById.get(toId(candidate.vendorProductId)) || {};
        return [{
          ...candidate,
          ...costCenter,
          costEstimate: buildCostEstimate({
            vendor: vendorProduct.vendorId || vendorProduct.vendor || {},
            vendorProduct,
            costCenter: typeof vendorPublic.selectCostRate === 'function'
              ? { ...costCenter, ...vendorPublic.selectCostRate(costCenter, preview.order?.orderedAt) }
              : costCenter,
            item: effectiveItem,
            order: preview.order,
            skuMapping: preview.skuMapping,
            customerInputs: preview.customerInputs,
            normalizedInputs: preview.normalizedInputs,
          }),
        }];
      });
  } else {
    preview.costCenterCandidates = scoredCandidates;
  }
  rankBurgerprintsFacilities(preview.costCenterCandidates.sort(sortCostCenters));
  if (scoredCandidates.length === 0) pushBlock(preview, fulfillmentBlockingReasons.NO_VENDOR_COST_CENTER_CANDIDATE);

  preview.ready = preview.blockingReasons.length === 0;
  preview.autoMatch = buildAutoMatch(preview);
  if (preview.ready && !preview.autoMatch && scoredCandidates.length > 0) {
    pushBlock(preview, fulfillmentBlockingReasons.NO_HIGH_CONFIDENCE_VENDOR_CANDIDATE);
    preview.ready = false;
  }
  return preview;
}

async function previewFulfillmentPlan(orderItemId, options = {}, authContext) {
  const compact = options.includeCandidates === false;
  const preview = await buildPreview(orderItemId, authContext, {
    lightweightCandidates: compact,
    [compactCandidateSummary]: compact,
  });
  return toPreviewDto(preview, options);
}

function emptyOrderItemPage(page = 1, limit = 20) {
  return { items: [], pagination: { total: 0, page, limit } };
}

async function listOrderItemsForMapping(query = {}, authContext = {}, permission = MAPPING_READ) {
  const limit = Math.min(Number(query.limit) || RECHECK_BATCH_DEFAULT_LIMIT, RECHECK_BATCH_MAX_LIMIT);
  const page = Math.max(Number(query.page) || 1, 1);
  const itemQuery = {
    shopId: query.shopId,
    salesChannelCode: query.salesChannelCode,
    marketplaceCode: query.marketplaceCode,
    q: query.q,
    status: query.status,
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    page,
    limit,
  };

  if (itemQuery.shopId) {
    assertCanAccessShop(itemQuery.shopId, permission, authContext);
    return orderPublic.listItems(itemQuery);
  }

  if (hasGlobalPermission(authContext, permission)) return orderPublic.listItems(itemQuery);

  const shopIds = getScopedShopIds(authContext, permission);
  if (!shopIds.length) return emptyOrderItemPage(page, limit);
  return orderPublic.listItems({ ...itemQuery, shopIds });
}

function toUnmatchedSample(preview) {
  return {
    id: toId(preview.orderItemId),
    orderItemId: toId(preview.orderItemId),
    externalOrderId: preview.item?.externalOrderId || null,
    sku: preview.item ? preview.item.sku || null : null,
    title: preview.item?.title || null,
    createdAt: preview.item?.createdAt || null,
    blockingReasons: preview.blockingReasons || [],
    skuNormalization: preview.skuNormalization || null,
    skuMapping: preview.skuMapping || null,
    normalizedInputs: preview.normalizedInputs || [],
    recommendedFixTypes: recommendedFixTypes(preview.blockingReasons || []),
    blockedStage: blockedStageFor(preview.blockingReasons || []),
  };
}

function toLightUnmatchedSample(item, plan) {
  const blockingReasons = plan?.blockingReasons || [];
  return {
    id: toId(item._id || item.id),
    orderItemId: toId(item._id || item.id),
    externalOrderId: item.externalOrderId || null,
    sku: item.sku || null,
    title: item.title || null,
    createdAt: item.createdAt || null,
    blockingReasons,
    skuNormalization: null,
    skuMapping: null,
    normalizedInputs: [],
    recommendedFixTypes: recommendedFixTypes(blockingReasons),
    blockedStage: blockedStageFor(blockingReasons),
  };
}

async function listUnmatchedOrderItems(query = {}, authContext = {}) {
  const page = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Number(query.limit) || 20, RECHECK_BATCH_MAX_LIMIT);
  const persistedQuery = { ...query, page, limit };
  if (persistedQuery.shopId) {
    assertCanAccessShop(persistedQuery.shopId, MAPPING_READ, authContext);
  } else if (!hasGlobalPermission(authContext, MAPPING_READ)) {
    persistedQuery.shopIds = getScopedShopIds(authContext, MAPPING_READ);
    if (!persistedQuery.shopIds.length) return { items: [], limit, page, pagination: { limit, page, total: 0 }, total: 0 };
  }
  if (query.stage) persistedQuery.blockers = fulfillmentPipelineStageBlockers[query.stage] || ['__NO_MATCH__'];

  const repositoryStartedAt = performance.now();
  const result = await repository.listUnmatched(persistedQuery);
  const repositoryMs = Math.round(performance.now() - repositoryStartedAt);
  const items = (result.items || []).map((plan) => toLightUnmatchedSample(plan.snapshot?.orderItem || {}, plan));
  const total = result.pagination?.total || 0;

  return {
    items,
    limit,
    page,
    pagination: { limit, page, total },
    total,
    timing: { repositoryMs },
  };
}

async function summarizeMapping(query = {}, authContext = {}) {
  const persistedQuery = { ...query };
  if (persistedQuery.shopId) {
    assertCanAccessShop(persistedQuery.shopId, MAPPING_READ, authContext);
  } else if (!hasGlobalPermission(authContext, MAPPING_READ)) {
    persistedQuery.shopIds = getScopedShopIds(authContext, MAPPING_READ);
    if (!persistedQuery.shopIds.length) {
      return {
        readyPlanCount: 0,
        confirmedPlanCount: 0,
        totalPlanCount: 0,
        blockedSampleCount: 0,
        missingSkuConfigCount: 0,
        missingSemanticRuleCount: 0,
        missingVendorProductCount: 0,
        missingVendorCostCenterCount: 0,
        ambiguousSkuConfigCount: 0,
        byStatus: {},
        bySelectionMode: {},
      };
    }
  }

  const planSummary = await repository.summarize(persistedQuery);
  const blockerCounts = planSummary.byBlockingReason || {};

  return {
    readyPlanCount: planSummary.byStatus?.[fulfillmentPlanStatuses.READY] || 0,
    confirmedPlanCount: planSummary.byStatus?.[fulfillmentPlanStatuses.CONFIRMED] || 0,
    totalPlanCount: planSummary.total || 0,
    blockedSampleCount: planSummary.byStatus?.[fulfillmentPlanStatuses.BLOCKED] || 0,
    missingSkuConfigCount: blockerCounts[fulfillmentBlockingReasons.LISTING_NOT_FOUND] || 0,
    missingSemanticRuleCount: (blockerCounts.TEMPLATE_REQUIRED_INPUT_MISSING || 0)
      + (blockerCounts[fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY] || 0),
    missingVendorProductCount: blockerCounts[fulfillmentBlockingReasons.NO_VENDOR_PRODUCT_CANDIDATE] || 0,
    missingVendorCostCenterCount: blockerCounts[fulfillmentBlockingReasons.NO_VENDOR_COST_CENTER_CANDIDATE] || 0,
    ambiguousSkuConfigCount: blockerCounts[fulfillmentBlockingReasons.SKU_CONFIG_AMBIGUOUS] || 0,
    stageCounts: {
      SKU_CLEANUP: 0,
      PRODUCT_MAPPING: planSummary.byStage?.PRODUCT_MAPPING || 0,
      INPUT_SEMANTICS: planSummary.byStage?.INPUT_SEMANTICS || 0,
      VALUE_ALIASES: planSummary.byStage?.VALUE_ALIASES || 0,
      VENDOR_ROUTING: planSummary.byStage?.VENDOR_ROUTING || 0,
    },
    byStatus: planSummary.byStatus || {},
    bySelectionMode: planSummary.bySelectionMode || {},
  };
}

function assertSelectionPayload(payload = {}) {
  if (!payload.vendorProductId) throw validationError('vendorProductId is required', { field: 'vendorProductId' });
  if (!payload.vendorCostCenterId) throw validationError('vendorCostCenterId is required', { field: 'vendorCostCenterId' });
  assertValidObjectId(payload.vendorProductId, 'vendorProductId');
  assertValidObjectId(payload.vendorCostCenterId, 'vendorCostCenterId');
}

function snapshotFrom({
  preview, vendorProduct, costCenter, vendor,
}) {
  const vendorProductSnapshotSource = vendorProduct ? {
    ...vendorProduct,
    vendor: vendor || vendorProduct.vendor || vendorProduct.vendorId || null,
  } : null;
  const costCenterSnapshotSource = costCenter ? {
    ...costCenter,
    vendor: vendor || costCenter.vendor || costCenter.vendorId || null,
  } : null;
  return {
    orderItem: {
      id: toId(preview.item),
      externalOrderId: preview.item.externalOrderId || null,
      externalItemId: preview.item.externalItemId || null,
      sku: preview.item.sku || null,
      title: preview.item.title || null,
      quantity: preview.item.quantity || null,
    },
    listing: preview.listing
      ? { ...compactListing(preview.listing), printMethod: preview.printMethod || null }
      : null,
    internalTemplate: compactTemplate(preview.internalTemplate),
    vendor: compactVendor(vendor),
    vendorProduct: compactVendorProduct(vendorProductSnapshotSource),
    vendorCostCenter: compactCostCenter(costCenterSnapshotSource),
    costEstimate: buildCostEstimate({
      vendor,
      vendorProduct,
    costCenter: typeof vendorPublic.selectCostRate === 'function'
      ? { ...costCenter, ...vendorPublic.selectCostRate(costCenter, preview.order?.orderedAt) }
      : costCenter,
      item: preview.item,
      order: preview.order,
      skuMapping: preview.skuMapping,
      customerInputs: preview.customerInputs,
      normalizedInputs: preview.normalizedInputs,
    }),
  };
}

async function triggerProductionTaskForReadyPlan(orderItemId, plan, authContext, strict = false) {
  const startedAt = Date.now();
  try {
    // ponytail: inline trigger is enough for V1; move to a queue if this becomes slow or needs retries.
    const productionPublic = require('../../production/public');
    if (typeof productionPublic.createOrRecheckTaskForOrderItem === 'function') {
      await productionPublic.createOrRecheckTaskForOrderItem(orderItemId, {
        ...(authContext || {}),
        system: true,
        source: 'MAPPING',
      });
    }
  } catch (error) {
    if (strict) throw error;
    logger.warn('Auto production task trigger skipped', {
      orderItemId,
      fulfillmentPlanId: toId(plan),
      error,
    });
  } finally {
    logger.info('Auto production task trigger completed', {
      orderItemId,
      fulfillmentPlanId: toId(plan),
      durationMs: Date.now() - startedAt,
    });
  }
}

async function applyFulfillmentSideEffects({ orderItemId, orderId, markReady = false, triggerProduction = false, authContext = {}, deferOrderRefresh = false, financeItemIds, strict = false }) {
  if (!deferOrderRefresh) await Promise.all([
    orderPublic.updateCostCenterStatusForOrder(orderId),
    orderPublic.updatePsdStatusForOrder(orderId),
  ]);
  if (markReady) {
    await markFulfillmentReadyAfterPlan(orderItemId, { strict, allowBlockedReadiness: Boolean(financeItemIds?.length) });
  }
  if (triggerProduction) {
    await triggerProductionTaskForReadyPlan(orderItemId, {}, authContext, strict);
  }
}

async function scheduleFulfillmentSideEffects(orderItemId, orderId, { markReady = false, triggerProduction = false, deferOrderRefresh = false, financeItemIds }, authContext) {
  const payload = {
    orderItemId, orderId, markReady, triggerProduction, deferOrderRefresh, authContext: authContext || {},
    ...(financeItemIds && { financeItemIds }),
  };
  const result = await fulfillmentSideEffectQueue.enqueueFulfillmentSideEffects(payload);
  if (!result.queued && !result.durable) await applyFulfillmentSideEffects(payload);
}

async function markFulfillmentReadyAfterPlan(orderItemId, { strict = false, allowBlockedReadiness = false } = {}) {
  try {
    const item = await orderPublic.findItemById(orderItemId);
    if (['NEED_PRODUCTION', 'IN_PRODUCTION', 'QC_REJECTED', 'READY_TO_SEND_VENDOR',
      'SENT_TO_VENDOR', 'TRACKING_PENDING', 'SHIPPED', 'CANCELLED', 'REFUNDED', 'FAILED'].includes(item?.status)) {
      return false;
    }
    await orderPublic.markFulfillmentReady(orderItemId);
    return true;
  } catch (error) {
    const readinessBlocked = error.code === errorCodes.CONFLICT_ERROR && error.details?.ready === false;
    if (strict && !(allowBlockedReadiness && readinessBlocked)) throw error;
    logger.warn('Auto fulfillment-ready skipped after mapping', { orderItemId, error });
    return false;
  }
}

async function prepareProductionForManualOverride(orderItemId, authContext) {
  const productionPublic = require('../../production/public');
  if (typeof productionPublic.prepareForMappingOverride !== 'function') return null;
  return productionPublic.prepareForMappingOverride(orderItemId, {
    ...(authContext || {}),
    system: true,
    source: 'MAPPING_OVERRIDE',
  });
}

async function restartProductionForVendorChange(orderItemId, authContext) {
  const productionPublic = require('../../production/public');
  if (typeof productionPublic.restartForVendorChange !== 'function') return null;
  return productionPublic.restartForVendorChange(orderItemId, {
    ...(authContext || {}),
    system: true,
    source: 'MAPPING_OVERRIDE',
  }, { includeDisplayDetails: false });
}

async function saveManualSelectionForBackgroundSync(planFields, timeline, {
  markReady, restartProduction, authContext, listing, timing,
}) {
  const { orderId, orderItemId } = planFields;
  if (restartProduction) await prepareProductionForManualOverride(orderItemId, authContext);
  timing.mark('productionGuard');

  const session = await mongoose.startSession();
  let saved;
  try {
    saved = await session.withTransaction(async () => {
      timing.mark('transactionStart');
      const options = { session };
      const plan = await repository.upsertByOrderItem(orderItemId, planFields, options);
      timing.mark('planWrite');
      const updatedPlans = await applyOrderCostEstimates(orderId, options, plan, listing);
      timing.mark('costAllocation');
      if (!updatedPlans.has(String(orderItemId))) await syncWorkbenchFulfillmentPlan(plan, options, listing);
      timing.mark('workbench');
      const request = await sideEffectRequests.request({
        orderId, orderItemId, markReady, restartProduction, manualApply: true,
        authContext: { system: true, accountId: authContext?.accountId || null, source: 'MAPPING' },
        triggerProduction: true, financeItemIds: [...new Set([String(orderItemId), ...updatedPlans.keys()])],
      }, options);
      timing.mark('syncRequest');
      await orderPublic.appendTimeline(timeline, options);
      timing.mark('timeline');
      return { plan: updatedPlans.get(String(orderItemId)) || plan, request };
    });
    timing.mark('transactionCommit');
  } finally {
    await session.endSession();
  }
  void fulfillmentSideEffectQueue.signalOrder(saved.request).catch((error) => {
    logger.warn('mapping_manual_selection_sync_signal_failed', { orderId, error });
  });
  return { ...toFulfillmentPlanDto(saved.plan), backgroundSyncPending: true };
}

async function persistReadyPlan(orderItemId, payload = {}, authContext, selectionMode, options = {}) {
  const timing = operationTimings('mapping_selection_timing');
  assertSelectionPayload(payload);
  const loadSelectedCatalog = () => Promise.all([
    vendorPublic.getVendorProductById(payload.vendorProductId),
    vendorPublic.listActiveVendorCostCentersByIds([payload.vendorCostCenterId]),
  ]);
  let item = options.preloadedItem;
  if (item === undefined && options.manualApply && options.waitForSideEffects && !options.preview) {
    assertValidObjectId(orderItemId, 'orderItemId');
    item = await orderPublic.findItemById(orderItemId);
    if (item) assertCanAccessShop(item.shopId, MAPPING_WRITE, authContext);
  }
  const [preview, persistedSelection, pendingSync] = await Promise.all([
    options.preview || buildPreview(orderItemId, authContext, { ...options, timing }, item),
    item ? Promise.all([repository.findByOrderItem(orderItemId), loadSelectedCatalog()]) : null,
    options.backgroundSync && item ? sideEffectRequests.hasManualRequest(item.orderId) : false,
  ]);
  timing.mark('finishPreview');
  if (pendingSync) throw conflict('The previous vendor selection is still synchronizing');
  if (!preview.item) {
    throw conflict('Fulfillment plan is blocked', toPreviewDto(preview, { includeCandidates: false }));
  }
  assertCanAccessShop(preview.item.shopId, MAPPING_WRITE, authContext);

  const existingPlan = persistedSelection ? persistedSelection[0] : await repository.findByOrderItem(orderItemId);
  timing.mark('existingPlan');
  let needsProductionOverride = false;
  const isRematchRecovery = (existingPlan?.blockingReasons || []).includes('VENDOR_REMATCH_REQUIRED');
  if (existingPlan && [fulfillmentPlanStatuses.READY, fulfillmentPlanStatuses.CONFIRMED].includes(existingPlan.status)) {
    const sameSelection = idEquals(existingPlan.vendorProductId, payload.vendorProductId)
      && idEquals(existingPlan.vendorCostCenterId, payload.vendorCostCenterId);
    if (sameSelection && existingPlan.status === fulfillmentPlanStatuses.CONFIRMED && !options.recheck) return toFulfillmentPlanDto(existingPlan);
    const canManualOverrideReady = existingPlan.status === fulfillmentPlanStatuses.READY
      && selectionMode === fulfillmentPlanSelectionModes.MANUAL;
    if (!sameSelection && !canManualOverrideReady) {
      throw conflict('Plan already resolved', { blockingReasons: [fulfillmentBlockingReasons.PLAN_ALREADY_RESOLVED] });
    }
    needsProductionOverride = !sameSelection && canManualOverrideReady;
  }
  if (!needsProductionOverride && isRematchRecovery) {
    needsProductionOverride = true;
  }
  const deferManualApply = options.manualApply && !options.waitForSideEffects && !options.deferSideEffects && !needsProductionOverride
    && config.redis.enabled && config.backgroundJobsEnabled;

  const [vendorProduct, [costCenter]] = persistedSelection?.[1] || await loadSelectedCatalog();
  if (!vendorProduct) {
    throw conflict('Selected vendor product is invalid', { blockingReasons: [fulfillmentBlockingReasons.SELECTED_VENDOR_PRODUCT_INVALID] });
  }
  const vendor = vendorProduct.vendorId?.status === 'ACTIVE'
    ? vendorProduct.vendorId
    : await vendorPublic.getVendorById(toId(vendorProduct.vendorId));
  if (!vendor) {
    throw conflict('Selected vendor product is invalid', { blockingReasons: [fulfillmentBlockingReasons.SELECTED_VENDOR_PRODUCT_INVALID] });
  }
  const previewProductTypeGroupId = preview.productTypeGroupId || preview.listing?.productTypeGroupId || null;
  const manualOverrideProductType = selectionMode === fulfillmentPlanSelectionModes.MANUAL
    && previewProductTypeGroupId
    && !idEquals(vendorProduct.productTypeGroupId, previewProductTypeGroupId);
  if (previewProductTypeGroupId && !idEquals(vendorProduct.productTypeGroupId, previewProductTypeGroupId) && !manualOverrideProductType) {
    throw conflict('Selected vendor product is invalid', {
      blockingReasons: [fulfillmentBlockingReasons.SELECTED_VENDOR_PRODUCT_INVALID],
      vendorProductId: payload.vendorProductId,
      expectedProductTypeGroupId: previewProductTypeGroupId,
      actualProductTypeGroupId: toId(vendorProduct.productTypeGroupId),
    });
  }

  timing.mark('vendor');
  if (!idEquals(costCenter, payload.vendorCostCenterId)) {
    throw conflict('Selected vendor cost center is invalid', { blockingReasons: [fulfillmentBlockingReasons.SELECTED_VENDOR_COST_CENTER_INVALID] });
  }
  if (!idEquals(costCenter.vendorProductId, payload.vendorProductId) || !idEquals(costCenter.vendorId, vendorProduct.vendorId)) {
    throw conflict('Selected vendor cost center is invalid', { blockingReasons: [fulfillmentBlockingReasons.SELECTED_VENDOR_COST_CENTER_INVALID] });
  }
  if (vendorPublic.isBurgerprintsVendor(vendor)
      && !(await vendorPublic.filterAvailableVendorCostCenters(vendor, [costCenter])).length) {
    throw conflict('BurgerPrints SKU is out of stock', { sku: costCenter.sku });
  }

  timing.mark('selectedRateAndStock');
  if (options.manualApply) {
    preview.checks.vendorProducts = { ok: true, count: 1 };
    preview.checks.costCenters = { ok: true, count: 1 };
  }
  const manualOverride = canPersistManualOverride(preview, selectionMode);
  if (!canPersistVendorSelection(preview) && !manualOverride) {
    throw conflict('Fulfillment plan is blocked', toPreviewDto(preview, { includeCandidates: false }));
  }

  if (needsProductionOverride && !options.backgroundSync) {
    await prepareProductionForManualOverride(orderItemId, authContext);
  }

  const resolvedAt = new Date();
  const persistedProductTypeGroupId = manualOverrideProductType
    ? vendorProduct.productTypeGroupId
    : (previewProductTypeGroupId || vendorProduct.productTypeGroupId);
  const snapshotPreview = manualOverrideProductType
    ? { ...preview, productTypeGroupId: persistedProductTypeGroupId }
    : preview;
  const planFields = {
    orderId: preview.item.orderId,
    orderItemId,
    shopId: preview.item.shopId,
    salesChannelCode: preview.item.salesChannelCode,
    marketplaceCode: preview.item.marketplaceCode,
    listingId: preview.listing ? (preview.listing._id || preview.listing.id) : null,
    listingVariantId: preview.listingVariantId || null,
    internalTemplateId: preview.internalTemplate ? (preview.internalTemplate._id || preview.internalTemplate.id) : null,
    productTypeGroupId: persistedProductTypeGroupId,
    vendorProductId: payload.vendorProductId,
    vendorCostCenterId: payload.vendorCostCenterId,
    status: existingPlan?.status === fulfillmentPlanStatuses.CONFIRMED
      ? fulfillmentPlanStatuses.CONFIRMED
      : fulfillmentPlanStatuses.READY,
    selectionMode,
    blockingReasons: preview.ready ? [] : preview.blockingReasons,
    checks: preview.checks,
    snapshot: snapshotFrom({
      preview: snapshotPreview, vendorProduct, costCenter, vendor,
    }),
    resolvedBy: authContext && authContext.accountId ? authContext.accountId : null,
    resolvedAt,
  };
  const timeline = {
    orderId: preview.item.orderId,
    orderItemId,
    shopId: preview.item.shopId,
    salesChannelCode: preview.item.salesChannelCode,
    marketplaceCode: preview.item.marketplaceCode,
    eventType: selectionMode === fulfillmentPlanSelectionModes.MANUAL
      ? fulfillmentTimelineEvents.MANUAL_VENDOR_MATCHED
      : fulfillmentTimelineEvents.PLAN_READY,
    source: fulfillmentTimelineSources.MAPPING,
    actorId: authContext && authContext.accountId ? authContext.accountId : null,
    message: selectionMode === fulfillmentPlanSelectionModes.MANUAL ? 'Manual vendor matched' : null,
    metadata: selectionMode === fulfillmentPlanSelectionModes.MANUAL ? {
      selectionMode,
      vendorId: toId(vendor),
      vendorName: vendor.name || null,
      vendorProductId: toId(vendorProduct),
      vendorProductName: vendorProduct.name || null,
      vendorCostCenterId: toId(costCenter),
      vendorCostCenterCode: costCenter.code || null,
      baseCostAmount: costCenter.baseCostAmount ?? null,
      currency: costCenter.currency || null,
    } : {},
  };
  const customizationBlocked = preview.blockingReasons.includes(fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY);
  const markReady = preview.ready || (manualOverride && !customizationBlocked);
  if (options.backgroundSync) {
    const result = await saveManualSelectionForBackgroundSync(planFields, timeline, {
      markReady, restartProduction: needsProductionOverride, authContext, listing: preview.listing, timing,
    });
    timing.finish({ orderItemId, selectionMode });
    return result;
  }

  const plan = await repository.upsertByOrderItem(orderItemId, planFields);

  timing.mark('planWrite');
  await syncWorkbenchFulfillmentPlan(plan);
  timing.mark('workbench');
  const updatedPlans = await applyOrderCostEstimates(preview.item.orderId);
  timing.mark('costAllocation');
  const affectedItems = [...new Set([String(orderItemId), ...updatedPlans.keys()])];
  if (!deferManualApply) {
    const financePublic = require('../../finance/public');
    for (const affectedItemId of affectedItems) {
      if (!options.waitForSideEffects && config.finance?.durableRecalculationEnabled && config.redis.enabled) {
        const request = await financePublic.requestSnapshotRecalculation({
          orderItemId: affectedItemId, reason: 'FULFILLMENT_PLAN_UPDATED',
        });
        if (request.persisted) continue;
      }
      await financePublic.recalculateOrderItem(affectedItemId, { system: true, source: 'MAPPING' });
    }
  }

  timing.mark('finance');
  if (needsProductionOverride) {
    await restartProductionForVendorChange(orderItemId, authContext);
  }


  await orderPublic.appendTimeline(timeline);

  timing.mark('restartAndTimeline');

  if (!options.deferSideEffects) {
    const durableSideEffects = deferManualApply || config.mapping?.durableSideEffectsEnabled;
    const refreshBeforeQueue = options.waitForSideEffects || !durableSideEffects;
    let orderStatusError;
    if (refreshBeforeQueue || options.manualApply) {
      try {
        await orderPublic.refreshFulfillmentStatusesForOrder(preview.item.orderId);
      } catch (error) {
        if (refreshBeforeQueue) throw error;
        // Keep the durable handoff scheduled so it can reconcile the saved plan.
        orderStatusError = error;
      }
    }
    if (refreshBeforeQueue) {
      if (!options.manualApply) {
        await Promise.all([
          orderPublic.updateCostCenterStatusForOrder(preview.item.orderId),
          orderPublic.updatePsdStatusForOrder(preview.item.orderId),
        ]);
      }
      if (selectionMode === fulfillmentPlanSelectionModes.MANUAL && markReady) {
        await markFulfillmentReadyAfterPlan(orderItemId, {
          strict: options.waitForSideEffects,
          allowBlockedReadiness: options.waitForSideEffects,
        });
      }
    }
    if (options.waitForSideEffects) {
      // A rematch already restarted Production above. First-time selection still needs a task.
      if (!needsProductionOverride) await triggerProductionTaskForReadyPlan(orderItemId, plan, authContext, true);
    } else {
      await scheduleFulfillmentSideEffects(
        orderItemId,
        preview.item.orderId,
        {
          markReady: (!refreshBeforeQueue || selectionMode !== fulfillmentPlanSelectionModes.MANUAL) && markReady,
          triggerProduction: true,
          deferOrderRefresh: Boolean(options.manualApply && refreshBeforeQueue),
          financeItemIds: deferManualApply ? affectedItems : undefined,
        },
        authContext,
      );
      if (orderStatusError) throw orderStatusError;
    }
  }

  timing.mark('sideEffects');
  timing.finish({ orderItemId, selectionMode });
  return toFulfillmentPlanDto(updatedPlans.get(String(orderItemId)) || plan);
}

async function selectFulfillmentPlan(orderItemId, payload = {}, authContext, { waitForSideEffects = false, backgroundSync = false } = {}) {
  const run = (preloadedItem) => persistReadyPlan(orderItemId, payload, authContext, fulfillmentPlanSelectionModes.MANUAL, {
    manualApply: true, waitForSideEffects, backgroundSync, preloadedItem,
  });
  if (!backgroundSync && !config.mapping.manualApplyJobsEnabled) return run();

  const item = await loadOrderItem(orderItemId);
  assertCanAccessShop(item.shopId, MAPPING_WRITE, authContext);
  const result = await withDistributedLock(`manual-vendor-selection:${item.orderId}`, async () => {
    if (!backgroundSync && await sideEffectRequests.hasManualRequest(item.orderId)) {
      throw conflict('The previous vendor selection is still synchronizing');
    }
    return run(backgroundSync ? item : undefined);
  });
  if (!result) throw conflict('Vendor selection cannot be saved while the order is being submitted');
  return result;
}

async function resolveFulfillmentPlan(orderItemId, options = {}, authContext) {
  const resolveOptions = { ...options, createMissingListing: true, manualApply: false };
  const preview = await buildPreview(orderItemId, authContext, resolveOptions);
  if (!preview.item) return toPreviewDto(preview, { includeCandidates: false });
  assertCanAccessShop(preview.item.shopId, MAPPING_WRITE, authContext);
  const existingPlan = await repository.findByOrderItem(orderItemId);
  if (isReadyPlan(existingPlan)
    && existingPlan.selectionMode === fulfillmentPlanSelectionModes.MANUAL) {
    return persistReadyPlan(orderItemId, {
      vendorProductId: existingPlan.vendorProductId,
      vendorCostCenterId: existingPlan.vendorCostCenterId,
    }, authContext, fulfillmentPlanSelectionModes.MANUAL, { ...resolveOptions, recheck: true, preview });
  }
  if (!canPersistVendorSelection(preview) || !preview.autoMatch) {
    // Rechecking can link a real listing even when vendor routing is still blocked.
    // Keep the order-level setup badges in sync with that newly resolved listing.
    const plan = await repository.upsertByOrderItem(orderItemId, {
      orderId: preview.item.orderId,
      orderItemId,
      shopId: preview.item.shopId,
      salesChannelCode: preview.item.salesChannelCode,
      marketplaceCode: preview.item.marketplaceCode,
      listingId: preview.listing ? (preview.listing._id || preview.listing.id) : null,
      listingVariantId: preview.listingVariantId || null,
      internalTemplateId: preview.internalTemplate ? (preview.internalTemplate._id || preview.internalTemplate.id) : null,
      productTypeGroupId: preview.productTypeGroupId || preview.listing?.productTypeGroupId || null,
      vendorProductId: null,
      vendorCostCenterId: null,
      status: fulfillmentPlanStatuses.BLOCKED,
      selectionMode: null,
      blockingReasons: preview.blockingReasons,
      checks: preview.checks,
      snapshot: {
        orderItem: {
          id: toId(preview.item),
          externalOrderId: preview.item.externalOrderId || null,
          externalItemId: preview.item.externalItemId || null,
          sku: preview.item.sku || null,
          title: preview.item.title || null,
          quantity: preview.item.quantity || null,
        },
        listing: compactListing(preview.listing),
        internalTemplate: compactTemplate(preview.internalTemplate),
        vendorProduct: null,
        vendorCostCenter: null,
        costEstimate: null,
      },
      resolvedBy: null,
      resolvedAt: null,
    });
    await syncWorkbenchFulfillmentPlan(plan);
    if (!options.deferSideEffects) {
      if (!config.mapping?.durableSideEffectsEnabled && typeof orderPublic.refreshFulfillmentStatusesForOrder === 'function') {
        await orderPublic.refreshFulfillmentStatusesForOrder(preview.item.orderId);
      }
      if (!config.mapping?.durableSideEffectsEnabled && typeof orderPublic.updateCostCenterStatusForOrder === 'function') {
        await Promise.all([
          orderPublic.updateCostCenterStatusForOrder(preview.item.orderId),
          orderPublic.updatePsdStatusForOrder(preview.item.orderId),
        ]);
      }
      await scheduleFulfillmentSideEffects(orderItemId, preview.item.orderId, {}, authContext);
    }
    if (
      existingPlan?.status !== fulfillmentPlanStatuses.BLOCKED
      || JSON.stringify(existingPlan.blockingReasons || []) !== JSON.stringify(preview.blockingReasons || [])
    ) {
      await orderPublic.appendTimeline({
        orderId: preview.item.orderId,
        orderItemId,
        shopId: preview.item.shopId,
        salesChannelCode: preview.item.salesChannelCode,
        marketplaceCode: preview.item.marketplaceCode,
        eventType: fulfillmentTimelineEvents.PLAN_BLOCKED,
        source: fulfillmentTimelineSources.MAPPING,
        actorId: authContext && authContext.accountId ? authContext.accountId : null,
        metadata: { blockers: preview.blockingReasons || [] },
      });
    }
    return toFulfillmentPlanDto(plan);
  }
  if (isReadyPlan(existingPlan)
    && existingPlan.selectionMode === fulfillmentPlanSelectionModes.AUTO
    && idEquals(existingPlan.vendorProductId, preview.autoMatch.vendorProductId)
    && idEquals(existingPlan.vendorCostCenterId, preview.autoMatch.vendorCostCenterId)
    && !options.recheck) {
    if (!options.deferSideEffects) {
      await scheduleFulfillmentSideEffects(orderItemId, preview.item.orderId, { triggerProduction: true }, authContext);
    }
    return toFulfillmentPlanDto(existingPlan);
  }
  return persistReadyPlan(orderItemId, {
    vendorProductId: preview.autoMatch.vendorProductId,
    vendorCostCenterId: preview.autoMatch.vendorCostCenterId,
  }, authContext, fulfillmentPlanSelectionModes.AUTO, { ...resolveOptions, preview });
}

async function recheckFulfillmentPlan(orderItemId, options = {}, authContext) {
  const plan = await resolveFulfillmentPlan(orderItemId, {
    ...options,
    recheck: true,
    lightweightCandidates: true,
  }, authContext);
  if (plan?.orderId) {
    await orderPublic.appendTimeline({
      orderId: plan.orderId,
      orderItemId,
      shopId: plan.shopId,
      salesChannelCode: plan.salesChannelCode,
      marketplaceCode: plan.marketplaceCode,
      eventType: fulfillmentTimelineEvents.PLAN_RECHECKED,
      source: fulfillmentTimelineSources.MAPPING,
      actorId: authContext?.accountId || null,
      metadata: {
        status: plan.status || null,
        selectionMode: plan.selectionMode || null,
        blockers: plan.blockingReasons || [],
      },
    });
  }
  if (options.refreshOrderStatus && plan?.orderId) {
    if (typeof orderPublic.refreshFulfillmentStatusesForOrder === 'function') {
      await orderPublic.refreshFulfillmentStatusesForOrder(plan.orderId);
    } else {
      await Promise.all([
        orderPublic.updateCostCenterStatusForOrder(plan.orderId),
        orderPublic.updatePsdStatusForOrder(plan.orderId),
      ]);
    }
  }
  return plan;
}

async function recheckBlockedFulfillmentPlansForListingVariant(listingId, productTypeGroupId, authContext = {}) {
  assertValidObjectId(listingId, 'listingId');
  assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  const plans = typeof repository.listPsdRefreshTargetsByListingAndProductType === 'function'
    ? await repository.listPsdRefreshTargetsByListingAndProductType(listingId, productTypeGroupId)
    : await repository.listBlockedByListingAndProductType(listingId, productTypeGroupId);
  const result = { checked: plans.length, resolved: 0, blocked: 0 };
  for (const plan of plans) {
    const rechecked = await recheckFulfillmentPlan(toId(plan.orderItemId), {}, authContext);
    if (rechecked.status === fulfillmentPlanStatuses.READY) result.resolved += 1;
    else result.blocked += 1;
  }
  return result;
}

async function recheckUnmatchedFulfillmentPlans(query = {}, authContext = {}) {
  const limit = Math.min(Number(query.limit) || RECHECK_BATCH_DEFAULT_LIMIT, RECHECK_BATCH_MAX_LIMIT);
  const page = await listOrderItemsForMapping({ ...query, limit }, authContext, MAPPING_WRITE);
  const result = {
    checked: 0,
    resolved: 0,
    blocked: 0,
    skippedExisting: 0,
    items: [],
  };
  const touchedOrderIds = new Set();

  for (const item of page.items || []) {
    const orderItemId = toId(item);
    result.checked += 1;
    const existing = await repository.findByOrderItem(orderItemId);
    if (isReadyPlan(existing)) {
      // A saved match does not prove the production handoff completed.
      await scheduleFulfillmentSideEffects(orderItemId, toId(item.orderId) || toId(existing.orderId), {
        triggerProduction: true,
        deferOrderRefresh: true,
      }, authContext);
      result.skippedExisting += 1;
      result.items.push({
        orderItemId,
        status: 'SKIPPED_EXISTING',
        fulfillmentPlanId: toId(existing),
      });
      continue;
    }

    const resolved = await recheckFulfillmentPlan(orderItemId, { deferSideEffects: true }, authContext);
    const touchedOrderId = toId(item.orderId) || toId(resolved?.orderId);
    if (touchedOrderId) touchedOrderIds.add(touchedOrderId);
    if (resolved && resolved.status === fulfillmentPlanStatuses.READY) {
      await scheduleFulfillmentSideEffects(orderItemId, touchedOrderId, {
        markReady: !(resolved.blockingReasons || []).includes(fulfillmentBlockingReasons.CUSTOMIZATION_NOT_READY),
        triggerProduction: true,
        deferOrderRefresh: true,
      }, authContext);
      result.resolved += 1;
      result.items.push({
        orderItemId,
        status: 'RESOLVED',
        fulfillmentPlanId: toId(resolved),
      });
      continue;
    }

    const blockingReasons = resolved.blockingReasons || [];
    result.blocked += 1;
    result.items.push({
      orderItemId,
      status: 'BLOCKED',
      blockingReasons,
      recommendedFixTypes: recommendedFixTypes(blockingReasons),
    });
  }

  for (const orderId of touchedOrderIds) {
    await orderPublic.updateCostCenterStatusForOrder(orderId);
    await orderPublic.updatePsdStatusForOrder(orderId);
  }

  return result;
}

async function getFulfillmentPlanForOrderItem(orderItemId, authContext) {
  const item = await loadOrderItem(orderItemId);
  assertCanAccessShop(item.shopId, MAPPING_READ, authContext);
  return toFulfillmentPlanDto(await repository.findActiveByOrderItem(orderItemId));
}

async function resetFulfillmentPlanForVendorRematch(orderItemId, authContext = {}) {
  const item = await loadOrderItem(orderItemId);
  await assertCanAccessShop(item.shopId, MAPPING_WRITE, authContext);
  const existing = await repository.findByOrderItem(orderItemId);
  if (!existing) throw notFound('Fulfillment plan not found');
  const plan = await repository.upsertByOrderItem(orderItemId, {
    ...existing,
    status: fulfillmentPlanStatuses.BLOCKED,
    selectionMode: null,
    vendorProductId: null,
    vendorCostCenterId: null,
    resolvedBy: null,
    resolvedAt: null,
    blockingReasons: ['VENDOR_REMATCH_REQUIRED'],
    snapshot: { ...existing.snapshot, vendor: null, vendorProduct: null, vendorCostCenter: null, costEstimate: null },
  });
  await syncWorkbenchFulfillmentPlan(plan);
  if (typeof orderPublic.refreshFulfillmentStatusesForOrder === 'function') {
    await orderPublic.refreshFulfillmentStatusesForOrder(plan.orderId);
  } else if (typeof orderPublic.updateCostCenterStatusForOrder === 'function') {
    await Promise.all([
      orderPublic.updateCostCenterStatusForOrder(plan.orderId),
      orderPublic.updatePsdStatusForOrder(plan.orderId),
    ]);
  }
  return toFulfillmentPlanDto(plan);
}

async function searchManualVendors(query = {}) {
  return vendorPublic.searchActiveVendors(query);
}

async function searchManualVendorProducts(query = {}) {
  return vendorPublic.listVendorProducts({
    q: query.q, page: query.page || 1, limit: query.limit || 20,
    status: 'ACTIVE', activeVendorsOnly: true, hasActiveCostCenters: true,
  });
}

async function listManualVendorProducts(vendorId, { productTypeGroupId } = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  if (productTypeGroupId) assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  return vendorPublic.listActiveVendorProductsByVendor(vendorId, { productTypeGroupId });
}

async function getManualVendorProductOptions(vendorProductId, query = {}) {
  assertValidObjectId(vendorProductId, 'vendorProductId');
  return vendorPublic.getVendorProductOptions(vendorProductId, { ...query, localProductionLinesOnly: true });
}

async function listFulfillmentPlansByOrderItemIds(orderItemIds = [], authContext) {
  orderItemIds.forEach((orderItemId) => assertValidObjectId(orderItemId, 'orderItemId'));
  if (hasGlobalPermission(authContext, MAPPING_READ)) {
    return (await repository.listByOrderItemIds(orderItemIds)).map(toFulfillmentPlanDto);
  }

  const items = await Promise.all(orderItemIds.map((orderItemId) => loadOrderItem(orderItemId)));
  items.forEach((item) => assertCanAccessShop(item.shopId, MAPPING_READ, authContext));
  return (await repository.listByOrderItemIds(orderItemIds)).map(toFulfillmentPlanDto);
}

const listFulfillmentPlansForOrderItems = listFulfillmentPlansByOrderItemIds;

module.exports = {
  syncOrderItemQuantity,
  searchManualVendorProducts,
  allocateOrderCostEstimates,
  buildCostEstimate,
  listUnmatchedOrderItems,
  parseInternalSku,
  previewFulfillmentPlan,
  recheckFulfillmentPlan,
  recheckBlockedFulfillmentPlansForListingVariant,
  recheckUnmatchedFulfillmentPlans,
  applyFulfillmentSideEffects,
  resolveFulfillmentPlan,
  searchVendorCandidatesForOrderItem,
  searchManualVendors,
  listManualVendorProducts,
  getManualVendorProductOptions,
  selectFulfillmentPlan,
  summarizeMapping,
  getFulfillmentPlanForOrderItem,
  resetFulfillmentPlanForVendorRematch,
  listFulfillmentPlansForOrderItems,
  listFulfillmentPlansByOrderItemIds,
};
