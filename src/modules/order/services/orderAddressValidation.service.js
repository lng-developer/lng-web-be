const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../../../config');
const { withDistributedLock } = require('../../../shared/utils/distributedLock');
const logger = require('../../../shared/utils/logger');
const smartyClient = require('../../../shared/clients/smartyClient');
const uspsAddressClient = require('../../../shared/clients/uspsAddressClient');
const { addressSignals, addressReasons } = require('./otherCaseSignals');
const validationFailures = new WeakMap();
const orderRepository = require('../repositories/order.repository');
const addressValidationCacheRepository = require('../repositories/addressValidationCache.repository');
const { addressValidationStatuses, orderCaseTypes } = require('../constants/orderStatuses');
const { orderTimelineEventTypes } = require('../constants/orderTimelineEventTypes');
const { orderTimelineSources } = require('../constants/orderTimelineSources');
const orderTimelineService = require('./orderTimeline.service');
const orderAccess = require('./orderAccess.service');
const orderWorkbenchProjectionService = require('./orderWorkbenchProjection.service');
const { recordOrderOperation, withOrderOperation } = require('./orderOperationAudit.service');

function notFound(message) {
  return new AppError(message, httpStatus.NOT_FOUND, true, errorCodes.RESOURCE_NOT_FOUND);
}

function conflict() {
  return new AppError('Order address was changed by another request', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
}

function appendAddressTimeline(order, eventType, authContext, session) {
  return orderTimelineService.appendTimeline({
    orderId: order._id,
    shopId: order.shopId,
    salesChannelCode: order.salesChannelCode,
    marketplaceCode: order.marketplaceCode,
    eventType,
    source: authContext?.accountId ? orderTimelineSources.USER : orderTimelineSources.SYSTEM,
    actorId: authContext?.accountId || null,
  }, { session });
}

function skipped(order) {
  return {
    ...order,
    addressValidationStatus: addressValidationStatuses.NOT_CHECKED,
    externalData: {
      ...(order.externalData || {}),
      addressValidation: {
        provider: process.env.ADDRESS_VALIDATION_PROVIDER || 'smarty',
        skipped: true,
        reason: 'Only US addresses are supported in V1',
        checkedAt: new Date(),
      },
    },
  };
}

function stripUndefined(payload = {}) {
  return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
}

async function syncProductionOrderAddress(order) {
  const productionPublic = require('../../production/public');
  await productionPublic.syncOrderAddressSnapshot?.(order);
}

async function ensureAddressCase(order, reason) {
  if ([addressValidationStatuses.VALID, addressValidationStatuses.OVERRIDDEN].includes(order.addressValidationStatus)) return;
  const orderCaseService = require('./orderCase.service');
  await orderCaseService.ensureOpenOrderCase({
    orderId: order._id,
    caseType: orderCaseTypes.ADDRESS,
    severity: order.addressValidationStatus === addressValidationStatuses.INVALID ? 'HIGH' : 'MEDIUM',
    title: 'Address needs review',
    description: reason || 'Address validation did not pass.',
  }, { system: true });
}

function auditAddressValidation(order, authContext, skippedValidation, session) {
  const fields = ['addressValidationStatus'];
  if (!skippedValidation && order.addressValidationStatus === addressValidationStatuses.VALID) {
    fields.push('shippingAddress');
  }
  return recordOrderOperation({
    action: 'ORDER_ADDRESS_VALIDATED',
    entityType: 'ORDER',
    entityId: order._id,
    shopId: order.shopId,
    authContext: authContext || {},
    changes: { fields },
    metadata: { status: order.addressValidationStatus, skipped: skippedValidation },
    session,
  });
}

async function persistAddressValidation(order, patch, authContext, skippedValidation) {
  const auto = require('./autoCase.service');
  const live = auto.getAutoCaseMode('ADDRESS_INVALID', order.shopId) === 'live';
  let effects;
  const updated = await withOrderOperation(async (session) => {
    const persisted = await orderRepository.updateAddressValidation(order._id, patch, {
      session,
      expectedShippingAddress: order.shippingAddress ?? null,
      expectedAddressValidationStatus: order.addressValidationStatus ?? null,
    });
    if (!persisted) throw conflict();
    await appendAddressTimeline(persisted, orderTimelineEventTypes.ADDRESS_VALIDATED, authContext, session);
    await auditAddressValidation(persisted, authContext, skippedValidation, session);
    if (addressReasons.some(code => auto.getAutoCaseMode(code, order.shopId) !== 'off')) {
      const signals = addressSignals({
        ...order, ...persisted,
        externalData: { addressValidation: patch['externalData.addressValidation'] },
      });
      if (signals.length) effects = await auto.reconcileOrderCases(signals, { session });
    }
    return persisted;
  });
  await effects?.afterCommit?.();
  await syncProductionOrderAddress(updated);
  await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(updated._id || updated.id, {
    addressValidationStatus: updated.addressValidationStatus,
    'order.addressValidationStatus': updated.addressValidationStatus,
    ...(updated.shippingAddress ? { 'order.shippingAddress': updated.shippingAddress } : {}),
  }, { source: 'ORDER_ADDRESS_VALIDATION' });
  if (live) {
    if (effects?.some(row => ['RESOLVED', 'OPENED'].includes(row.effect))) return orderRepository.findById(order._id);
    if (updated.addressValidationStatus === addressValidationStatuses.OVERRIDDEN) {
      const recheck = require('./orderProductionRecheck.service');
      const productionRecheck = await recheck.recheckProductionForOrder(order._id, authContext || {}, 'ADDRESS_OVERRIDDEN');
      return { ...updated, productionRecheck };
    }
    return updated;
  }
  if (!skippedValidation) {
    if (updated.addressValidationStatus === addressValidationStatuses.VALID) {
      const orderCaseService = require('./orderCase.service');
      const resolvedCase = await orderCaseService.resolveOpenOrderCaseByType({
        orderId: updated._id,
        caseType: orderCaseTypes.ADDRESS,
        resolutionNote: 'Address successfully validated by Smarty.',
      }, authContext || {});
      if (resolvedCase) return orderRepository.findById(updated._id);
      return updated;
    }
    await ensureAddressCase(updated, updated.externalData?.addressValidation?.reason);
  }
  return updated;
}

function interpretCandidate(candidate) {
  if (!candidate) {
    return { status: addressValidationStatuses.INVALID, reason: 'No candidate returned' };
  }

  const enhancedMatch = String(candidate.analysis?.enhanced_match || '');
  if (
    enhancedMatch.includes('postal-match')
    && !enhancedMatch.includes('missing-secondary')
    && !enhancedMatch.includes('unknown-secondary')
  ) {
    return { status: addressValidationStatuses.VALID, reason: enhancedMatch };
  }

  if (enhancedMatch.includes('postal-match')) {
    return { status: addressValidationStatuses.WARNING, reason: enhancedMatch };
  }

  return { status: addressValidationStatuses.INVALID, reason: enhancedMatch || 'No enhanced postal match' };
}

function normalizedAddressFromCandidate(candidate) {
  if (!candidate) return null;

  return {
    addressLine1: candidate.delivery_line_1 || null,
    addressLine2: candidate.delivery_line_2 || null,
    city: candidate.components?.city_name || null,
    stateOrProvince: candidate.components?.state_abbreviation || null,
    stateOrProvinceCode: candidate.components?.state_abbreviation || null,
    postalCode: candidate.components?.zipcode
      ? `${candidate.components.zipcode}${candidate.components.plus4_code ? `-${candidate.components.plus4_code}` : ''}`
      : null,
    countryCode: 'US',
  };
}

function validationPatch(order, validation) {
  const patch = {
    addressValidationStatus: validation.status,
    'externalData.addressValidation': { ...validation },
  };
  if (validation.status === addressValidationStatuses.VALID && validation.normalizedAddress) {
    patch.shippingAddress = { ...order.shippingAddress, ...validation.normalizedAddress };
  }
  return patch;
}

function smartyValidation(candidates) {
  const candidate = Array.isArray(candidates) ? candidates[0] : null;
  return {
    provider: 'smarty',
    checkedAt: new Date(),
    ...interpretCandidate(candidate),
    candidateCount: Array.isArray(candidates) ? candidates.length : 0,
    normalizedAddress: normalizedAddressFromCandidate(candidate),
    analysis: candidate?.analysis || null,
  };
}

function buildPatch(order, candidates) {
  return validationPatch(order, smartyValidation(candidates));
}

function activeProvider() {
  return (process.env.ADDRESS_VALIDATION_PROVIDER || 'smarty').toLowerCase();
}

function uspsValidation(result) {
  const normalized = result?.address ? {
    addressLine1: result.address.streetAddress || null,
    addressLine2: result.address.secondaryAddress || null,
    city: result.address.city || null,
    stateOrProvince: result.address.state || null,
    stateOrProvinceCode: result.address.state || null,
    postalCode: [result.address.ZIPCode, result.address.ZIPPlus4].filter(Boolean).join('-') || null,
    countryCode: 'US',
  } : null;
  const confirmed = result?.address?.DPVConfirmationIndicator === 'Y';
  return {
    provider: 'usps', checkedAt: new Date(),
    status: confirmed ? addressValidationStatuses.VALID : addressValidationStatuses.WARNING,
    reason: confirmed ? 'USPS DPV confirmed' : 'USPS did not confirm delivery point',
    normalizedAddress: normalized,
    raw: result || null,
  };
}

function extractRawAddress(shippingAddress = {}) {
  return {
    street: [shippingAddress.addressLine1, shippingAddress.addressLine2, shippingAddress.addressLine3]
      .filter(Boolean)
      .join(' '),
    city: shippingAddress.city || '',
    state: shippingAddress.stateOrProvinceCode || shippingAddress.stateOrProvince || '',
    postalCode: shippingAddress.postalCode || '',
    countryCode: shippingAddress.countryCode || 'US',
  };
}

function buildCachedPatch(order, cached = {}) {
  return validationPatch(order, {
    provider: cached.provider || 'smarty',
    checkedAt: new Date(),
    status: cached.status,
    reason: cached.reason || (cached.status === addressValidationStatuses.VALID ? 'Cached postal match' : 'Cached validation result'),
    candidateCount: Array.isArray(cached.candidates) ? cached.candidates.length : (cached.normalizedAddress ? 1 : 0),
    normalizedAddress: cached.normalizedAddress || null,
    analysis: cached.analysis || null,
    cached: true,
    validatedAt: cached.validatedAt || cached.createdAt,
  });
}

async function validateAddress(orderId) {
  return validateAddressForOrder(orderId, null, { automatic: true });
}

const inFlight = new Map();

async function lookupAddress(address, addressKey, provider, startedAt) {
  const lockKey = `address-validation:${provider}:${addressKey}`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const lookup = await withDistributedLock(lockKey, async () => {
      // Another worker may have completed the lookup while this request waited.
      if (attempt > 0 || config.redis?.enabled) {
        const cached = await addressValidationCacheRepository.findByKey(addressKey, provider);
        if (cached?.validatedAt >= startedAt) return { cached };
      }

      const usps = provider === 'usps';
      const result = usps
        ? await uspsAddressClient.validateUsAddress(address)
        : await smartyClient.validateUsStreetAddress(address);
      const validation = usps ? uspsValidation(result) : smartyValidation(result);
      await addressValidationCacheRepository.upsertCache(addressKey, {
        rawAddress: extractRawAddress(address),
        provider,
        validatedAt: validation.checkedAt,
        status: validation.status,
        reason: validation.reason,
        normalizedAddress: validation.normalizedAddress,
        analysis: usps ? validation.raw : validation.analysis,
        candidates: usps ? null : result,
      }).catch((error) => logger.warn('address_cache_write_failed', { code: error.code }));
      return { validation };
    });
    if (lookup) return lookup;
    await delay(250);
  }
  throw new AppError('Address verification is in progress', httpStatus.SERVICE_UNAVAILABLE, true, errorCodes.CONFLICT_ERROR);
}

async function validateAddressForOrder(orderId, authContext = null, { automatic = false } = {}) {
  const order = await orderRepository.findById(orderId);
  if (!order) {
    throw notFound('Order not found');
  }

  if (authContext) await orderAccess.assertCanWriteOrder(order, authContext);

  if (automatic && ['VALID', 'OVERRIDDEN'].includes(order.addressValidationStatus)) return order;
  if (order.shippingAddress?.countryCode !== 'US') {
    return persistAddressValidation(order, {
      addressValidationStatus: addressValidationStatuses.NOT_CHECKED,
      'externalData.addressValidation': skipped(order).externalData.addressValidation,
    }, authContext, true);
  }

  const addressKey = addressValidationCacheRepository.computeAddressKey(order.shippingAddress);
  const provider = activeProvider() === 'usps' ? 'usps' : 'smarty';
  const startedAt = Date.now();
  let cached = automatic ? await addressValidationCacheRepository.findByKey(addressKey, provider) : null;
  let validation;
  if (!cached) {
    // Share the provider response only. Each order keeps its recipient and optimistic write guard.
    const key = `${provider}:${addressKey}`;
    if (!inFlight.has(key)) {
      inFlight.set(key, lookupAddress(order.shippingAddress, addressKey, provider, startedAt)
        .finally(() => inFlight.delete(key)));
    }
    try {
      ({ cached, validation } = await inFlight.get(key));
    } catch (error) {
      // Concurrent orders share a rejected lookup. Keep its address identity per caller, outside logs and DTOs.
      if (automatic && error && typeof error === 'object' && error.code !== errorCodes.CONFLICT_ERROR) {
        const keys = validationFailures.get(error) || new Map();
        keys.set(String(orderId), { addressKey, shopId: order.shopId });
        validationFailures.set(error, keys);
      }
      throw error;
    }
  }
  if (cached) addressValidationCacheRepository.recordHit(cached.addressKey).catch(() => {});
  const patch = cached ? buildCachedPatch(order, cached) : validationPatch(order, validation);
  patch['externalData.addressValidation'].inputKey = order.externalData?.addressValidation?.inputKey || addressKey;
  return persistAddressValidation(order, patch, authContext, false);
}

async function recordAddressFailure(orderId, error) {
  const auto = require('./autoCase.service');
  const { addressKey: expectedKey, shopId } = validationFailures.get(error)?.get(String(orderId)) || {};
  const mode = auto.getAutoCaseMode('ADDRESS_API_FAILED', shopId);
  if (mode === 'off') return false;
  if (!expectedKey) return mode === 'live';
  const current = await orderRepository.findById(orderId);
  if (!current || ['CANCELLED', 'REFUNDED'].includes(current.status)
    || current.shippingAddress?.countryCode !== 'US' || current.addressValidationStatus !== 'NOT_CHECKED'
    || expectedKey !== addressValidationCacheRepository.computeAddressKey(current.shippingAddress)) return mode === 'live';
  const validation = { checkedAt: new Date(), status: 'NOT_CHECKED', retryExhausted: true, inputKey: expectedKey };
  const signals = addressSignals({ ...current, externalData: { addressValidation: validation } });
  if (mode === 'shadow') {
    await auto.reconcileOrderCases(signals);
    return false;
  }
  const effects = await withOrderOperation(async session => {
    const saved = await orderRepository.updateAddressValidation(orderId, {
      'externalData.addressValidation': validation,
    }, { session, expectedShippingAddress: current.shippingAddress, expectedAddressValidationStatus: 'NOT_CHECKED' });
    if (!saved) return null;
    return auto.reconcileOrderCases(signals, { session });
  });
  await effects?.afterCommit?.();
  return true;
}

async function overrideAddressValidation(orderId, payload = {}, authContext = null) {
  const order = await orderRepository.findById(orderId);
  if (!order) {
    throw notFound('Order not found');
  }

  if (authContext) await orderAccess.assertCanWriteOrder(order, authContext);

  const updated = await persistAddressValidation(order, {
    addressValidationStatus: addressValidationStatuses.OVERRIDDEN,
    'externalData.addressValidation': {
      provider: 'manual',
      inputKey: order.externalData?.addressValidation?.inputKey,
      status: addressValidationStatuses.OVERRIDDEN,
      reason: payload.reason || 'Address manually overridden',
      checkedAt: new Date(),
    },
  }, authContext, true);
  if (require('./autoCase.service').getAutoCaseMode('ADDRESS_INVALID', order.shopId) === 'live') return updated;
  const orderCaseService = require('./orderCase.service');
  const resolvedCase = await orderCaseService.resolveOpenOrderCaseByType({
    orderId,
    caseType: orderCaseTypes.ADDRESS,
    resolutionNote: payload.reason || 'Address manually overridden',
  }, authContext || {});
  let productionRecheck = resolvedCase?.productionRecheck || null;
  if (!resolvedCase) {
    const orderProductionRecheckService = require('./orderProductionRecheck.service');
    productionRecheck = await orderProductionRecheckService.recheckProductionForOrder(
      orderId,
      authContext || {},
      'ADDRESS_OVERRIDDEN',
    );
  }
  return { ...updated, productionRecheck };
}

async function updateShippingAddress(orderId, shippingAddressPatch = {}, authContext = null) {
  const order = await orderRepository.findById(orderId);
  if (!order) {
    throw notFound('Order not found');
  }

  if (authContext) await orderAccess.assertCanWriteOrder(order, authContext);

  const shippingAddress = {
    ...(order.shippingAddress || {}),
    ...stripUndefined(shippingAddressPatch),
  };
  const updated = await withOrderOperation(async (session) => {
    const persisted = await orderRepository.updateShippingAddress(orderId, {
      shippingAddress,
      // Older imports have no separate marketplace fingerprint. Capture it before editing.
      lastImportedAddressKey: order.lastImportedAddressKey || order.externalData?.addressValidation?.inputKey
        || (order.shippingAddress?.addressLine1 ? addressValidationCacheRepository.computeAddressKey(order.shippingAddress) : undefined),
      addressValidationStatus: addressValidationStatuses.NOT_CHECKED,
      'externalData.addressValidation': {
        provider: activeProvider(),
        status: addressValidationStatuses.NOT_CHECKED,
        reason: 'Shipping address updated manually',
        checkedAt: null,
      },
    }, { session, expectedUpdatedAt: order.updatedAt });
    if (!persisted) throw conflict();
    await appendAddressTimeline(persisted, orderTimelineEventTypes.SHIPPING_ADDRESS_UPDATED, authContext, session);
    await recordOrderOperation({
      action: 'ORDER_SHIPPING_ADDRESS_UPDATED', entityType: 'ORDER', entityId: orderId,
      shopId: order.shopId, authContext: authContext || {}, session,
      changes: { fields: Object.keys(stripUndefined(shippingAddressPatch)) },
    });
    return persisted;
  });
  await syncProductionOrderAddress(updated);
  await orderWorkbenchProjectionService.updateOrderWorkbenchOrder(orderId, {
    addressValidationStatus: updated.addressValidationStatus,
    'order.addressValidationStatus': updated.addressValidationStatus,
    'order.shippingAddress': updated.shippingAddress,
  }, { source: 'ORDER_SHIPPING_ADDRESS' });
  return updated;
}

module.exports = {
  recordAddressFailure,
  validateAddress,
  validateAddressForOrder,
  overrideAddressValidation,
  updateShippingAddress,
  interpretCandidate,
  buildPatch,
  buildCachedPatch,
  extractRawAddress,
};
