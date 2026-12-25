const twinklprintFees = require('../utils/twinklprintFees');
const { assertValidObjectId, isValidObjectId } = require('../../../shared/utils/objectId');
const { isDeepStrictEqual } = require('util');
const catalogPublic = require('../../catalog/public');
const auditPublic = require('../../audit/public');
const crypto = require('crypto');
const logger = require('../../../shared/utils/logger');
const AppError = require('../../../shared/errors/appError');
const vendorCache = require('../../../shared/utils/referenceCache')('vendors', 300);
const errorCodes = require('../../../shared/constants/errorCodes');
const { printMethodValues } = require('../../../shared/constants/printMethods');
const {
  recordStatuses,
  vendorIntegrationModes,
  vendorIntegrationStatuses,
  nativeVendorProviderKeys,
} = require('../constants/vendor.constants');
const vendorRepository = require('../repositories/vendor.repository');
const productRepository = require('../repositories/vendorProduct.repository');
const costCenterRepository = require('../repositories/vendorCostCenter.repository');
const integrationRepository = require('../repositories/vendorIntegrationConfig.repository');
const migrationReviewRepository = require('../repositories/vendorMigrationReview.repository');
const integrationAdapterRegistry = require('./vendorIntegrationAdapterRegistry.service');
const { catalogCsvHeaders, parseProductCsvRow, newProductCsvFields, newCenterCsvFields } = require('./vendorProductCsv.service');
const {
  toPaginatedResponse,
  toOptionDto,
  toVendorDto,
  toVendorProductDto,
  toVendorCostCenterDto,
  toCompactVendor,
  toVendorIntegrationConfigDto,
  toBeefulOrderDto,
  toLenfulOrderDto,
} = require('../dtos/vendor.dto');
const {
  conflict,
  mapDuplicate,
  notFound,
  validationError,
} = require('./vendorError.helpers');

function normalizeCode(value) {
  return value === undefined || value === null ? value : String(value).trim().toUpperCase();
}

function mangoteeLineName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveIntegrationMode(payload = {}) {
  const requestedMode = normalizeCode(payload.mode);
  if (requestedMode) return requestedMode;
  const legacyProvider = normalizeCode(payload.providerKey);
  if (legacyProvider === 'CUSTOM') return vendorIntegrationModes.GENERIC_API;
  if (legacyProvider) return vendorIntegrationModes.NATIVE;
  return vendorIntegrationModes.MANUAL;
}

const costRateFields = Object.freeze([
  'baseCostAmount',
  'unitSurchargeAmount',
  'currency',
  'domesticShipping',
  'internationalShipping',
  'priorityShipping',
  'shippingRates',
  'importTaxAmount',
  'additionalCosts',
]);

function pickCostRateFields(source = {}) {
  return Object.fromEntries(costRateFields
    .filter((field) => Object.prototype.hasOwnProperty.call(source, field))
    .map((field) => [field, source[field]]));
}

function initialCostRate(costCenter = {}) {
  return {
    version: 1,
    effectiveFrom: new Date(0),
    effectiveTo: null,
    ...pickCostRateFields(costCenter),
  };
}

function appendCostRate(costCenter, patch) {
  const effectiveFrom = new Date(patch.effectiveFrom);
  if (Number.isNaN(effectiveFrom.getTime())) throw validationError('COST_RATE_EFFECTIVE_FROM_REQUIRED');

  const rates = (costCenter.costRateHistory?.length ? costCenter.costRateHistory : [initialCostRate(costCenter)])
    .map((rate) => ({ ...rate }))
    .sort((left, right) => new Date(left.effectiveFrom) - new Date(right.effectiveFrom));
  const previous = rates.at(-1);
  const previousEffectiveFrom = new Date(previous.effectiveFrom);
  if (effectiveFrom <= previousEffectiveFrom || previous.effectiveTo) {
    throw validationError('COST_RATE_EFFECTIVE_FROM_MUST_BE_LATER');
  }
  const changes = pickCostRateFields(patch);
  if (!Object.keys(changes).length || Object.entries(changes)
    .every(([field, value]) => isDeepStrictEqual(previous[field], value))) {
    throw validationError('COST_RATE_CHANGE_REQUIRED');
  }

  const next = {
    ...previous,
    ...changes,
    version: (previous.version || rates.length) + 1,
    effectiveFrom,
    effectiveTo: null,
  };
  previous.effectiveTo = new Date(effectiveFrom.getTime() - 1);
  return [...rates.slice(0, -1), previous, next];
}

function selectCostRate(costCenter = {}, orderedAt) {
  const date = new Date(orderedAt);
  if (Number.isNaN(date.getTime())) throw validationError('COST_RATE_ORDERED_AT_REQUIRED');
  const rates = costCenter.costRateHistory?.length
    ? costCenter.costRateHistory
    : [initialCostRate(costCenter)];
  const matches = rates.filter((rate) => new Date(rate.effectiveFrom) <= date
    && (!rate.effectiveTo || date <= new Date(rate.effectiveTo)));
  if (matches.length !== 1) throw validationError(matches.length ? 'COST_RATE_AMBIGUOUS' : 'COST_RATE_NOT_FOUND');
  return { ...matches[0], shippingRates: matches[0].shippingRates };
}

function normalizeString(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[\t\r\n]|^\s*['=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function importText(row, key) {
  const value = row?.[key];
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function importInteger(row, key) {
  const value = importText(row, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw validationError(`${key} must be a non-negative integer`);
  return parsed;
}

function importNumber(row, key) {
  const value = importText(row, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw validationError(`${key} must be a non-negative number`);
  return parsed;
}

function importStatus(row, key) {
  const value = importText(row, key);
  if (value === undefined) return undefined;
  const status = value.toUpperCase();
  if (!Object.values(recordStatuses).includes(status)) throw validationError(`${key} is invalid`);
  return status;
}

function toId(value) {
  return String(value?._id || value || '');
}

function idEquals(left, right) {
  return toId(left) === toId(right);
}

function assertProductionDaysRange(payload = {}) {
  const min = payload.minProductionDays;
  const max = payload.maxProductionDays;
  if (min !== null && min !== undefined && max !== null && max !== undefined && min > max) {
    throw validationError('minProductionDays must be less than or equal to maxProductionDays', {
      field: 'minProductionDays',
    });
  }
}

const requiredCredentialFields = Object.freeze({
  API_KEY: ['accessToken'],
  ACCESS_REFRESH: ['accessToken', 'refreshToken'],
  LOGIN_PASSWORD: ['username', 'password'],
});

function assertRequiredCredentials(payload, authType, adapterKey) {
  if (adapterKey === 'MERCHFOX') {
    const missing = ['apiKey', 'apiSecret'].filter((field) => !normalizeString(payload[field]));
    if (missing.length) throw validationError(`${missing.join(', ')} is required`);
    return;
  }
  const missing = (requiredCredentialFields[authType] || [])
    .filter((field) => !normalizeString(payload[field]));
  if (missing.length) throw validationError(`${missing.join(', ')} is required`);
}

function credentialKey() {
  const secret = process.env.VENDOR_CREDENTIAL_SECRET;
  if (!secret) throw validationError('VENDOR_CREDENTIAL_SECRET is required to store vendor credentials');
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptSecret(value) {
  const normalized = normalizeString(value);
  if (!normalized) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', credentialKey(), iv);
  const encrypted = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(value) {
  if (!value) return null;
  const [version, ivRaw, tagRaw, encryptedRaw] = String(value).split(':');
  if (version !== 'v1' || !ivRaw || !tagRaw || !encryptedRaw) {
    throw validationError('Vendor credential value is invalid');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', credentialKey(), Buffer.from(ivRaw, 'base64'));
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedRaw, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function applyEncryptedSecret(patch, payload, inputField, encryptedField) {
  if (Object.prototype.hasOwnProperty.call(payload, inputField)) {
    patch[encryptedField] = encryptSecret(payload[inputField]);
  }
}

function mutablePatch(patch = {}, allowedFields = []) {
  return allowedFields.reduce((result, field) => {
    if (Object.prototype.hasOwnProperty.call(patch, field)) {
      result[field] = patch[field];
    }
    return result;
  }, {});
}

function patchMatches(current, proposed) {
  if (proposed === undefined) return true;
  if (proposed === null || typeof proposed !== 'object') return current === proposed;
  return Object.entries(proposed).every(([key, value]) => patchMatches(current?.[key], value));
}

function hasPatchChanges(current, patch) {
  return Object.entries(patch).some(([key, value]) => !patchMatches(current?.[key], value));
}

function auditSource(authContext = {}) {
  if (authContext.import) return 'IMPORT';
  if (authContext.worker) return 'WORKER';
  if (authContext.system) return 'SYSTEM';
  if (['HTTP', 'WORKER', 'SYSTEM', 'IMPORT'].includes(authContext.source)) return authContext.source;
  return 'HTTP';
}

function auditActor(authContext = {}) {
  const internal = authContext.system || authContext.worker || authContext.import;
  return {
    actorType: internal ? 'SYSTEM' : (authContext.accountId ? 'ACCOUNT' : 'SYSTEM'),
    actorAccountId: internal ? null : (authContext.accountId || null),
  };
}

function auditMutationIdentity(entity = {}, authContext = {}) {
  const lastHistory = Array.isArray(entity.statusHistory) ? entity.statusHistory.at(-1) : null;
  const persistedTimestamp = entity.updatedAt
    || lastHistory?.at
    || entity.createdAt
    || entity.submittedAt
    || entity.failedAt
    || entity.cancelledAt
    || entity.shippedAt
    || entity.deliveredAt;
  const internal = authContext.system || authContext.worker || authContext.import;
  const trustedOperationId = internal ? authContext.operationId : null;
  const material = Number.isInteger(entity.__v)
    ? `persisted-version:${entity.__v}`
    : persistedTimestamp
      ? `persisted-time:${new Date(persistedTimestamp).toISOString()}`
    : trustedOperationId
      ? `operation:${trustedOperationId}`
      : `persisted-state:${entity.status || 'unknown'}`;
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

async function recordVendorOperation({
  action, entityType, entity, authContext = {}, changes = null, metadata = {}, outcome = 'SUCCEEDED',
}) {
  const entityId = String(entity._id || entity.id || entity);
  try {
    await auditPublic.record({
      ...auditActor(authContext),
      actorSnapshot: {},
      action,
      entityType,
      entityId,
      scopeType: null,
      scopeId: null,
      outcome,
      source: auditSource(authContext),
      requestId: authContext.auditContext?.requestId || null,
      ipAddress: authContext.auditContext?.ipAddress || null,
      userAgent: authContext.auditContext?.userAgent || null,
      changes,
      metadata,
      deduplicationKey: `operations:${action.toLowerCase()}:${entityId}:${auditMutationIdentity(entity, authContext)}`,
    }, {});
  } catch (error) {
    logger.warn('vendor_audit_write_failed', { action, entityId, error });
  }
}

async function assertVendorActive(vendorId) {
  assertValidObjectId(vendorId, 'vendorId');
  const vendor = await vendorRepository.findById(vendorId);
  if (!vendor) throw notFound('Vendor not found');
  if (vendor.status !== recordStatuses.ACTIVE) throw conflict('Vendor is not active');
  return vendor;
}

async function assertProductTypeGroupActive(productTypeGroupId) {
  assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  let group;
  try {
    group = await catalogPublic.getProductTypeGroupById(productTypeGroupId);
  } catch (error) {
    if (error && error.code === 'RESOURCE_NOT_FOUND') throw notFound('Product type group not found');
    throw error;
  }
  if (!group) throw notFound('Product type group not found');
  if (group.status !== recordStatuses.ACTIVE) throw conflict('Product type group is not active');
  return group;
}

async function listVendors(query = {}) {
  return vendorCache.read(['list', query], async () => (
    toPaginatedResponse(await vendorRepository.list(query), toVendorDto)
  ));
}

async function listVendorOptions() {
  const vendors = await vendorRepository.listActiveIntegrationBindings();
  return { items: vendors.map((vendor) => {
    const [config] = vendor.integrations;
    const providerKey = config ? config.adapterKey || config.providerKey : vendor.providerKey;
    return { ...toOptionDto(vendor), providerKey: providerKey || null };
  }) };
}

async function listVendorProductTypeOptions() {
  return { items: await catalogPublic.listActiveProductTypeGroupOptions() };
}

function syncProviderFor(product) {
  const provider = normalizeCode(product.vendorId?.providerKey || product.vendorId?.code);
  if (provider === 'BURGERPRINTS') return provider;
  if (provider === 'BEEFUL' && (product.externalProductId || /^PRODUCT_.+$/.test(product.code))) return provider;
  if (product.externalProductId && ['MANGOTEE', 'TWINKLPRINT'].includes(provider)) return provider;
  return null;
}

async function listVendorProductOptions({ q, page = 1, limit = 100 } = {}) {
  const result = await productRepository.list({
    page, limit, q, status: recordStatuses.ACTIVE, activeVendorsOnly: true, optionsOnly: true,
  });
  return toPaginatedResponse(result, product => ({ ...toOptionDto(product), syncProvider: syncProviderFor(product) }));
}

async function getVendor(vendorId) {
  assertValidObjectId(vendorId, 'vendorId');
  // Free-form vendor metadata can contain private integration settings.
  return vendorCache.read(['detail', vendorId], async () => {
    const vendor = await vendorRepository.findById(vendorId);
    if (!vendor) throw notFound('Vendor not found');
    return toVendorDto(vendor, { detail: true });
  }, dto => isDeepStrictEqual(dto.metadata, {}));
}

async function createVendor(payload, authContext) {
  try {
    const vendor = await vendorRepository.create({
      ...payload,
      code: normalizeCode(payload.code),
      fulfillmentType: normalizeCode(payload.fulfillmentType),
    });
    await vendorCache.invalidate();
    await recordVendorOperation({
      action: 'VENDOR_CREATED', entityType: 'VENDOR', entity: vendor, authContext,
      metadata: { code: vendor.code || normalizeCode(payload.code) },
    });
    return toVendorDto(vendor, { detail: true });
  } catch (error) {
    await mapDuplicate(error, 'Vendor code already exists');
  }
}

async function updateVendor(vendorId, patch, authContext) {
  assertValidObjectId(vendorId, 'vendorId');
  const updatePatch = mutablePatch(patch, [
    'name',
    'providerKey',
    'fulfillmentType',
    'unitSurchargeAmount',
    'status',
    'metadata',
  ]);
  if (updatePatch.fulfillmentType) updatePatch.fulfillmentType = normalizeCode(updatePatch.fulfillmentType);

  try {
    const vendor = await vendorRepository.update(vendorId, updatePatch);
    if (!vendor) throw notFound('Vendor not found');
    await vendorCache.invalidate();
    await recordVendorOperation({
      action: 'VENDOR_UPDATED', entityType: 'VENDOR', entity: vendor, authContext,
      changes: { fields: Object.keys(updatePatch) },
    });
    return toVendorDto(vendor, { detail: true });
  } catch (error) {
    await mapDuplicate(error, 'Vendor code already exists');
  }
}

async function getVendorIntegrationConfig(vendorId, authContext = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  const config = await integrationRepository.findByVendorId(vendorId);
  if (!config) return null;
  return toVendorIntegrationConfigDto(config);
}

async function listManualVendorIds(vendorIds) {
  const ids = vendorIds && [...new Set(vendorIds.filter(isValidObjectId))];
  if (ids?.length === 0) return [];
  const vendors = await vendorRepository.listActiveIntegrationBindings(ids);
  return vendors.filter(({ code, providerKey, integrations }) => {
    // Vendor settings also represent manual mode by deleting the integration.
    if (!integrations.length) return !providerKey && !nativeVendorProviderKeys.includes(code);
    const [config] = integrations;
    return integrations.length === 1 && config.mode === vendorIntegrationModes.MANUAL
      && !config.adapterKey && !config.providerKey;
  }).map(vendor => String(vendor._id));
}

async function getVendorIntegrationAssignment(vendorId) {
  assertValidObjectId(vendorId, 'vendorId');
  const config = await integrationRepository.findByVendorId(vendorId);
  if (!config) return null;
  const mode = config.mode
    || (config.providerKey === 'CUSTOM' ? vendorIntegrationModes.GENERIC_API : config.providerKey
      ? vendorIntegrationModes.NATIVE : vendorIntegrationModes.MANUAL);
  return {
    vendorId: String(config.vendorId?._id || config.vendorId || vendorId),
    mode,
    adapterKey: config.adapterKey || (mode === vendorIntegrationModes.NATIVE ? config.providerKey || null : null),
    providerKey: config.providerKey || null,
    status: config.status || vendorIntegrationStatuses.DISCONNECTED,
    ...((config.adapterKey || config.providerKey) === 'TWINKLPRINT'
      ? { metadata: { printTech: config.metadata?.printTech, printSize: config.metadata?.printSize,
        shippingMethod: config.metadata?.shippingMethod } } : {}),
    ...((config.adapterKey || config.providerKey) === 'BURGERPRINTS'
      ? { metadata: { sandbox: config.metadata?.sandbox === true } } : {}),
  };
}

async function testVendorIntegrationConnection(vendorId, authContext = {}) {
  await assertVendorActive(vendorId);
  const config = await integrationRepository.findByVendorId(vendorId);
  if (!config) throw notFound('Vendor integration config not found');

  const mode = config.mode
    || (config.providerKey === 'CUSTOM' ? vendorIntegrationModes.GENERIC_API : config.providerKey
      ? vendorIntegrationModes.NATIVE : vendorIntegrationModes.MANUAL);
  const adapterKey = config.adapterKey
    || (mode === vendorIntegrationModes.NATIVE ? config.providerKey : null);
  if (mode !== vendorIntegrationModes.NATIVE) {
    throw validationError('Only Native vendor integrations can be tested');
  }

  const adapter = integrationAdapterRegistry.getAdapter(adapterKey);
  if (!adapter) {
    throw validationError('Vendor integration adapter is not implemented', { provider: adapterKey });
  }

  const configId = config._id || config.id;
  const checkedAt = new Date();
  try {
    let accessToken = decryptSecret(config.accessTokenEncrypted);
    let expiresAt = config.expiresAt || null;
    if (!accessToken && ['PRINTWAY', 'LENFUL'].includes(adapter.provider)) {
      const refreshed = await refreshIntegrationConfig(config, authContext);
      accessToken = refreshed.accessToken;
      expiresAt = refreshed.expiresAt || null;
    }
    const apiKey = decryptSecret(config.apiKeyEncrypted);
    const apiSecret = decryptSecret(config.apiSecretEncrypted);
    if (adapter.provider === 'MERCHFOX' && (!apiKey || !apiSecret)) throw validationError('Merchfox API credentials are not configured');
    if (adapter.provider !== 'MERCHFOX' && !accessToken) throw validationError('Vendor integration credentials are not configured');

    const credential = {
      providerKey: adapter.provider,
      vendorId: String(config.vendorId?._id || config.vendorId || vendorId),
      baseUrl: config.baseUrl,
      authType: config.authType,
      accessToken,
      apiKey,
      apiSecret,
      expiresAt,
      metadata: config.metadata || {},
    };
    await adapter.testConnection({ credential });
    const updated = await integrationRepository.update(configId, {
      status: vendorIntegrationStatuses.CONNECTED,
      lastCheckedAt: checkedAt,
      lastError: null,
    });
    await recordVendorOperation({
      action: 'VENDOR_INTEGRATION_CONNECTION_TESTED',
      entityType: 'VENDOR_INTEGRATION_CONFIG',
      entity: updated || config,
      authContext,
      changes: { fields: ['status', 'lastCheckedAt', 'lastError'] },
      metadata: { vendorId: String(vendorId), providerKey: adapter.provider },
    });
    return toVendorIntegrationConfigDto(updated || { ...config, status: vendorIntegrationStatuses.CONNECTED });
  } catch (error) {
    try {
      const failed = await integrationRepository.update(configId, {
        status: vendorIntegrationStatuses.DISCONNECTED,
        lastCheckedAt: checkedAt,
        lastError: 'Connection test failed',
      });
      await recordVendorOperation({
        action: 'VENDOR_INTEGRATION_CONNECTION_TESTED',
        entityType: 'VENDOR_INTEGRATION_CONFIG',
        entity: failed || config,
        authContext,
        changes: { fields: ['status', 'lastCheckedAt', 'lastError'] },
        metadata: { vendorId: String(vendorId), providerKey: adapter.provider, reason: 'CONNECTION_TEST_FAILED' },
        outcome: 'FAILED',
      });
    } catch (persistenceError) {
      logger.warn('vendor_connection_test_status_update_failed', {
        vendorId: String(vendorId),
        providerKey: adapter.provider,
        error: persistenceError,
      });
    }
    throw validationError('Vendor integration connection test failed', { provider: adapter.provider });
  }
}

async function updateVendorIntegrationConfig(vendorId, payload, authContext) {
  await assertVendorActive(vendorId);
  const existing = await integrationRepository.findByVendorId(vendorId);
  const mode = resolveIntegrationMode(payload);
  if (!Object.values(vendorIntegrationModes).includes(mode)) {
    throw validationError('Invalid vendor integration mode');
  }
  const adapterKey = mode === vendorIntegrationModes.NATIVE
    ? normalizeCode(payload.adapterKey || payload.providerKey)
    : null;
  if (mode === vendorIntegrationModes.NATIVE && !nativeVendorProviderKeys.includes(adapterKey)) {
    throw validationError('Native adapterKey is required');
  }
  const providerKey = mode === vendorIntegrationModes.NATIVE ? adapterKey
    : mode === vendorIntegrationModes.GENERIC_API ? 'CUSTOM' : null;
  const authType = mode === vendorIntegrationModes.MANUAL ? null : normalizeCode(payload.authType);
  if (mode !== vendorIntegrationModes.MANUAL) {
    if (!String(payload.baseUrl || '').trim()) throw validationError('baseUrl is required');
    if (!authType) throw validationError('authType is required');
  }
  if (adapterKey === 'TWINKLPRINT') {
    const adapter = integrationAdapterRegistry.getAdapter(adapterKey);
    if (authType !== 'API_KEY' || payload.baseUrl.replace(/\/+$/, '') !== adapter.baseUrl) {
      throw validationError('TwinklPrint requires API_KEY and ' + adapter.baseUrl);
    }
    const settings = payload.metadata;
    if (['printTech', 'printSize', 'shippingMethod'].some(key =>
      typeof settings?.[key] !== 'string' || !settings[key].trim() || settings[key].length > 100)
      || (settings.autoPlace !== undefined && typeof settings.autoPlace !== 'boolean')) {
      throw validationError('Invalid TwinklPrint print, shipping or auto-place settings');
    }
  }
  const existingMode = existing?.mode
    || (existing?.providerKey === 'CUSTOM' ? vendorIntegrationModes.GENERIC_API
      : existing?.providerKey ? vendorIntegrationModes.NATIVE : vendorIntegrationModes.MANUAL);
  const existingAdapterKey = existing?.adapterKey
    || (existingMode === vendorIntegrationModes.NATIVE ? existing?.providerKey : null);
  const credentialsMustChange = !existing
    || existingMode !== mode
    || existingAdapterKey !== adapterKey
    || existing.providerKey !== providerKey
    || existing.authType !== authType;
  if (credentialsMustChange && mode !== vendorIntegrationModes.MANUAL) {
    assertRequiredCredentials(payload, authType, adapterKey);
  }
  const patch = {
    vendorId,
    mode,
    adapterKey,
    providerKey,
    baseUrl: mode === vendorIntegrationModes.MANUAL
      ? null
      : String(payload.baseUrl || '').trim().replace(/\/+$/, ''),
    orderEndpointUrl: mode === vendorIntegrationModes.MANUAL || !payload.orderEndpointUrl
      ? null
      : String(payload.orderEndpointUrl).trim().replace(/\/+$/, ''),
    trackingEndpointUrl: mode === vendorIntegrationModes.MANUAL || !payload.trackingEndpointUrl
      ? null
      : String(payload.trackingEndpointUrl).trim().replace(/\/+$/, ''),
    pushOrderEndpointUrl: mode === vendorIntegrationModes.MANUAL || !payload.pushOrderEndpointUrl
      ? null
      : String(payload.pushOrderEndpointUrl).trim().replace(/\/+$/, ''),
    authType,
    expiresAt: payload.expiresAt || null,
    status: mode === vendorIntegrationModes.MANUAL
      ? vendorIntegrationStatuses.DISCONNECTED
      : credentialsMustChange
      ? vendorIntegrationStatuses.DISCONNECTED
      : (payload.status || existing.status),
    lastError: null,
    metadata: payload.metadata || {},
  };

  if (credentialsMustChange) {
    Object.assign(patch, {
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
      usernameEncrypted: null,
      passwordEncrypted: null,
      apiKeyEncrypted: null,
      apiSecretEncrypted: null,
    });
  }

  applyEncryptedSecret(patch, payload, 'accessToken', 'accessTokenEncrypted');
  applyEncryptedSecret(patch, payload, 'refreshToken', 'refreshTokenEncrypted');
  applyEncryptedSecret(patch, payload, 'username', 'usernameEncrypted');
  applyEncryptedSecret(patch, payload, 'password', 'passwordEncrypted');
  applyEncryptedSecret(patch, payload, 'apiKey', 'apiKeyEncrypted');
  applyEncryptedSecret(patch, payload, 'apiSecret', 'apiSecretEncrypted');

  try {
    const config = await integrationRepository.upsertByVendorAndProvider(patch);
    await recordVendorOperation({
      action: 'VENDOR_INTEGRATION_CONFIG_UPDATED',
      entityType: 'VENDOR_INTEGRATION_CONFIG',
      entity: config,
      authContext,
      changes: { fields: ['providerKey', 'baseUrl', 'authType', 'expiresAt', 'status', 'metadata'] },
      metadata: { vendorId: String(vendorId), providerKey },
    });
    return toVendorIntegrationConfigDto(config);
  } catch (error) {
    await mapDuplicate(error, 'Vendor integration config already exists');
  }
}

async function deleteVendorIntegrationConfig(vendorId, authContext = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  const existing = await integrationRepository.findByVendorId(vendorId);
  if (!existing) return { deleted: false };
  const deleted = await integrationRepository.deleteByVendorId(vendorId);
  if (!deleted) return { deleted: false };
  await recordVendorOperation({
    action: 'VENDOR_INTEGRATION_CONFIG_DELETED',
    entityType: 'VENDOR_INTEGRATION_CONFIG',
    entity: existing,
    authContext,
    changes: { fields: ['providerKey', 'baseUrl', 'authType', 'expiresAt', 'status', 'metadata'] },
    metadata: { vendorId: String(vendorId), providerKey: existing.providerKey || null },
  });
  return { deleted: true };
}

async function findIntegrationConfigByProvider(providerKey) {
  return integrationRepository.findByProviderKey(normalizeCode(providerKey));
}

function isCredentialExpiring(config) {
  if (!config?.expiresAt) return false;
  return new Date(config.expiresAt).getTime() <= Date.now() + (5 * 60 * 1000);
}

async function getVendorIntegrationCredential(vendorId, providerKey, { refreshIfExpiring = true } = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  const normalizedProvider = normalizeCode(providerKey);
  const config = await integrationRepository.findByVendorId(vendorId);
  if (!config || config.status !== vendorIntegrationStatuses.CONNECTED) return null;
  const configuredProvider = normalizeCode(config.adapterKey || config.providerKey);
  if (configuredProvider !== normalizedProvider) {
    throw validationError('Provider key does not match vendor integration config');
  }
  if (refreshIfExpiring && isCredentialExpiring(config)) {
    return refreshIntegrationConfig(config);
  }
  const accessToken = decryptSecret(config.accessTokenEncrypted);
  const apiKey = decryptSecret(config.apiKeyEncrypted);
  const apiSecret = decryptSecret(config.apiSecretEncrypted);
  if (configuredProvider === 'MERCHFOX' ? (!apiKey || !apiSecret) : !accessToken) return null;
  return {
    providerKey: configuredProvider,
    vendorId: String(config.vendorId?._id || config.vendorId),
    baseUrl: config.baseUrl,
    orderEndpointUrl: config.orderEndpointUrl || null,
    trackingEndpointUrl: config.trackingEndpointUrl || null,
    pushOrderEndpointUrl: config.pushOrderEndpointUrl || null,
    authType: config.authType,
    accessToken,
    apiKey,
    apiSecret,
    expiresAt: config.expiresAt || null,
    status: config.status,
    metadata: config.metadata || {},
  };
}

async function getLenfulReadCredential(vendorId) {
  const credential = await getVendorIntegrationCredential(vendorId, 'LENFUL', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected Lenful credentials are required');
  return credential;
}

async function getMerchizeReadCredential(vendorId) {
  const credential = await getVendorIntegrationCredential(vendorId, 'MERCHIZE', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected Merchize credentials are required');
  return credential;
}

function vendorRequestFailed(error) {
  if (error instanceof AppError || error?.code === errorCodes.OUTBOUND_BLOCKED) throw error;
  // Vendor errors can include URLs with credentials or raw response bodies.
  throw new AppError('Vendor request failed', 502, true, errorCodes.APP_ERROR);
}

async function getMerchizeCatalog(vendorId, query = {}) {
  await assertVendorActive(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('MERCHIZE');
  if (!adapter?.fetchCatalog) throw validationError('Merchize catalog adapter is not implemented');
  return adapter.fetchCatalog({ credential: await getMerchizeReadCredential(vendorId), query }).catch(vendorRequestFailed);
}

function parseMerchizeAttributes(attributes = []) {
  let size = '';
  let color = '';
  const rawAttributes = {};
  const otherAttributes = [];

  for (const attr of (Array.isArray(attributes) ? attributes : [])) {
    const attrType = String(attr.type || attr.name || '').trim().toLowerCase();
    const val = String(attr.value_text || attr.value || attr.text || '').trim();
    if (!val) continue;

    rawAttributes[attr.name || attr.type || 'attribute'] = val;

    if (attrType.includes('size') || attrType.includes('dimension')) {
      if (!size) size = val;
    } else if (attrType.includes('color') || attrType.includes('colour')) {
      if (!color) color = val;
    } else {
      otherAttributes.push({ type: attrType, value: val });
    }
  }

  if (!size) {
    const shapeAttr = otherAttributes.find((a) => a.type.includes('shape'));
    if (shapeAttr) {
      size = shapeAttr.value;
      const idx = otherAttributes.indexOf(shapeAttr);
      otherAttributes.splice(idx, 1);
    }
  }

  if (!color && otherAttributes.length > 0) {
    color = otherAttributes.map((a) => a.value).join(' / ');
  }

  if (!size && otherAttributes.length > 1) {
    size = otherAttributes[0].value;
    if (!color) {
      color = otherAttributes.slice(1).map((a) => a.value).join(' / ');
    }
  } else if (!size && otherAttributes.length === 1 && !color) {
    size = otherAttributes[0].value;
  }

  return { size, color, attributes: rawAttributes };
}

async function importMerchizeCatalogProducts({ vendorId, products = [], tierName = 'tier1' } = {}, authContext) {
  if (!vendorId) throw validationError('vendorId is required');
  assertValidObjectId(vendorId, 'vendorId');
  await assertVendorActive(vendorId);

  const flatRows = [];
  const selectedTier = String(tierName || 'tier1').trim().toLowerCase();

  for (const product of products) {
    const productCode = String(product.sku || '').trim();
    const productName = String(product.title || '').trim();
    if (!productCode || !productName) continue;

    const variants = Array.isArray(product.variants) && product.variants.length > 0
      ? product.variants
      : [{ sku: `${productCode}-DEFAULT` }];

    for (const variant of variants) {
      const variantSku = String(variant.sku || '').trim() || `${productCode}-DEFAULT`;

      const { size, color, attributes: variantAttrs } = parseMerchizeAttributes(variant.attributes);

      let baseCostAmount = 0;
      if (Array.isArray(variant.tiers) && variant.tiers.length > 0) {
        const matchedTier = variant.tiers.find((t) => String(t.name || '').trim().toLowerCase() === selectedTier)
          || variant.tiers.find((t) => String(t.name || '').trim().toLowerCase().includes('tier1'))
          || variant.tiers[0];
        if (matchedTier && matchedTier.price !== undefined && matchedTier.price !== null) {
          baseCostAmount = Number(matchedTier.price);
        }
      }

      let domesticEconomyAmount = 0;
      let domesticAdditionalAmount = 0;
      let internationalEconomyAmount = 0;
      let internationalAdditionalAmount = 0;

      if (Array.isArray(variant.shipping_prices)) {
        for (const sp of variant.shipping_prices) {
          const zone = String(sp.to_zone || '').trim().toUpperCase();
          const firstItem = Number(sp.first_item_price ?? sp.first_item ?? 0);
          const additionalItem = Number(sp.additional_item_price ?? sp.additional_item ?? 0);
          if (zone === 'US') {
            domesticEconomyAmount = firstItem;
            domesticAdditionalAmount = additionalItem;
          } else if (zone === 'ROW' || zone === 'ALL' || zone === 'EU') {
            if (!internationalEconomyAmount) {
              internationalEconomyAmount = firstItem;
              internationalAdditionalAmount = additionalItem;
            }
          }
        }
      }

      const printMethod = Array.isArray(product.printing_methods) && product.printing_methods.length > 0
        ? product.printing_methods[0]
        : '';

      flatRows.push({
        code: productCode,
        name: productName,
        size,
        color,
        sku: variantSku,
        costCenterCode: variantSku,
        attributes: variantAttrs,
        baseCostAmount: String(baseCostAmount.toFixed(2)),
        domesticEconomyAmount: String(domesticEconomyAmount.toFixed(2)),
        domesticAdditionalAmount: String(domesticAdditionalAmount.toFixed(2)),
        internationalEconomyAmount: String(internationalEconomyAmount.toFixed(2)),
        internationalAdditionalAmount: String(internationalAdditionalAmount.toFixed(2)),
        printMethod,
        currency: 'USD',
        status: 'ACTIVE',
      });
    }
  }

  const result = await importVendorProductsUnified({ vendorId, rows: flatRows }, authContext);

  await recordVendorOperation({
    action: 'VENDOR_CATALOG_SYNCED',
    entityType: 'VENDOR_PRODUCT',
    entity: `merchize-catalog-import:${vendorId}`,
    authContext,
    metadata: {
      vendorId: String(vendorId),
      providerKey: 'MERCHIZE',
      productCount: products.length,
      importedRows: flatRows.length,
      ...result,
    },
  });

  return result;
}

async function getMangoteeReadCredential(vendorId) {
  const credential = await getVendorIntegrationCredential(vendorId, 'MANGOTEE', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected MangoTee credentials are required');
  return credential;
}

async function twinklprintCredential(vendorId) {
  await assertVendorActive(vendorId);
  const credential = await getVendorIntegrationCredential(vendorId, 'TWINKLPRINT', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected TwinklPrint credentials are required');
  return credential;
}

async function getTwinklprintCatalog(vendorId, query) {
  const adapter = integrationAdapterRegistry.getAdapter('TWINKLPRINT');
  return adapter.fetchCatalog({ credential: await twinklprintCredential(vendorId), query }).catch(vendorRequestFailed);
}

async function syncTwinklprintShipping(productId, catalog, pricing, { apply = false, session } = {}) {
  const product = await assertActiveVendorProduct(productId);
  const vendor = product.vendorId;
  if ((vendor.providerKey || vendor.code) !== 'TWINKLPRINT' || !product.externalProductId || product.name !== catalog?.name) {
    throw validationError('TwinklPrint catalog product mismatch');
  }
  const rates = integrationAdapterRegistry.getAdapter('TWINKLPRINT').shippingRates(catalog, pricing);
  const centers = await costCenterRepository.listByProduct(productId);
  const skus = new Set(catalog.products.filter(row => row.productInfoId === catalog.numb_id).map(row => row.sku));
  const now = new Date();
  const updates = [];
  if (!centers.length || skus.size !== catalog.products.length || skus.size !== centers.length) {
    throw validationError('TwinklPrint SKU coverage mismatch');
  }
  for (const center of centers) {
    if (String(center.vendorId) !== String(vendor._id) || center.sku !== center.code || !skus.delete(center.sku)
      || center.currency !== 'USD' || !center.metadata?.twinklprint) throw validationError('TwinklPrint SKU mismatch');
    const current = selectCostRate(center, now);
    if (Object.entries(rates).every(([key, value]) => isDeepStrictEqual(current[key], value))) continue;
    updates.push({ id: center._id, version: center.__v, sku: center.sku, twinklprint: center.metadata.twinklprint,
      ...rates, costRateHistory: appendCostRate(center, { ...rates, effectiveFrom: now }) });
  }
  const previous = product.metadata?.twinklprint?.shipping;
  if (apply && (updates.length || !isDeepStrictEqual(previous?.rates, rates))) {
    const snapshot = { productInfoId: catalog.numb_id, rates, syncedAt: now };
    const saved = await productRepository.saveTwinklprintShipping(product, snapshot, session);
    if (!saved.matchedCount) throw conflict('TwinklPrint product changed during sync');
    if (updates.length) {
      const written = await costCenterRepository.bulkUpsertTwinklprint(vendor._id, productId, updates, session);
      if (written.matchedCount !== updates.length) throw conflict('TwinklPrint SKU changed during sync');
    }
  }
  return { code: product.code, total: centers.length, changed: updates.length, ...rates };
}

async function saveTwinklprintRows(vendorId, productId, rows, {
  pricesOnly = false, usePaidSecondSide = false, usePaidSleeveArea = false, shipping,
} = {}) {
  const centers = await costCenterRepository.listByProduct(productId);
  const byCode = new Map(centers.map(center => [center.code, center]));
  const now = new Date();
  const updates = [];
  for (const row of rows) {
    const center = byCode.get(row.sku);
    if (pricesOnly && center?.sku !== row.sku) continue;
    if (pricesOnly && center.metadata?.twinklprint?.printTech !== row.twinklprint.printTech) {
      throw validationError('TwinklPrint print technology changed. Sync the product catalog before updating prices');
    }
    const update = pricesOnly ? { sku: row.sku, twinklprint: row.twinklprint } : { ...row };
    const fees = twinklprintFees(row.twinklprint);
    const amounts = fees.find(fee => fee.name === 'Second Side')?.amounts || [];
    // Some price lists include both free and paid options with no eligibility rule.
    const choices = usePaidSecondSide && amounts.length > 1 ? amounts.filter(amount => amount > 0) : amounts;
    const sleeveChoices = usePaidSleeveArea
      ? fees.find(fee => fee.name === 'Sleeve Area')?.amounts.filter(amount => amount > 0) || [] : [];
    const rate = { baseCostAmount: row.baseCostAmount, currency: row.currency };
    if (!center && shipping?.rates) {
      for (const field of ['domesticShipping', 'priorityShipping']) {
        const saved = shipping.rates[field];
        if (saved && [saved.economyAmount, saved.additionalAmount].every(n => Number.isSafeInteger(n) && n >= 0)) {
          rate[field] = { economyAmount: saved.economyAmount, additionalAmount: saved.additionalAmount };
        }
      }
    }
    const current = center && selectCostRate(center, now);
    const currentCosts = current?.additionalCosts;
    if (choices.length === 1 && choices[0] !== currentCosts?.twoSidedPrintAmount) {
      rate.additionalCosts = { ...currentCosts, twoSidedPrintAmount: choices[0] };
    }
    if (sleeveChoices.length === 1 && sleeveChoices[0] !== currentCosts?.twoPositionPrintAmount) {
      rate.additionalCosts = { ...currentCosts, ...rate.additionalCosts, twoPositionPrintAmount: sleeveChoices[0] };
    }
    if (center) {
      update.id = center._id;
      update.version = center.__v;
      if (rate.additionalCosts || current.baseCostAmount !== rate.baseCostAmount || current.currency !== rate.currency) {
        update.costRateHistory = appendCostRate(center, { ...rate, effectiveFrom: now });
      }
    }
    updates.push({ ...update, ...rate });
  }
  let created = 0;
  let updated = 0;
  for (let i = 0; i < updates.length; i += 500) {
    const batch = updates.slice(i, i + 500);
    const saved = await costCenterRepository.bulkUpsertTwinklprint(vendorId, productId, batch);
    if (saved.matchedCount + saved.upsertedCount !== batch.length) throw conflict('TwinklPrint prices changed during sync. Reload and retry');
    created += saved.upsertedCount;
    updated += saved.modifiedCount;
  }
  const matched = new Set(updates.map(row => row.sku));
  return { created, updated, total: centers.length, matched: matched.size,
    missing: centers.filter(row => !matched.has(row.code)).map(row => row.sku || row.code) };
}

async function importTwinklprintCatalogProducts({ vendorId, products }, authContext) {
  const credential = await twinklprintCredential(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('TWINKLPRINT');
  const result = { total: 0, created: 0, createdProducts: 0, updatedProducts: 0, createdCostCenters: 0, updatedCostCenters: 0, failed: [] };
  for (const { id } of products) {
    const { rows, twinklprint, ...fields } = await adapter.fetchProduct(credential, id);
    const code = normalizeCode(id);
    const previous = await productRepository.findByCode({ vendorId, code, includeInactive: true });
    const shipping = previous?.metadata?.twinklprint?.shipping;
    if (shipping) twinklprint.shipping = shipping;
    const patch = { ...fields, metadata: { ...previous?.metadata, twinklprint } };
    const product = previous
      ? await updateVendorProduct(previous._id, patch, authContext)
      : await createVendorProduct({ vendorId, code, ...patch }, authContext);
    if (previous) result.updatedProducts++;
    else result.createdProducts++;
    const saved = await saveTwinklprintRows(vendorId, product.id, rows, { shipping });
    result.createdCostCenters += saved.created;
    result.updatedCostCenters += saved.updated;
    result.total += rows.length;
  }
  result.created = result.createdProducts + result.createdCostCenters;
  await recordVendorOperation({
    action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT', entity: 'twinklprint-catalog-import:' + vendorId, authContext,
    metadata: { vendorId: String(vendorId), providerKey: 'TWINKLPRINT', total: result.total, productCount: products.length },
  });
  return result;
}

async function getBurgerprintsCatalog(vendorId, query = {}) {
  await assertVendorActive(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('BURGERPRINTS');
  if (process.env.APP_ENV === 'development') {
    const config = await integrationRepository.findByVendorId(vendorId);
    if (config?.status !== vendorIntegrationStatuses.CONNECTED
      || normalizeCode(config.adapterKey || config.providerKey) !== 'BURGERPRINTS') {
      throw validationError('Connected BurgerPrints integration is required');
    }
    return adapter.fetchCatalog({ query }).catch(vendorRequestFailed);
  }

  const credential = await getVendorIntegrationCredential(vendorId, 'BURGERPRINTS', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected BurgerPrints credentials are required');
  return adapter.fetchCatalog({ credential, query }).catch(vendorRequestFailed);
}

async function resolveBurgerprintsCatalogSkus(credential, items) {
  if (items.some(({ productId, sku }) => !productId || !sku)) {
    throw validationError('BurgerPrints product code and catalog SKU are required for each item');
  }

  const adapter = integrationAdapterRegistry.getAdapter('BURGERPRINTS');
  const productIds = [...new Set(items.map(({ productId }) => productId))];
  const productSkus = await Promise.all(productIds.map(async (productId) => {
    const product = await adapter.fetchProduct({ credential, productId });
    return [productId, new Set(product.variations.map((variant) => variant.sku).filter(Boolean))];
  }));
  const skusByProduct = new Map(productSkus);

  return items.map(({ productId, sku }) => {
    const normalizedSku = normalizeCode(sku);
    const matches = [...skusByProduct.get(productId)].filter((candidate) => normalizeCode(candidate) === normalizedSku);
    if (matches.length !== 1) {
      const reason = matches.length ? 'ambiguous' : 'not found';
      throw validationError(`BurgerPrints catalog SKU ${sku} is ${reason} for product ${productId}`);
    }
    return matches[0];
  });
}

async function importBurgerprintsCatalogProducts({ vendorId, products = [] }, authContext) {
  await assertVendorActive(vendorId);
  const credential = await getVendorIntegrationCredential(vendorId, 'BURGERPRINTS', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected BurgerPrints credentials are required');
  const adapter = integrationAdapterRegistry.getAdapter('BURGERPRINTS');
  const rows = [];
  for (const product of products) {
    const detail = await adapter.fetchProduct({ credential, productId: product.id });
    if (!detail.short_code || !detail.name || !detail.variations.length) throw validationError('BurgerPrints product has no usable variations');
    const methods = await adapter.fetchFacilityPrintMethods(detail.short_code).catch(() => {
      logger.warn('burgerprints_facility_catalog_unavailable', { productCode: detail.short_code });
      return new Map();
    });
    const imageUrl = typeof detail.url === 'string' && URL.canParse(detail.url)
      && new URL(detail.url).protocol === 'https:' ? detail.url : null;
    for (const variant of detail.variations) {
      if (!variant.sku || variant.price === undefined || variant.price === null || variant.price === '') throw validationError('BurgerPrints variation is missing SKU or price');
      const price = Number(variant.price);
      if (!Number.isFinite(price) || price < 0) throw validationError('BurgerPrints variation has an invalid price');
      rows.push({ code: detail.short_code, name: detail.name, sku: variant.sku, costCenterCode: variant.sku,
        size: variant.size || '', color: variant.color || '', baseCostAmount: price.toFixed(2), currency: 'USD',
        imageUrl, partnerId: variant.partner_id, partnerName: variant.partner_name,
        facilityPrintMethod: methods.get(variant.partner_id) });
    }
  }
  const result = { total: rows.length, created: 0, createdProducts: 0, updatedProducts: 0, createdCostCenters: 0, updatedCostCenters: 0, failed: [] };
  const groups = new Map();
  for (const row of rows) {
    const code = normalizeCode(row.code);
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(row);
  }
  for (const variants of groups.values()) {
    if (new Set(variants.map((row) => normalizeCode(row.sku))).size !== variants.length) throw validationError('BurgerPrints product contains duplicate SKUs');
  }
  for (const [code, variants] of groups) {
    const first = await importVendorProductsUnified({ vendorId, rows: [variants[0]] }, authContext);
    for (const key of ['createdProducts', 'updatedProducts', 'createdCostCenters', 'updatedCostCenters']) result[key] += first[key];
    result.failed.push(...first.failed);
    if (first.failed.length) continue;
    const product = await productRepository.findByCode({ vendorId, code, includeInactive: true });
    if (!product) throw validationError('BurgerPrints imported product was not found');
    if (!product.imageUrl && variants[0].imageUrl) {
      await updateVendorProduct(product._id || product.id, { imageUrl: variants[0].imageUrl }, authContext);
    }
    for (let i = 1; i < variants.length; i += 500) {
      const batch = variants.slice(i, i + 500).map((row) => ({ code: normalizeCode(row.sku), name: `${row.name} - ${[row.size, row.color].filter(Boolean).join(' / ')}`,
        sku: row.sku, size: row.size, color: row.color, baseCostAmount: Math.round(Number(row.baseCostAmount) * 100) }));
      const saved = await costCenterRepository.bulkUpsertBurgerprints(vendorId, product._id || product.id, batch);
      result.createdCostCenters += saved.upsertedCount;
      result.updatedCostCenters += saved.modifiedCount;
    }
    await costCenterRepository.updateBurgerprintsFacilities(vendorId, product._id || product.id,
      variants.map((row) => ({ ...row, printMethod: row.facilityPrintMethod })));
    try {
      await syncBurgerprintsShipping({ _id: product._id || product.id, code }, adapter);
    } catch {
      logger.warn('burgerprints_shipping_sync_unavailable', { productCode: code });
    }
  }
  result.created = result.createdProducts + result.createdCostCenters;
  await recordVendorOperation({ action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT_IMPORT',
    entity: `burgerprints-catalog-import:${vendorId}`, authContext,
    metadata: { vendorId: String(vendorId), providerKey: 'BURGERPRINTS', total: result.total,
      createdProducts: result.createdProducts, updatedProducts: result.updatedProducts,
      createdCostCenters: result.createdCostCenters, updatedCostCenters: result.updatedCostCenters, failedCount: result.failed.length } });
  return result;
}

async function getMangoteeCatalog(vendorId, query = {}) {
  await assertVendorActive(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('MANGOTEE');
  if (!adapter?.fetchCatalog) throw validationError('MangoTee catalog adapter is not implemented');
  return adapter.fetchCatalog({ credential: await getMangoteeReadCredential(vendorId), query }).catch(vendorRequestFailed);
}

async function importMangoteeCatalogProducts({ vendorId, products = [] } = {}, authContext) {
  if (!vendorId) throw validationError('vendorId is required');
  assertValidObjectId(vendorId, 'vendorId');
  await assertVendorActive(vendorId);

  const credential = await getMangoteeReadCredential(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('MANGOTEE');
  const flatRows = [];

  for (const product of products) {
    const productId = String(product.id || '').trim();
    const productCode = String(product.sku || product.id || '').trim();
    const productName = String(product.name || product.title || '').trim();
    if (!productCode || !productName) continue;

    let variations = Array.isArray(product.variations) && product.variations.length > 0
      ? product.variations
      : Array.isArray(product.variants) && product.variants.length > 0
        ? product.variants
        : null;

    if (!variations && adapter?.fetchVariations && productId) {
      try {
        const varResponse = await adapter.fetchVariations({
          credential,
          productId,
          productName,
          page: 1,
          limit: 200,
        });
        variations = Array.isArray(varResponse?.items) ? varResponse.items : [];
      } catch (_) {
        variations = [];
      }
    }

    if (!variations || variations.length === 0) {
      variations = [{
        sku: `${productCode}-DEFAULT`,
        size: '',
        color: '',
        price: product.base_price || 0,
      }];
    }

    for (const variant of variations) {
      const variantSku = String(variant.sku || '').trim() || `${productCode}-${variant.id || 'DEFAULT'}`;
      let size = String(variant.size || '').trim();
      let color = String(variant.color || '').trim();
      const variantAttrs = {};

      if (variant.attributes && typeof variant.attributes === 'object' && !Array.isArray(variant.attributes)) {
        Object.assign(variantAttrs, variant.attributes);
      }
      const line = mangoteeLineName(variant.production_line);
      if (line) variantAttrs.production_line = line;

      if (!color) {
        const fallback = String(variant.type || variant.style || variant.label || variant.material || '').trim();
        if (fallback) color = fallback;
      }

      const baseCostAmount = Number(variant.price || product.base_price || 0);

      const technology = normalizeCode(variantAttrs.print_tech || product.attributes?.print_technology);
      const printMethod = printMethodValues.includes(technology) ? technology : undefined;

      let domesticEconomyAmount = '4.75';
      let domesticAdditionalAmount = '2.40';
      let internationalEconomyAmount = '4.75';
      let internationalAdditionalAmount = '2.40';

      if (Array.isArray(variant.shipping_prices) && variant.shipping_prices.length > 0) {
        for (const sp of variant.shipping_prices) {
          const zone = String(sp.to_zone || sp.zone || '').trim().toUpperCase();
          if (zone === 'US') {
            domesticEconomyAmount = String(Number(sp.first_item || 4.75).toFixed(2));
            domesticAdditionalAmount = String(Number(sp.additional_item || 2.40).toFixed(2));
          } else if (zone === 'ROW' || zone === 'ALL' || zone === 'EU') {
            internationalEconomyAmount = String(Number(sp.first_item || 4.75).toFixed(2));
            internationalAdditionalAmount = String(Number(sp.additional_item || 2.40).toFixed(2));
          }
        }
      }

      flatRows.push({
        code: productCode,
        name: productName,
        externalProductId: productId,
        size,
        color,
        sku: variantSku,
        costCenterCode: variantSku,
        attributes: variantAttrs,
        baseCostAmount: String(baseCostAmount.toFixed(2)),
        domesticEconomyAmount,
        domesticAdditionalAmount,
        internationalEconomyAmount,
        internationalAdditionalAmount,
        printMethod,
        currency: String(variant.currency || product.currency || 'USD').toUpperCase(),
        status: variant.is_available === false ? 'INACTIVE' : 'ACTIVE',
      });
    }
  }

  const result = await importVendorProductsUnified({ vendorId, rows: flatRows }, authContext);

  await recordVendorOperation({
    action: 'VENDOR_CATALOG_SYNCED',
    entityType: 'VENDOR_PRODUCT',
    entity: `mangotee-catalog-import:${vendorId}`,
    authContext,
    metadata: {
      vendorId: String(vendorId),
      providerKey: 'MANGOTEE',
      productCount: products.length,
      importedRows: flatRows.length,
      ...result,
    },
  });

  return result;
}

async function getPrintwayReadCredential(vendorId) {
  const credential = await getVendorIntegrationCredential(vendorId, 'PRINTWAY', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected Printway credentials are required');
  return credential;
}

async function getPrintwayCatalog(vendorId, query = {}) {
  await assertVendorActive(vendorId);
  const adapter = integrationAdapterRegistry.getAdapter('PRINTWAY');
  if (!adapter?.fetchCatalog) throw validationError('Printway catalog adapter is not implemented');
  return adapter.fetchCatalog({ credential: await getPrintwayReadCredential(vendorId), query }).catch(vendorRequestFailed);
}

function parsePrintwayAttributes(variant = {}) {
  let size = '';
  let color = '';
  const rawAttributes = {};
  const otherAttributes = [];

  if (Array.isArray(variant.attributes)) {
    for (const attr of variant.attributes) {
      const attrName = String(attr.name || attr.title || '').trim().toLowerCase();
      const val = String(attr.value || attr.text || '').trim();
      if (!val) continue;

      rawAttributes[attr.name || attr.title || 'attribute'] = val;

      if (attrName.includes('size') || attrName.includes('dimension')) {
        if (!size) size = val;
      } else if (attrName.includes('color') || attrName.includes('colour')) {
        if (!color) color = val;
      } else {
        otherAttributes.push({ type: attrName, value: val });
      }
    }
  }

  if (!size) {
    const shapeAttr = otherAttributes.find((a) => a.type.includes('shape'));
    if (shapeAttr) {
      size = shapeAttr.value;
      const idx = otherAttributes.indexOf(shapeAttr);
      otherAttributes.splice(idx, 1);
    }
  }

  if (!color && otherAttributes.length > 0) {
    color = otherAttributes.map((a) => a.value).join(' / ');
  }

  if ((!size || !color) && variant.variant_title) {
    const parts = String(variant.variant_title).split('/').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      if (!color) color = parts[0];
      if (!size) size = parts[1];
    } else if (parts.length === 1 && !size) {
      size = parts[0];
    }
  }
  return { size, color, attributes: rawAttributes };
}

function normalizePrintwayPrintMethod(productName = '', categories = []) {
  const catNames = Array.isArray(categories) ? categories.map((c) => c?.name || c?.slug || '').join(' ') : '';
  const text = `${productName} ${catNames}`.toUpperCase();
  if (text.includes('DTG')) return 'DTG';
  if (text.includes('DTF')) return 'DTF';
  if (text.includes('SUBLIMATION') || text.includes('ALL OVER PRINT') || text.includes('AOP')) return 'SUBLIMATION';
  if (text.includes('EMBROIDERY')) return 'EMBROIDERY';
  return 'OTHER';
}

async function importPrintwayCatalogProducts({
  vendorId,
  products = [],
  tierName = 'tier',
  preferredLocation = 'US',
  fetchShipping = true,
} = {}, authContext) {
  if (!vendorId) throw validationError('vendorId is required');
  assertValidObjectId(vendorId, 'vendorId');
  await assertVendorActive(vendorId);

  let credential = null;
  if (fetchShipping) {
    try {
      credential = await getPrintwayReadCredential(vendorId);
    } catch (_) {
      credential = null;
    }
  }
  const adapter = integrationAdapterRegistry.getAdapter('PRINTWAY');
  const selectedTier = String(tierName || 'tier').trim().toLowerCase();
  const targetLocation = String(preferredLocation || 'US').trim().toUpperCase();

  const shippingMap = new Map();
  if (credential && adapter?.fetchShippingMethods) {
    const allVariantIds = [];
    for (const product of products) {
      for (const variant of product.variants || []) {
        if (variant.variant_id) allVariantIds.push(String(variant.variant_id));
      }
    }
    const chunkSize = 50;
    for (let i = 0; i < allVariantIds.length; i += chunkSize) {
      const chunk = allVariantIds.slice(i, i + chunkSize);
      try {
        const shippingData = await adapter.fetchShippingMethods({
          credential,
          variantIds: chunk,
        });
        for (const item of (Array.isArray(shippingData) ? shippingData : [])) {
          const vId = String(item.variant_id || item.variantId || '');
          if (!vId) continue;
          let domesticEconomy = 0;
          let domesticAdditional = 0;
          let internationalEconomy = 0;
          let internationalAdditional = 0;

          const locations = Array.isArray(item.locations) ? item.locations : [];
          for (const loc of locations) {
            const prodLocations = Array.isArray(loc.product_location) ? loc.product_location : [];
            for (const pl of prodLocations) {
              const services = Array.isArray(pl.shipping_services) ? pl.shipping_services : [];
              for (const svc of services) {
                const code = String(svc.shipping_code || '').toUpperCase();
                const name = String(svc.shipping_name || '').toUpperCase();
                if (code === 'US' || name.includes('US STANDARD')) {
                  domesticEconomy = Number(svc.shipping_fee || 0);
                  domesticAdditional = Number(svc.shipping_extra_fee || 0);
                } else if (code === 'ITN' || code === 'UKSTD' || name.includes('INTERNATIONAL') || name.includes('STANDARD')) {
                  if (!internationalEconomy) {
                    internationalEconomy = Number(svc.shipping_fee || 0);
                    internationalAdditional = Number(svc.shipping_extra_fee || 0);
                  }
                }
              }
            }
          }

          shippingMap.set(vId, {
            domesticEconomy,
            domesticAdditional,
            internationalEconomy,
            internationalAdditional,
          });
        }
      } catch (_) {
        // Continue gracefully on shipping fetch error
      }
    }
  }

  const flatRows = [];

  for (const product of products) {
    const productCode = String(product.code || '').trim();
    const productName = String(product.product_name || '').trim();
    if (!productCode || !productName) continue;

    const variants = Array.isArray(product.variants) && product.variants.length > 0
      ? product.variants
      : [{ item_sku: `${productCode}-DEFAULT` }];

    const printMethod = normalizePrintwayPrintMethod(productName, product.categories || []);

    for (const variant of variants) {
      const variantSku = String(variant.item_sku || variant.sku || '').trim() || `${productCode}-DEFAULT`;
      const { size, color, attributes: variantAttrs } = parsePrintwayAttributes(variant);

      let baseCostAmount = 0;
      const locations = Array.isArray(variant.locations) ? variant.locations : [];
      const matchedLoc = locations.find((l) => String(l.made_in_location || l.code || '').toUpperCase() === targetLocation)
        || locations[0];

      if (matchedLoc) {
        if (selectedTier === 'base') {
          baseCostAmount = Number(matchedLoc.base_cost ?? matchedLoc.tier_cost ?? 0);
        } else {
          baseCostAmount = Number(matchedLoc.tier_cost ?? matchedLoc.base_cost ?? 0);
        }
      }

      const shipping = shippingMap.get(String(variant.variant_id)) || {
        domesticEconomy: 0,
        domesticAdditional: 0,
        internationalEconomy: 0,
        internationalAdditional: 0,
      };

      flatRows.push({
        code: productCode,
        name: productName,
        size,
        color,
        sku: variantSku,
        costCenterCode: variantSku,
        attributes: variantAttrs,
        baseCostAmount: String(baseCostAmount.toFixed(2)),
        domesticEconomyAmount: String(shipping.domesticEconomy.toFixed(2)),
        domesticAdditionalAmount: String(shipping.domesticAdditional.toFixed(2)),
        internationalEconomyAmount: String(shipping.internationalEconomy.toFixed(2)),
        internationalAdditionalAmount: String(shipping.internationalAdditional.toFixed(2)),
        printMethod,
        currency: 'USD',
        status: variant.availability === 'out_of_stock' ? 'INACTIVE' : 'ACTIVE',
      });
    }
  }

  const result = await importVendorProductsUnified({ vendorId, rows: flatRows }, authContext);

  await recordVendorOperation({
    action: 'VENDOR_CATALOG_SYNCED',
    entityType: 'VENDOR_PRODUCT',
    entity: `printway-catalog-import:${vendorId}`,
    authContext,
    metadata: {
      vendorId: String(vendorId),
      providerKey: 'PRINTWAY',
      productsCount: products.length,
      rowsCount: flatRows.length,
      ...result,
    },
  });

  return result;
}

function isBeefulVendor(vendor) {
  return vendor?.providerKey === 'BEEFUL' || vendor?.code === 'BEEFUL';
}

const beefulInventory = new Map();

function loadBeefulInventory(vendorId, fresh = false) {
  const id = String(vendorId);
  const cached = beefulInventory.get(id);
  if (!fresh && cached?.expiresAt > Date.now()) return cached.promise;
  const entry = { expiresAt: Date.now() + 5 * 60_000 };
  entry.promise = getBeefulCredential(id)
    .then(credential => integrationAdapterRegistry.getAdapter('BEEFUL').fetchInventory(credential))
    .catch(error => {
      entry.expiresAt = Date.now() + 30_000;
      logger.warn('beeful_stock_unavailable', { vendorId: id, errorCode: error.code });
      throw error;
    });
  beefulInventory.set(id, entry);
  return entry.promise;
}

async function beefulStock(vendorId, fresh = false) {
  try {
    return (await loadBeefulInventory(vendorId, fresh)).stock;
  } catch (error) {
    if (fresh) throw error;
    return new Map();
  }
}

async function availableBeefulSkus(vendorId) {
  const stock = await beefulStock(vendorId);
  return [...stock.keys()].filter(sku => stock.get(sku) > 0);
}

async function getBeefulProducts(vendorId) {
  const { styles } = await loadBeefulInventory(vendorId, true);
  const items = [...styles].map(([id, rows]) => ({
    id, name: rows[0].name, brand: rows.find(row => row.brand)?.brand || null,
    total: rows.length, inStock: rows.filter(row => row.stock > 0).length,
  }));
  return { items: items.sort((a, b) => a.id.localeCompare(b.id)) };
}

async function importBeefulCatalogProducts({ vendorId, styles }, authContext) {
  const inventory = await loadBeefulInventory(vendorId, true);
  const existing = await productRepository.findBeefulProducts(vendorId, styles);
  const selection = styles.map(style => {
    const rows = inventory.styles.get(style);
    if (!rows?.length) throw validationError('Unknown BeeFul style ' + style);
    const code = 'PRODUCT_' + style;
    const matches = existing.filter(product => product.externalProductId === style || product.code === code);
    const product = matches[0];
    if (matches.length > 1 || (product?.externalProductId && product.externalProductId !== style)) {
      throw conflict('Conflicting BeeFul product for style ' + style);
    }
    return { style, code, product, rows };
  });
  const result = { total: 0, created: 0, createdProducts: 0, updatedProducts: 0, createdCostCenters: 0, updatedCostCenters: 0, failed: [] };
  for (const { style, code, product, rows } of selection) {
    const productId = product?._id || (await createVendorProduct({
      vendorId, code, name: rows[0].name, externalProductId: style, currency: 'USD',
    }, authContext)).id;
    if (product) {
      if (!product.externalProductId) await updateVendorProduct(productId, { externalProductId: style }, authContext);
      result.updatedProducts++;
    } else result.createdProducts++;
    const variants = rows.map(row => ({
      sku: row.sku, size: row.size, color: row.color, name: row.name + ' - ' + row.size + ' / ' + row.color,
      beeful: { variantId: row.variant_id, stock: row.stock, style, brand: row.brand, productCode: row.productCode,
        colorCode: row.colorCode, hex: row.hex, weight: row.weight, weightUnit: row.weight_unit,
        width: row.width, height: row.height, length: row.length, dimensionUnit: row.dimension_unit },
    }));
    const saved = await costCenterRepository.bulkUpsertBeeful(vendorId, productId, variants);
    result.createdCostCenters += saved.upsertedCount;
    result.updatedCostCenters += saved.matchedCount;
    result.total += variants.length;
  }
  result.created = result.createdProducts + result.createdCostCenters;
  await recordVendorOperation({ action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT',
    entity: 'beeful-catalog-import:' + vendorId, authContext,
    metadata: { vendorId, providerKey: 'BEEFUL', styles, total: result.total } });
  return result;
}

async function getBeefulCredential(vendorId) {
  await assertVendorActive(vendorId);
  const credential = await getVendorIntegrationCredential(vendorId, 'BEEFUL', { refreshIfExpiring: false });
  if (!credential) throw validationError('Connected BeeFul credentials are required');
  return credential;
}

async function assertBeefulStock(credential, lines) {
  const adapter = integrationAdapterRegistry.getAdapter('BEEFUL');
  const inventory = await adapter.fetchInventory(credential);
  adapter.assertStock(inventory.stock, lines);
}

async function createBeefulOrder(credential, payload) {
  return integrationAdapterRegistry.getAdapter('BEEFUL').createOrder(credential, payload);
}

function getBeefulSubmittedOrder(externalId, options) {
  return integrationAdapterRegistry.getAdapter('BEEFUL').fetchSubmittedOrder(externalId, options);
}

async function getBeefulCatalog(vendorId, query = {}) {
  const credential = await getBeefulCredential(vendorId);
  return integrationAdapterRegistry.getAdapter('BEEFUL').fetchCatalog({ credential, query });
}

async function getBeefulOrder(vendorId, orderNumber) {
  const credential = await getBeefulCredential(vendorId);
  const order = await integrationAdapterRegistry.getAdapter('BEEFUL').fetchOrder({ credential, orderNumber });
  if (!order) throw notFound('BeeFul order not found');
  return toBeefulOrderDto(order);
}

async function getLenfulCatalog(vendorId, query = {}) {
  const adapter = integrationAdapterRegistry.getAdapter('LENFUL');
  if (!adapter?.fetchCatalog) throw validationError('Lenful catalog adapter is not implemented');
  return adapter.fetchCatalog({ credential: await getLenfulReadCredential(vendorId), query }).catch(vendorRequestFailed);
}

async function getLenfulTracking(vendorId, externalOrderId) {
  const adapter = integrationAdapterRegistry.getAdapter('LENFUL');
  if (!adapter?.fetchTracking) throw validationError('Lenful tracking adapter is not implemented');
  return adapter.fetchTracking({ credential: await getLenfulReadCredential(vendorId), externalOrderId }).catch(vendorRequestFailed);
}

async function getLenfulOrder(vendorId, orderNumber) {
  const adapter = integrationAdapterRegistry.getAdapter('LENFUL');
  if (!adapter?.fetchOrder) throw validationError('Lenful order adapter is not implemented');
  const order = await adapter.fetchOrder({ credential: await getLenfulReadCredential(vendorId), orderNumber }).catch(vendorRequestFailed);
  if (!order) throw notFound('Lenful order not found');
  return toLenfulOrderDto(order);
}

async function getVendorProductionLines(vendorId, providerKey) {
  const credential = await getVendorIntegrationCredential(vendorId, providerKey, { refreshIfExpiring: false });
  const adapter = integrationAdapterRegistry.getAdapter(providerKey);
  if (!adapter?.fetchProductionLines) throw validationError('Production line lookup is not supported for this vendor');
  if (!credential) throw validationError('Connected vendor credentials are required');
  return adapter.fetchProductionLines({ credential }).catch(vendorRequestFailed);
}

async function readCredentialResponse(request, failureMessage) {
  const response = await request.catch(vendorRequestFailed);
  const body = await response.json().catch(() => null);
  if (response.status >= 500 || (response.ok && !body)) vendorRequestFailed();
  if (!response.ok || body.success === false) throw conflict(failureMessage);
  return body;
}

async function requestCredentialRefresh(config) {
  const baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');
  const providerKey = normalizeCode(config.adapterKey || config.providerKey);
  if (providerKey === 'PRINTWAY') {
    const refreshToken = decryptSecret(config.refreshTokenEncrypted);
    if (!refreshToken) throw validationError('Printway refresh token is not configured');
    const url = new URL(`${baseUrl}/auth/refresh-token`);
    url.searchParams.set('refresh_token', refreshToken);
    const body = await readCredentialResponse(fetch(url), 'Printway token refresh failed');
    return {
      accessToken: body.access_token || body.accessToken || body.data?.access_token || body.data?.token,
      expiresAt: body.expires_at || body.expiresAt || body.data?.expires_at || null,
    };
  }

  if (providerKey === 'LENFUL') {
    const username = decryptSecret(config.usernameEncrypted);
    const password = decryptSecret(config.passwordEncrypted);
    if (!username || !password) throw validationError('Lenful username/password is not configured');
    const params = new URLSearchParams({ user_name: username, password });
    const request = fetch(`${baseUrl}/seller/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const body = await readCredentialResponse(request, 'Lenful login failed');
    return {
      accessToken: body.access_token || body.accessToken || body.token || body.data?.access_token || body.data?.token,
      expiresAt: body.expires_at || body.expiresAt || body.data?.expires_at || null,
    };
  }

  throw validationError(`Credential verification is not supported for ${providerKey}`);
}

async function refreshIntegrationConfig(config, authContext = { system: true }) {
  const refreshed = await requestCredentialRefresh(config);
  if (!refreshed.accessToken) throw conflict('Vendor credential refresh did not return an access token');

  const updated = await integrationRepository.update(config._id || config.id, {
    accessTokenEncrypted: encryptSecret(refreshed.accessToken),
    expiresAt: refreshed.expiresAt || null,
    status: vendorIntegrationStatuses.CONNECTED,
    lastCheckedAt: new Date(),
    lastError: null,
  });
  await recordVendorOperation({
    action: 'VENDOR_INTEGRATION_CREDENTIAL_ROTATED',
    entityType: 'VENDOR_INTEGRATION_CONFIG',
    entity: updated,
    authContext,
    changes: { fields: ['accessTokenEncrypted', 'expiresAt', 'status', 'lastCheckedAt'] },
    metadata: { vendorId: String(updated.vendorId?._id || updated.vendorId), providerKey: updated.providerKey },
  });

  return {
    providerKey: normalizeCode(updated.adapterKey || updated.providerKey),
    vendorId: String(updated.vendorId?._id || updated.vendorId),
    baseUrl: updated.baseUrl,
    authType: updated.authType,
    accessToken: refreshed.accessToken,
    expiresAt: updated.expiresAt || null,
    status: updated.status,
    metadata: updated.metadata || {},
  };
}

async function refreshVendorIntegrationCredential(providerKey, authContext) {
  const config = await findIntegrationConfigByProvider(providerKey);
  if (!config) throw notFound('Vendor integration config not found');
  return refreshIntegrationConfig(config, authContext);
}

async function refreshVendorIntegrationCredentialForVendor(vendorId, providerKey, authContext) {
  assertValidObjectId(vendorId, 'vendorId');
  const config = await integrationRepository.findByVendorId(vendorId);
  if (!config) throw notFound('Vendor integration config not found');
  if (providerKey && normalizeCode(config.adapterKey || config.providerKey) !== normalizeCode(providerKey)) {
    throw validationError('Provider key does not match vendor integration config');
  }
  return refreshIntegrationConfig(config, authContext);
}

async function getVendorById(vendorId, { includeInactive = false } = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  const vendor = await vendorRepository.findById(vendorId);
  if (!vendor) return null;
  if (!includeInactive && vendor.status !== recordStatuses.ACTIVE) return null;
  return vendor;
}

async function findVendorByCode(code, { includeInactive = false } = {}) {
  const vendor = await vendorRepository.findByCode(normalizeCode(code));
  if (!vendor) return null;
  if (!includeInactive && vendor.status !== recordStatuses.ACTIVE) return null;
  return vendor;
}

async function findVendorByLegacyId(legacyId) {
  return vendorRepository.findByLegacyId(legacyId);
}

async function attachCostCenterCounts(products = []) {
  return Promise.all(products.map(async (product) => ({
    product,
    costCenterCount: await costCenterRepository.countByProduct(product._id || product.id),
  })));
}

async function listVendorProducts(query = {}) {
  const result = await productRepository.list(query);
  const productsWithCounts = await attachCostCenterCounts(result.items);
  return toPaginatedResponse({
    ...result,
    items: productsWithCounts,
  }, ({ product, costCenterCount }) => toVendorProductDto(product, { costCenterCount }));
}

async function* exportProductBatches(filters) {
  let batch = [];
  for await (const product of await productRepository.cursorAllForExport(filters)) {
    batch.push(product);
    if (batch.length === 100) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

function catalogCsvRow(product, costCenter = {}) {
  const cells = [
    product.vendorId?.code, toId(product), toId(product.productTypeGroupId), product.code, product.name,
    product.externalProductId, product.imageUrl, product.productUrl, product.designTemplateUrl,
    product.minProductionDays, product.maxProductionDays, product.baseCostAmount, product.currency, product.status,
    toId(costCenter._id), costCenter.code, costCenter.name, costCenter.sku, costCenter.lngCode,
    costCenter.vendorSize, costCenter.vendorColor, costCenter.standardSize, costCenter.standardColor,
    costCenter.printMethod, costCenter.weight, costCenter.weightUnit, costCenter.width, costCenter.length,
    costCenter.height, costCenter.dimensionUnit, costCenter.baseCostAmount, costCenter.currency,
    costCenter.domesticShipping?.economyAmount, costCenter.domesticShipping?.additionalAmount,
    costCenter.internationalShipping?.economyAmount, costCenter.internationalShipping?.additionalAmount,
    costCenter.priorityShipping?.economyAmount, costCenter.priorityShipping?.additionalAmount,
    costCenter.importTaxAmount, costCenter.additionalCosts?.embroideryAmount,
    costCenter.additionalCosts?.twoSidedPrintAmount, costCenter.additionalCosts?.twoPositionPrintAmount,
    costCenter.status,
  ];
  return `${cells.map(csvCell).join(',')}\n`;
}

async function* exportVendorCatalog(filters = {}) {
  yield `\uFEFF${catalogCsvHeaders.map(csvCell).join(',')}\n`;
  for await (const products of exportProductBatches(filters)) {
    const costCenters = costCenterRepository.cursorAllForExport(products.map((product) => product._id));
    try {
      let costCenter = await costCenters.next();
      for (const product of products) {
        const productId = toId(product);
        if (toId(costCenter?.vendorProductId) !== productId) {
          yield catalogCsvRow(product);
          continue;
        }
        while (costCenter && toId(costCenter.vendorProductId) === productId) {
          yield catalogCsvRow(product, costCenter);
          costCenter = await costCenters.next();
        }
      }
    } finally {
      await costCenters.close?.();
    }
  }
}

async function resolveCsvProduct(row, vendorId, lookup) {
  let product;
  if (row.productId) {
    product = await lookup(`product:${row.productId}`, () => productRepository.findById(row.productId));
    if (!product) throw notFound('Vendor product not found');
    if (row.productCode && row.productCode !== product.code) throw validationError('productCode does not match productId');
  }
  const id = vendorId || toId(product?.vendorId);
  if (!id && !row.vendorCode) throw validationError('vendorCode or vendorId is required');
  const vendor = row.vendorCode
    ? await lookup(`vendorCode:${row.vendorCode}`, () => vendorRepository.findByCode(row.vendorCode))
    : await lookup(`vendor:${id}`, () => assertVendorActive(id));
  if (!vendor) throw notFound('Vendor not found');
  if (vendor.status !== recordStatuses.ACTIVE) throw conflict('Vendor is not active');
  if ((id && !idEquals(id, vendor)) || (row.vendorCode && row.vendorCode !== vendor.code)) {
    throw validationError('vendorCode does not match vendorId');
  }
  if (!row.productId) {
    product = await lookup(`code:${toId(vendor)}:${row.productCode}`, () => productRepository.findByCode({
      vendorId: toId(vendor), code: row.productCode, includeInactive: true,
    }));
  }
  if (product && !idEquals(product.vendorId, vendor)) throw validationError('Product does not belong to vendor');

  const { productTypeGroupId: groupId, productTypeGroupCode: groupCode } = row;
  if (groupId || groupCode) {
    const group = groupCode
      ? await lookup(`groupCode:${groupCode}`, () => catalogPublic.findProductTypeGroupByCode(groupCode))
      : await lookup(`group:${groupId}`, () => assertProductTypeGroupActive(groupId));
    if (!group || group.status !== recordStatuses.ACTIVE) throw validationError('Product type group is missing or inactive');
    if (groupId && !idEquals(group, groupId)) throw validationError('productTypeGroupCode does not match productTypeGroupId');
    if (!idEquals(group, product?.productTypeGroupId)) row.product.productTypeGroupId = toId(group);
  }
  return { existing: product, vendorId: toId(vendor), code: product?.code || row.productCode };
}

async function loadCsvCenters(group) {
  const vendorProductId = toId(group.existing);
  const rows = group.centerRows;
  if (!vendorProductId || !rows.length) return;
  if (rows.length === 1) {
    const [row] = rows;
    row.existing = row.costCenterId
      ? await costCenterRepository.findById(row.costCenterId)
      : await costCenterRepository.findByProductAndCode({ vendorProductId, code: row.costCenterCode });
    return;
  }
  const centers = await costCenterRepository.listByProduct(vendorProductId);
  const byId = new Map(centers.map(center => [toId(center), center]));
  const byCode = new Map(centers.map(center => [center.code, center]));
  for (const row of rows) row.existing = row.costCenterId ? byId.get(row.costCenterId) : byCode.get(row.costCenterCode);
}

function planCsvCenter(row, group, effectiveFrom) {
  const { costCenterId, costCenterCode, patch, existing } = row;
  if (costCenterId) {
    if (!existing) throw notFound('Cost center not found');
    if (costCenterCode && existing.code !== costCenterCode) throw validationError('costCenterCode does not match costCenterId');
  }
  if (existing && (!idEquals(existing.vendorProductId, group.existing) || !idEquals(existing.vendorId, group.vendorId))) {
    throw validationError('Cost center does not belong to product and vendor');
  }
  const code = existing?.code || costCenterCode;
  if (group.centers.has(code)) throw validationError(`Duplicate costCenterCode ${code} for product ${group.code}`);
  if (!existing) {
    group.centers.set(code, { patch: newCenterCsvFields(code, patch), line: row.line });
    return;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (patchMatches(existing[key], value)) delete patch[key];
    else if (typeof value === 'object') patch[key] = { ...existing[key], ...value };
  }
  if (Object.keys(pickCostRateFields(patch)).length) {
    patch.costRateHistory = appendCostRate(existing, { ...patch, effectiveFrom });
  }
  group.centers.set(code, { id: costCenterId || toId(existing), version: existing.__v, patch, line: row.line });
}

async function importVendorProductCsv({ rows, vendorId, dryRun = true }, authContext, access = {}) {
  const summary = { total: rows.length, createdProducts: 0, updatedProducts: 0, createdCostCenters: 0, updatedCostCenters: 0, failed: [] };
  const groups = new Map();
  const cache = new Map();
  const effectiveFrom = new Date();
  const lookup = async (key, find) => {
    if (!cache.has(key)) cache.set(key, await find());
    return cache.get(key);
  };
  function fail(line, error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
    summary.failed.push(`Row ${line}: ${error.message}`);
  }

  // Rebuild the entire plan on apply. Never trust a preview or an operation supplied by the client.
  for (const [index, raw] of rows.entries()) {
    const line = index + 2;
    try {
      const row = parseProductCsvRow(raw);
      const product = await resolveCsvProduct(row, vendorId?.toLowerCase(), lookup);
      const key = `${product.vendorId}:${product.code}`;
      if (!groups.has(key)) groups.set(key, { ...product, line, patch: {}, centerRows: [], centers: new Map() });
      const group = groups.get(key);
      if (!idEquals(group.existing, product.existing)) throw conflict('Product changed during import. Preview again');
      for (const [field, value] of Object.entries(row.product)) {
        if (value === group.existing?.[field]) continue;
        if (Object.hasOwn(group.patch, field) && group.patch[field] !== value) {
          throw validationError(`Conflicting ${field} for product ${group.code}`);
        }
        group.patch[field] = value;
      }
      const { costCenterId, costCenterCode, center } = row;
      if (costCenterId || costCenterCode) group.centerRows.push({ costCenterId, costCenterCode, line, patch: center });
    } catch (error) {
      fail(line, error);
    }
  }

  function requirePermission(line, allowed, action) {
    if (allowed) return;
    const message = `Missing permission to ${action}`;
    if (!dryRun) throw new AppError(message, 403, true, errorCodes.AUTHORIZATION_ERROR);
    summary.failed.push(`Row ${line}: ${message}`);
  }
  for (const group of groups.values()) {
    try {
      assertProductionDaysRange({ ...group.existing, ...group.patch });
      if (!group.existing) group.patch = newProductCsvFields(group.vendorId, group.code, group.patch);
    } catch (error) {
      fail(group.line, error);
      continue;
    }
    if (!group.existing) {
      summary.createdProducts += 1;
      requirePermission(group.line, access.canCreate, 'create products');
    } else if (Object.keys(group.patch).length) {
      summary.updatedProducts += 1;
      requirePermission(group.line, access.canUpdate, 'update products');
    }
    await loadCsvCenters(group);
    for (const row of group.centerRows) {
      try {
        planCsvCenter(row, group, effectiveFrom);
      } catch (error) {
        fail(row.line, error);
      }
    }
    group.centerRows = [];
    for (const { id, patch, line } of group.centers.values()) {
      if (!id) {
        summary.createdCostCenters += 1;
        requirePermission(line, access.canCreate && access.canCreateCostCenters, 'create cost centers');
      } else if (Object.keys(patch).length) {
        summary.updatedCostCenters += 1;
        requirePermission(line, access.canUpdate && access.canUpdateCostCenters, 'update cost centers');
      }
    }
  }

  if (dryRun || summary.failed.length) return summary;
  try {
    for (const group of groups.values()) {
      let productId = toId(group.existing);
      if (!group.existing) productId = toId(await productRepository.create(group.patch));
      else if (Object.keys(group.patch).length && !await productRepository.update(productId, group.patch)) {
        throw conflict('Product changed during import. Reload and preview again');
      }
      const additions = [];
      for (const { id, version, patch } of group.centers.values()) {
        if (!id) {
          additions.push({ ...patch, vendorId: group.vendorId, vendorProductId: productId });
        } else if (Object.keys(patch).length) {
          const updated = patch.costRateHistory
            ? await costCenterRepository.updateIfVersion(id, version, patch)
            : await costCenterRepository.update(id, patch);
          if (!updated) throw conflict('Cost center changed during import. Reload and preview again');
        }
      }
      if (additions.length === 1) await costCenterRepository.create(additions[0]);
      else if (additions.length) await costCenterRepository.createMany(additions);
    }
  } catch (error) {
    await mapDuplicate(error, 'Product or cost center code already exists. Reload and preview again');
  }
  const { failed, ...counts } = summary;
  if (counts.createdProducts || counts.updatedProducts || counts.createdCostCenters || counts.updatedCostCenters) {
    await recordVendorOperation({
      action: 'VENDOR_CATALOG_IMPORTED',
      entityType: 'VENDOR_CATALOG_IMPORT',
      entity: `catalog-import:${crypto.randomUUID()}`,
      authContext,
      metadata: { ...counts, failedCount: failed.length },
    });
  }
  return summary;
}

function parseMoneyAmount(value, key = 'amount') {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (Number.isNaN(value) || value < 0) throw validationError(`${key} must be a non-negative number`);
    return Number.isInteger(value) ? value : Math.round(value * 100);
  }
  let str = String(value).trim();
  if (str === '') return undefined;
  const hasCurrencySign = /[$€£]/.test(str);
  str = str.replace(/[$€£\s]/g, '');

  if (str.includes('.') && str.includes(',')) {
    if (str.lastIndexOf(',') > str.lastIndexOf('.')) {
      str = str.replace(/\./g, '').replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }
  } else if (str.includes(',')) {
    if (/^\d*,\d{1,2}$/.test(str)) {
      str = str.replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }
  }

  const num = Number(str);
  if (Number.isNaN(num) || num < 0) throw validationError(`${key} must be a non-negative number`);
  if (str.includes('.') || hasCurrencySign) {
    return Math.round(num * 100);
  }
  return Math.round(num);
}

function getRowValue(row, ...keys) {
  if (!row) return undefined;
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
      return String(row[k]).trim();
    }
    const lowerKey = k.toLowerCase();
    if (row[lowerKey] !== undefined && row[lowerKey] !== null && String(row[lowerKey]).trim() !== '') {
      return String(row[lowerKey]).trim();
    }
  }
  return undefined;
}

async function importVendorProductsUnified({ vendorId, rows = [] } = {}, authContext) {
  if (!vendorId) throw validationError('vendorId is required');
  assertValidObjectId(vendorId, 'vendorId');
  await assertVendorActive(vendorId);

  const safeRows = Array.isArray(rows) ? rows.slice(0, 1000) : [];
  if (safeRows.length === 0) {
    return {
      total: 0,
      created: 0,
      createdProducts: 0,
      updatedProducts: 0,
      createdCostCenters: 0,
      updatedCostCenters: 0,
      failed: [],
    };
  }

  const failed = [];
  let createdProducts = 0;
  let updatedProducts = 0;
  let createdCostCenters = 0;
  let updatedCostCenters = 0;

  const enrichedRows = safeRows.map((row, index) => ({
    ...row,
    __rowNumber: index + 2,
  }));

  const productGroups = new Map();
  for (const row of enrichedRows) {
    const rawCode = getRowValue(row, 'productCode', 'code');
    if (!rawCode) {
      failed.push(`Row ${row.__rowNumber}: Product code is required`);
      continue;
    }
    const pCode = normalizeCode(rawCode);
    if (!productGroups.has(pCode)) {
      productGroups.set(pCode, []);
    }
    productGroups.get(pCode).push(row);
  }

  for (const [productCode, groupRows] of productGroups) {
    let existingProduct = await productRepository.findByCode({
      vendorId,
      code: productCode,
      includeInactive: true,
    });

    if (!existingProduct) {
      const primaryRow = groupRows.find((r) => Boolean(getRowValue(r, 'productName', 'name'))) || groupRows[0];
      const name = getRowValue(primaryRow, 'productName', 'name');
      if (!name) {
        for (const r of groupRows) {
          failed.push(`Row ${r.__rowNumber}: Product name is required for new product ${productCode}`);
        }
        continue;
      }

      try {
        const minProductionDays = importInteger(primaryRow, 'minProductionDays') ?? 1;
        const maxProductionDays = importInteger(primaryRow, 'maxProductionDays') ?? 5;
        assertProductionDaysRange({ minProductionDays, maxProductionDays });

        const externalProductId = getRowValue(primaryRow, 'externalProductId', 'externalproductid') || null;
        const productTypeGroupId = getRowValue(primaryRow, 'productTypeGroupId', 'producttypegroupid');
        if (productTypeGroupId) {
          assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
          await assertProductTypeGroupActive(productTypeGroupId);
        }

        const rawProductBaseCost = getRowValue(primaryRow, 'productBaseCostAmount', 'baseCostAmount', 'basecostamount');
        const baseCostAmount = parseMoneyAmount(rawProductBaseCost, 'baseCostAmount') ?? 0;
        const currency = (getRowValue(primaryRow, 'currency') || 'USD').toUpperCase();
        const rawStatus = getRowValue(primaryRow, 'status', 'productStatus');
        const status = rawStatus ? importStatus({ status: rawStatus }, 'status') : recordStatuses.ACTIVE;

        existingProduct = await productRepository.create({
          vendorId,
          code: productCode,
          name,
          productTypeGroupId: productTypeGroupId || null,
          externalProductId,
          minProductionDays,
          maxProductionDays,
          baseCostAmount,
          currency,
          status,
        });
        createdProducts += 1;
        await recordVendorOperation({
          action: 'VENDOR_PRODUCT_CREATED',
          entityType: 'VENDOR_PRODUCT',
          entity: existingProduct,
          authContext,
          metadata: { vendorId: String(vendorId), isImport: true },
        });
      } catch (err) {
        for (const r of groupRows) {
          failed.push(`Row ${r.__rowNumber}: ${err.message}`);
        }
        continue;
      }
    } else {
      const primaryRow = groupRows[0];
      const updateName = getRowValue(primaryRow, 'productName', 'name');
      const externalProductId = getRowValue(primaryRow, 'externalProductId', 'externalproductid');
      const minProductionDays = importInteger(primaryRow, 'minProductionDays');
      const maxProductionDays = importInteger(primaryRow, 'maxProductionDays');
      const rawProductBaseCost = getRowValue(primaryRow, 'productBaseCostAmount', 'baseCostAmount', 'basecostamount');
      const baseCostAmount = parseMoneyAmount(rawProductBaseCost, 'baseCostAmount');
      const currency = getRowValue(primaryRow, 'currency')?.toUpperCase();
      const rawStatus = getRowValue(primaryRow, 'status', 'productStatus');
      const status = rawStatus ? importStatus({ status: rawStatus }, 'status') : undefined;

      const patch = mutablePatch({
        name: updateName,
        externalProductId,
        minProductionDays,
        maxProductionDays,
        baseCostAmount,
        currency,
        status,
      }, ['name', 'externalProductId', 'minProductionDays', 'maxProductionDays', 'baseCostAmount', 'currency', 'status']);

      if (patch.minProductionDays !== undefined || patch.maxProductionDays !== undefined) {
        assertProductionDaysRange({
          minProductionDays: patch.minProductionDays ?? existingProduct.minProductionDays,
          maxProductionDays: patch.maxProductionDays ?? existingProduct.maxProductionDays,
        });
      }
      if (Object.keys(patch).length && hasPatchChanges(existingProduct, patch)) {
        existingProduct = await productRepository.update(existingProduct._id, patch);
        updatedProducts += 1;
      }
    }

    const productId = existingProduct._id || existingProduct.id;
    const resolvedVendorId = existingProduct.vendorId?._id || existingProduct.vendorId || vendorId;

    for (const row of groupRows) {
      try {
        const vendorSize = getRowValue(row, 'vendorSize', 'size');
        const vendorColor = getRowValue(row, 'vendorColor', 'color');
        const standardSize = getRowValue(row, 'standardSize', 'standardsize') || vendorSize;
        const standardColor = getRowValue(row, 'standardColor', 'standardcolor') || vendorColor;
        const rowAttributes = row.attributes && typeof row.attributes === 'object' ? row.attributes : {};

        const rawCcCode = getRowValue(row, 'costCenterCode', 'costcentercode', 'code_cc', 'ccCode');
        let costCenterCode;
        if (rawCcCode) {
          costCenterCode = normalizeCode(rawCcCode);
        } else if (vendorSize || vendorColor) {
          costCenterCode = normalizeCode(`${productCode}-${vendorSize || 'ALL'}-${vendorColor || 'ALL'}`);
        } else {
          costCenterCode = normalizeCode(`${productCode}-DEFAULT`);
        }

        const rawCcName = getRowValue(row, 'costCenterName', 'costcentername');
        let costCenterName;
        if (rawCcName) {
          costCenterName = rawCcName;
        } else if (vendorSize || vendorColor) {
          costCenterName = `${existingProduct.name} - ${[vendorSize, vendorColor].filter(Boolean).join(' / ')}`;
        } else {
          costCenterName = `${existingProduct.name} (Default)`;
        }

        const rawBaseCost = getRowValue(row, 'baseCostAmount', 'basecostamount');
        const baseCostAmount = parseMoneyAmount(rawBaseCost, 'baseCostAmount') ?? existingProduct.baseCostAmount ?? 0;
        const currency = (getRowValue(row, 'currency') || existingProduct.currency || 'USD').toUpperCase();

        const domesticEconomyAmount = parseMoneyAmount(getRowValue(row, 'domesticEconomyAmount', 'domesticeconomyamount'), 'domesticEconomyAmount');
        const domesticAdditionalAmount = parseMoneyAmount(getRowValue(row, 'domesticAdditionalAmount', 'domesticadditionalamount'), 'domesticAdditionalAmount');
        const internationalEconomyAmount = parseMoneyAmount(getRowValue(row, 'internationalEconomyAmount', 'internationaleconomyamount'), 'internationalEconomyAmount');
        const internationalAdditionalAmount = parseMoneyAmount(getRowValue(row, 'internationalAdditionalAmount', 'internationaladditionalamount'), 'internationalAdditionalAmount');
        const priorityEconomyAmount = parseMoneyAmount(getRowValue(row, 'priorityEconomyAmount', 'priorityeconomyamount'), 'priorityEconomyAmount');
        const priorityAdditionalAmount = parseMoneyAmount(getRowValue(row, 'priorityAdditionalAmount', 'priorityadditionalamount'), 'priorityAdditionalAmount');
        const importTaxAmount = parseMoneyAmount(getRowValue(row, 'importTaxAmount', 'importtaxamount'), 'importTaxAmount');
        const embroideryAmount = parseMoneyAmount(getRowValue(row, 'embroideryAmount', 'embroideryamount'), 'embroideryAmount');
        const twoSidedPrintAmount = parseMoneyAmount(getRowValue(row, 'twoSidedPrintAmount', 'twosidedprintamount'), 'twoSidedPrintAmount');
        const twoPositionPrintAmount = parseMoneyAmount(getRowValue(row, 'twoPositionPrintAmount', 'twopositionprintamount'), 'twoPositionPrintAmount');

        const sku = getRowValue(row, 'sku');
        const lngCode = getRowValue(row, 'lngCode', 'lngcode');
        const rawPrintMethod = getRowValue(row, 'printMethod', 'printmethod');
        const printMethod = rawPrintMethod ? rawPrintMethod.toUpperCase() : undefined;
        const weight = importNumber(row, 'weight');
        const weightUnit = getRowValue(row, 'weightUnit', 'weightunit')?.toUpperCase();
        const width = importNumber(row, 'width');
        const length = importNumber(row, 'length');
        const height = importNumber(row, 'height');
        const dimensionUnit = getRowValue(row, 'dimensionUnit', 'dimensionunit')?.toUpperCase();
        const rawStatus = getRowValue(row, 'costCenterStatus', 'status');
        const status = rawStatus ? importStatus({ status: rawStatus }, 'status') : recordStatuses.ACTIVE;

        const existingCc = await costCenterRepository.findByProductAndCode({
          vendorProductId: productId,
          code: costCenterCode,
        });

        if (!existingCc) {
          await costCenterRepository.create({
            vendorProductId: productId,
            vendorId: resolvedVendorId,
            code: costCenterCode,
            name: costCenterName,
            sku: sku || null,
            lngCode: lngCode || null,
            vendorSize: vendorSize || null,
            vendorColor: vendorColor || null,
            standardSize: standardSize || null,
            standardColor: standardColor || null,
            attributes: rowAttributes,
            printMethod: printMethod || null,
            weight: weight ?? null,
            weightUnit: weightUnit || null,
            width: width ?? null,
            length: length ?? null,
            height: height ?? null,
            dimensionUnit: dimensionUnit || null,
            baseCostAmount,
            currency,
            domesticShipping: (domesticEconomyAmount !== undefined || domesticAdditionalAmount !== undefined) ? {
              economyAmount: domesticEconomyAmount ?? 0,
              additionalAmount: domesticAdditionalAmount ?? 0,
            } : undefined,
            internationalShipping: (internationalEconomyAmount !== undefined || internationalAdditionalAmount !== undefined) ? {
              economyAmount: internationalEconomyAmount ?? 0,
              additionalAmount: internationalAdditionalAmount ?? 0,
            } : undefined,
            priorityShipping: (priorityEconomyAmount !== undefined || priorityAdditionalAmount !== undefined) ? {
              economyAmount: priorityEconomyAmount ?? 0,
              additionalAmount: priorityAdditionalAmount ?? 0,
            } : undefined,
            importTaxAmount: importTaxAmount ?? 0,
            additionalCosts: (embroideryAmount !== undefined || twoSidedPrintAmount !== undefined || twoPositionPrintAmount !== undefined) ? {
              embroideryAmount: embroideryAmount ?? 0,
              twoSidedPrintAmount: twoSidedPrintAmount ?? 0,
              twoPositionPrintAmount: twoPositionPrintAmount ?? 0,
            } : undefined,
            status,
          });
          createdCostCenters += 1;
        } else {
          const ccPatch = mutablePatch({
            name: costCenterName,
            sku: sku || undefined,
            lngCode: lngCode || undefined,
            vendorSize: vendorSize || undefined,
            vendorColor: vendorColor || undefined,
            standardSize: standardSize || undefined,
            standardColor: standardColor || undefined,
            attributes: Object.keys(rowAttributes).length ? rowAttributes : undefined,
            printMethod,
            weight,
            weightUnit,
            width,
            length,
            height,
            dimensionUnit,
            baseCostAmount,
            currency,
            importTaxAmount,
            status,
            domesticShipping: (domesticEconomyAmount !== undefined || domesticAdditionalAmount !== undefined) ? {
              economyAmount: domesticEconomyAmount ?? existingCc.domesticShipping?.economyAmount ?? 0,
              additionalAmount: domesticAdditionalAmount ?? existingCc.domesticShipping?.additionalAmount ?? 0,
            } : undefined,
            internationalShipping: (internationalEconomyAmount !== undefined || internationalAdditionalAmount !== undefined) ? {
              economyAmount: internationalEconomyAmount ?? existingCc.internationalShipping?.economyAmount ?? 0,
              additionalAmount: internationalAdditionalAmount ?? existingCc.internationalShipping?.additionalAmount ?? 0,
            } : undefined,
            priorityShipping: (priorityEconomyAmount !== undefined || priorityAdditionalAmount !== undefined) ? {
              economyAmount: priorityEconomyAmount ?? existingCc.priorityShipping?.economyAmount ?? 0,
              additionalAmount: priorityAdditionalAmount ?? existingCc.priorityShipping?.additionalAmount ?? 0,
            } : undefined,
            additionalCosts: (embroideryAmount !== undefined || twoSidedPrintAmount !== undefined || twoPositionPrintAmount !== undefined) ? {
              embroideryAmount: embroideryAmount ?? existingCc.additionalCosts?.embroideryAmount ?? 0,
              twoSidedPrintAmount: twoSidedPrintAmount ?? existingCc.additionalCosts?.twoSidedPrintAmount ?? 0,
              twoPositionPrintAmount: twoPositionPrintAmount ?? existingCc.additionalCosts?.twoPositionPrintAmount ?? 0,
            } : undefined,
          }, [
            'name', 'sku', 'lngCode', 'vendorSize', 'vendorColor', 'standardSize', 'standardColor',
            'attributes',
            'printMethod', 'weight', 'weightUnit', 'width', 'length', 'height', 'dimensionUnit',
            'baseCostAmount', 'currency', 'domesticShipping', 'internationalShipping', 'priorityShipping',
            'importTaxAmount', 'additionalCosts', 'status',
          ]);

          if (Object.keys(ccPatch).length && hasPatchChanges(existingCc, ccPatch)) {
            await costCenterRepository.update(existingCc._id, ccPatch);
            updatedCostCenters += 1;
          }
        }
      } catch (err) {
        failed.push(`Row ${row.__rowNumber}: ${err.message}`);
      }
    }
  }

  if (createdProducts || updatedProducts || createdCostCenters || updatedCostCenters || failed.length) {
    await recordVendorOperation({
      action: 'VENDOR_PRODUCT_IMPORTED',
      entityType: 'VENDOR_PRODUCT_IMPORT',
      entity: `product-import:${crypto.randomUUID()}`,
      authContext,
      metadata: {
        vendorId: String(vendorId),
        total: safeRows.length,
        createdProducts,
        updatedProducts,
        createdCostCenters,
        updatedCostCenters,
        failedCount: failed.length,
      },
    });
  }

  return {
    total: safeRows.length,
    created: createdProducts + createdCostCenters,
    createdProducts,
    updatedProducts,
    createdCostCenters,
    updatedCostCenters,
    failed,
  };
}

async function searchActiveVendors({ q, limit = 20 } = {}) {
  return vendorCache.read(['active', q, limit], async () => {
    const rows = await vendorRepository.listActive({ q, limit: limit + 1 });
    return {
      items: rows.slice(0, limit).map((vendor) => ({
        id: String(vendor._id || vendor.id),
        code: vendor.code,
        name: vendor.name,
      })),
      hasMore: rows.length > limit,
    };
  });
}

async function listActiveVendorProductsByVendor(vendorId, { productTypeGroupId } = {}) {
  if (productTypeGroupId) assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  const [, rows] = await Promise.all([
    assertVendorActive(vendorId),
    productRepository.listActiveByVendor(vendorId, { productTypeGroupId }),
  ]);
  return rows.map((product) => ({
    id: String(product._id || product.id),
    code: product.code,
    name: product.name,
  }));
}

function isBurgerprintsVendor(vendor = {}) {
  return vendor?.providerKey === 'BURGERPRINTS' || vendor?.code === 'BURGERPRINTS';
}

const burgerprintsStock = new Map();
const stockTtlMs = 5 * 60_000;
const stockRetryMs = 30_000;

function getBurgerprintsOutOfStockSkus(vendorId) {
  const cached = burgerprintsStock.get(vendorId);
  if (cached?.refresh) return cached.refresh;
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.skus);

  const entry = { skus: cached?.skus || null };
  entry.refresh = (async () => {
    try {
      const credential = await getVendorIntegrationCredential(vendorId, 'BURGERPRINTS', { refreshIfExpiring: false });
      if (credential) {
        entry.skus = await integrationAdapterRegistry.getAdapter('BURGERPRINTS').fetchOutOfStockSkus({ credential });
      }
      entry.expiresAt = Date.now() + (credential ? stockTtlMs : stockRetryMs);
    } catch (error) {
      entry.expiresAt = Date.now() + stockRetryMs;
      logger.warn('burgerprints_stock_unavailable', { vendorId, errorCode: error?.code, hasCachedStock: Boolean(entry.skus) });
    } finally {
      entry.refresh = null;
    }
    return entry.skus;
  })();
  burgerprintsStock.set(vendorId, entry);
  return entry.refresh;
}

const twinklprintStock = new Map();

function isTwinklprintVendor(vendor) {
  return vendor?.providerKey === 'TWINKLPRINT' || vendor?.code === 'TWINKLPRINT';
}

function getTwinklprintStock(vendorId, productCode, printTech, { fresh = false, credential } = {}) {
  const key = JSON.stringify([vendorId, productCode, printTech]);
  const cached = twinklprintStock.get(key);
  if (!fresh && cached?.expiresAt > Date.now()) return cached.request;
  if (!cached && twinklprintStock.size >= 128) twinklprintStock.delete(twinklprintStock.keys().next().value);

  const entry = { expiresAt: Date.now() + stockTtlMs };
  entry.request = (async () => {
    const auth = credential || await getVendorIntegrationCredential(vendorId, 'TWINKLPRINT', { refreshIfExpiring: false });
    if (!auth) throw validationError('Connected TwinklPrint credentials are required');
    return integrationAdapterRegistry.getAdapter('TWINKLPRINT').fetchStock(auth, productCode, printTech);
  })().catch(error => {
    entry.expiresAt = Date.now() + stockRetryMs;
    logger.warn('twinklprint_stock_unavailable', { vendorId, productCode, errorCode: error.code });
    throw error;
  });
  twinklprintStock.set(key, entry);
  return entry.request;
}

async function twinklprintAvailableSkus(product) {
  const vendor = product.vendorId;
  const stock = await getTwinklprintStock(String(vendor._id || vendor.id), product.externalProductId || product.code,
    product.metadata?.twinklprint?.printTech).catch(() => new Map());
  return [...stock.keys()].filter(sku => stock.get(sku) === true);
}

function twinklprintSkuAvailable(stock, sku, required) {
  const available = stock.get(normalizeCode(sku));
  if (required && available == null) throw conflict('Cannot verify TwinklPrint stock for SKU ' + sku);
  return available === true;
}

async function assertTwinklprintStock(credential, items) {
  const checks = new Map();
  for (const { productCode, printTech, sku } of items) {
    if (!productCode || !printTech || !sku) throw validationError('Missing TwinklPrint product, print technology or SKU');
    const key = JSON.stringify([productCode, printTech]);
    if (!checks.has(key)) {
      checks.set(key, await getTwinklprintStock(credential.vendorId, productCode, printTech, { credential, fresh: true }));
    }
    if (!twinklprintSkuAvailable(checks.get(key), sku, true)) throw conflict('TwinklPrint SKU ' + sku + ' is out of stock');
  }
}

async function filterAvailableVendorCostCenters(vendor, rows, { waitForStock = true, product, fresh = false, quantity = 1, orderedAt } = {}) {
  if (isTwinklprintVendor(vendor) && rows.length) {
    const productCode = product?.externalProductId || product?.code;
    const printTech = product?.metadata?.twinklprint?.printTech || rows[0].metadata?.twinklprint?.printTech;
    const stock = await getTwinklprintStock(String(vendor._id || vendor.id), productCode, printTech, { fresh })
      .catch(error => {
        if (fresh) throw error;
        return new Map();
      });
    return rows.filter(row => twinklprintSkuAvailable(stock, row.sku, fresh));
  }
  if (isBeefulVendor(vendor) && rows.length) {
    const priced = rows.filter(row => row.baseCostAmount > 0 && (!orderedAt || selectCostRate(row, orderedAt).baseCostAmount > 0));
    if (!priced.length) {
      if (fresh) throw conflict('Set the BeeFul SKU price effective on the order date before mapping', { sku: rows[0].sku });
      return [];
    }
    const stock = await beefulStock(vendor._id || vendor.id, fresh);
    return priced.filter(row => stock.get(normalizeCode(row.sku)) >= Math.max(1, quantity));
  }
  if (!isBurgerprintsVendor(vendor) || !rows.length) return rows;
  const vendorId = String(vendor._id || vendor.id || '');
  if (!vendorId) return rows;
  const refresh = getBurgerprintsOutOfStockSkus(vendorId);
  const unavailable = waitForStock ? await refresh : burgerprintsStock.get(vendorId)?.skus;
  return unavailable ? rows.filter((row) => !unavailable.has(normalizeCode(row.sku))) : rows;
}

function getBurgerprintsStandardShipping(order = {}, costCenter = {}) {
  const service = `${order.shippingService?.level || ''} ${order.shippingService?.name || ''}`.toUpperCase();
  if (String(order.shippingAddress?.countryCode || '').toUpperCase() !== 'US'
    || !/\b(?:STANDARD|STD)\b/.test(service)
    || /EXPEDITED|PRIORITY|EXPRESS|ECONOMY|OVERNIGHT|NEXT.DAY|TWO.DAY/.test(service)) return null;
  const { economyAmount, additionalAmount } = costCenter.domesticShipping || {};
  return Number.isInteger(economyAmount) && economyAmount > 0
    && Number.isInteger(additionalAmount) && additionalAmount >= 0
    ? { economyAmount, additionalAmount }
    : null;
}

function getBurgerprintsShipping(order = {}, costCenter = {}) {
  const level = String(order.shippingService?.level || '').trim().toLowerCase();
  const legacyStandard = !level && getBurgerprintsStandardShipping(order, costCenter);
  const method = level === 'standard' || legacyStandard ? 'standard' : level === 'expedited' ? 'express' : null;
  const country = String(order.shippingAddress?.countryCode || '').trim().toUpperCase();
  if (!method || !country) return null;
  const rate = costCenter.shippingRates?.find((entry) => entry.countryCode === country && entry.method === method);
  if (rate) return { method, economyAmount: rate.economyAmount, additionalAmount: rate.additionalAmount };
  if (!costCenter.shippingRates && method === 'standard') {
    const legacy = getBurgerprintsStandardShipping(order, costCenter);
    if (legacy) return { method, ...legacy };
  }
  return null;
}

function isMangoteeVendor(vendor) {
  return vendor?.providerKey === 'MANGOTEE' || vendor?.code === 'MANGOTEE';
}

const mangoteeLegacyLineCache = new Map();
const mangoteeLegacyLineCacheTtlMs = 5 * 60_000;
const mangoteeLegacyLineCacheMaxEntries = 64;

async function fetchMangoteeLegacySkuLines(vendorId, model) {
  const credential = await getVendorIntegrationCredential(vendorId, 'MANGOTEE', { refreshIfExpiring: false });
  if (!credential) throw validationError('MangoTee catalog credentials are not configured');
  const adapter = integrationAdapterRegistry.getAdapter('MANGOTEE');
  const signal = AbortSignal.timeout(8000);
  const hasModel = new RegExp(`(?:^|[^A-Z0-9])${model}(?:$|[^A-Z0-9])`, 'i');
  const productIds = new Set();
  let catalogPage = 1;
  let catalogPages;
  do {
    const catalog = await adapter.fetchCatalog({ credential, query: { name: model, page: catalogPage, limit: 100 }, signal });
    for (const item of catalog.items) {
      if (item.id && hasModel.test(item.name || '')) productIds.add(String(item.id));
    }
    catalogPages = Number(catalog.pagination?.pages) || catalogPage;
    catalogPage += 1;
  } while (catalogPage <= catalogPages);

  const lines = new Map();
  const recordPage = (result) => {
    for (const variation of result.items) {
      const sku = normalizeCode(variation.sku);
      const line = normalizeCode(mangoteeLineName(variation.production_line));
      if (!sku || !line) continue;
      lines.set(sku, lines.has(sku) && lines.get(sku) !== line ? null : line);
    }
  };
  await Promise.all([...productIds].map(async (productId) => {
    const fetchPage = (page) => adapter.fetchVariations({ credential, productId, page, signal });
    const first = await fetchPage(1);
    recordPage(first);
    const pages = Number(first.pagination?.pages) || 1;
    for (let start = 2; start <= pages; start += 4) {
      const pageNumbers = Array.from({ length: Math.min(4, pages - start + 1) }, (_, offset) => start + offset);
      const results = await Promise.all(pageNumbers.map(fetchPage));
      results.forEach(recordPage);
    }
  }));
  return lines;
}

function getMangoteeLegacySkuLines(vendorId, model) {
  const key = `${vendorId}:${model}`;
  const cached = mangoteeLegacyLineCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  if (!cached && mangoteeLegacyLineCache.size >= mangoteeLegacyLineCacheMaxEntries) {
    mangoteeLegacyLineCache.delete(mangoteeLegacyLineCache.keys().next().value);
  }
  const entry = { expiresAt: Date.now() + mangoteeLegacyLineCacheTtlMs };
  entry.request = fetchMangoteeLegacySkuLines(vendorId, model).catch((error) => {
    if (mangoteeLegacyLineCache.get(key) === entry) mangoteeLegacyLineCache.delete(key);
    throw error;
  });
  mangoteeLegacyLineCache.set(key, entry);
  return entry.request;
}

async function lookupMangoteeSkuLines(product, rows, { requireComplete = false } = {}) {
  const lines = new Map();
  if (!isMangoteeVendor(product?.vendorId)) return lines;
  const externalId = String(product.externalProductId || '').trim();
  const legacyModel = /^(?:PRODUCT[-_])?(\d+[A-Z]?)$/i.exec(externalId || product.code || '')?.[1]?.toUpperCase();
  if (!externalId && !legacyModel) return lines;
  const missingSkus = new Set(rows
    .filter((row) => row.sku && !mangoteeLineName(row.attributes?.production_line))
    .map((row) => normalizeCode(row.sku)));
  if (!missingSkus.size) return lines;

  const vendorId = String(product.vendorId._id || product.vendorId.id);
  try {
    if (legacyModel) return await getMangoteeLegacySkuLines(vendorId, legacyModel);
    const credential = await getVendorIntegrationCredential(vendorId, 'MANGOTEE', { refreshIfExpiring: false });
    if (!credential) {
      if (requireComplete) throw validationError('MangoTee catalog credentials are not configured');
      return lines;
    }
    const adapter = integrationAdapterRegistry.getAdapter('MANGOTEE');
    const signal = AbortSignal.timeout(requireComplete ? 8000 : 2500);
    let page = 1;
    let pages;
    do {
      const result = await adapter.fetchVariations({ credential, productId: externalId, page, signal });
      pages = Number(result.pagination?.pages) || page;
      for (const variation of result.items) {
        const sku = normalizeCode(variation.sku);
        const line = mangoteeLineName(variation.production_line);
        if (!missingSkus.has(sku) || !line) continue;
        if (requireComplete) {
          const normalized = normalizeCode(line);
          lines.set(sku, lines.has(sku) && lines.get(sku) !== normalized ? null : normalized);
        } else {
          lines.set(sku, line);
          missingSkus.delete(sku);
        }
      }
      page += 1;
    } while (missingSkus.size && page <= pages);
  } catch (error) {
    if (requireComplete) throw error;
    logger.warn('mangotee_variant_lines_unavailable', { vendorId, productId: product.externalProductId, errorCode: error?.code });
  }
  return lines;
}

async function backfillMangoteeProductionLines(productId, { apply = false } = {}) {
  const product = await assertActiveVendorProduct(productId);
  if (!isMangoteeVendor(product.vendorId)) throw validationError('Vendor product must belong to MangoTee');

  const rows = await costCenterRepository.listActiveMatchProbesByProducts([productId]);
  const missing = rows.filter(row => !mangoteeLineName(row.attributes?.production_line));
  const lines = await lookupMangoteeSkuLines(product, missing, { requireComplete: true });
  const updates = missing.flatMap(row => {
    const productionLine = lines.get(normalizeCode(row.sku));
    return productionLine ? [{ ...row, productionLine }] : [];
  });
  const updated = apply && updates.length ? await costCenterRepository.bulkSetMangoteeProductionLines(productId, updates) : 0;
  return {
    scanned: rows.length,
    eligible: updates.length,
    unresolved: missing.length - updates.length,
    updated,
    conflicts: apply ? updates.length - updated : 0,
  };
}

async function getVendorProductOptions(productId, {
  size, color, countryCode, shippingService, orderedAt, scope, localProductionLinesOnly = false,
} = {}) {
  const unique = (values) => [...new Set(values.filter(Boolean))].sort();
  const product = await assertActiveVendorProduct(productId);
  const burgerprints = isBurgerprintsVendor(product.vendorId);
  const stockVendorId = burgerprints ? String(product.vendorId._id || product.vendorId.id || '') : '';
  if (scope === 'dimensions') {
    const filters = {};
    if (isTwinklprintVendor(product.vendorId)) filters.skus = await twinklprintAvailableSkus(product);
    if (isBeefulVendor(product.vendorId)) {
      filters.skus = await availableBeefulSkus(product.vendorId._id || product.vendorId.id);
      filters.requirePrice = true;
    }
    if (burgerprints) filters.includeSkus = true;
    const [groups, unavailable] = await Promise.all([
      costCenterRepository.listOptionDimensionsByProduct(productId, filters),
      stockVendorId ? getBurgerprintsOutOfStockSkus(stockVendorId) : null,
    ]);
    // A size/color remains selectable if any facility can fulfill it.
    const combinations = burgerprints ? groups
      .filter(({ skus }) => !unavailable || skus.some(sku => !unavailable.has(normalizeCode(sku))))
      .map(({ size, color }) => ({ size, color })) : groups;
    const sizes = unique(combinations.map((row) => row.size));
    const colors = unique(combinations.map((row) => row.color));
    return {
      dimensions: { hasSize: Boolean(sizes.length), hasColor: Boolean(colors.length) },
      options: { sizes, colors },
      combinations,
      ...(groups.length && !combinations.length ? { outOfStock: true } : {}),
      candidates: [],
    };
  }

  const scopedSelection = scope === 'selection';
  const withHistory = (burgerprints || isBeefulVendor(product.vendorId)) && Boolean(orderedAt);
  // Full options still wait for stock, so start that lookup alongside the quote read.
  if (!scopedSelection && stockVendorId) void getBurgerprintsOutOfStockSkus(stockVendorId);
  const costCenters = await costCenterRepository.listOptionsByProduct(productId, {
    quoteOnly: true,
    withHistory,
    ...(scopedSelection ? { size, color } : {}),
  });
  const availableRows = filterAvailableVendorCostCenters(product.vendorId, costCenters, { product, orderedAt, waitForStock: !scopedSelection });
  const stockRefreshing = scopedSelection && Boolean(burgerprintsStock.get(stockVendorId)?.refresh);
  const availableCostCenters = await availableRows;
  const outOfStock = scopedSelection && burgerprints && !stockRefreshing
    && costCenters.length > 0 && availableCostCenters.length === 0;
  const rows = availableCostCenters.map((row) => ({
    ...row,
    standardSize: row.standardSize || row.vendorSize || null,
    standardColor: row.standardColor || row.vendorColor || null,
  }));
  const hasSize = rows.some((row) => Boolean(row.standardSize));
  const hasColor = rows.some((row) => Boolean(row.standardColor));
  const selectionComplete = (!hasSize || Boolean(size)) && (!hasColor || Boolean(color));
  const matchingRows = rows.filter((row) => (
    (!size || row.standardSize === size) && (!color || row.standardColor === color)
  ));
  const mangotee = isMangoteeVendor(product.vendorId);
  const mangoLines = localProductionLinesOnly ? new Map() : await lookupMangoteeSkuLines(product, rows);
  const toCandidate = (row) => {
    const rate = withHistory ? selectCostRate(row, orderedAt) : row;
    const productionLine = mangotee && (mangoteeLineName(row.attributes?.production_line) || mangoLines.get(normalizeCode(row.sku)));
    return {
      id: String(row._id || row.id),
      code: row.code,
      sku: row.sku,
      size: row.standardSize || null,
      color: row.standardColor || null,
      baseCostAmount: rate.baseCostAmount,
      currency: rate.currency,
      ...(productionLine ? { productionLine } : {}),
      ...(burgerprints ? {
        facilityName: row.metadata?.burgerprints?.partnerName || null,
        printMethod: row.printMethod || row.metadata?.burgerprints?.printMethod || null,
        standardShipping: orderedAt ? getBurgerprintsStandardShipping({
          shippingAddress: { countryCode },
          shippingService: { name: shippingService },
        }, rate) : null,
      } : {}),
    };
  };
  return {
    dimensions: { hasSize, hasColor },
    options: {
      sizes: unique(rows.filter((row) => !color || row.standardColor === color).map((row) => row.standardSize)),
      colors: unique(rows.filter((row) => !size || row.standardSize === size).map((row) => row.standardColor)),
    },
    candidates: (selectionComplete ? matchingRows : []).map(toCandidate),
    allCandidates: rows.map(toCandidate),
    ...(stockRefreshing ? { stockRefreshing } : {}),
    ...(outOfStock ? { outOfStock } : {}),
  };
}

async function getVendorProduct(productId) {
  assertValidObjectId(productId, 'vendorProductId');
  const product = await productRepository.findById(productId);
  if (!product) throw notFound('Vendor product not found');
  const costCenterCount = await costCenterRepository.countByProduct(product._id || product.id);
  return toVendorProductDto(product, { detail: true, costCenterCount });
}

async function createVendorProduct(payload, authContext) {
  assertProductionDaysRange(payload);
  await Promise.all([
    assertVendorActive(payload.vendorId),
    ...(payload.productTypeGroupId ? [assertProductTypeGroupActive(payload.productTypeGroupId)] : []),
  ]);

  try {
    const product = await productRepository.create({
      ...payload,
      productTypeGroupId: payload.productTypeGroupId || null,
      code: normalizeCode(payload.code),
    });
    await recordVendorOperation({
      action: 'VENDOR_PRODUCT_CREATED', entityType: 'VENDOR_PRODUCT', entity: product, authContext,
      metadata: { vendorId: String(payload.vendorId), productTypeGroupId: payload.productTypeGroupId ? String(payload.productTypeGroupId) : null },
    });
    return toVendorProductDto(product, { detail: true, costCenterCount: 0 });
  } catch (error) {
    await mapDuplicate(error, 'Vendor product code already exists for this vendor');
  }
}

async function updateVendorProduct(productId, patch, authContext) {
  assertValidObjectId(productId, 'vendorProductId');
  const existing = await productRepository.findById(productId);
  if (!existing) throw notFound('Vendor product not found');

  const updatePatch = mutablePatch(patch, [
    'productTypeGroupId',
    'name',
    'externalProductId',
    'mangoteeProductionLineId',
    'imageUrl',
    'productUrl',
    'designTemplateUrl',
    'minProductionDays',
    'maxProductionDays',
    'baseCostAmount',
    'unitSurchargeAmount',
    'currency',
    'status',
    'metadata',
  ]);

  if (updatePatch.productTypeGroupId) await assertProductTypeGroupActive(updatePatch.productTypeGroupId);
  assertProductionDaysRange({
    minProductionDays: Object.prototype.hasOwnProperty.call(updatePatch, 'minProductionDays')
      ? updatePatch.minProductionDays
      : existing.minProductionDays,
    maxProductionDays: Object.prototype.hasOwnProperty.call(updatePatch, 'maxProductionDays')
      ? updatePatch.maxProductionDays
      : existing.maxProductionDays,
  });

  try {
    const product = await productRepository.update(productId, updatePatch);
    await recordVendorOperation({
      action: 'VENDOR_PRODUCT_UPDATED', entityType: 'VENDOR_PRODUCT', entity: product, authContext,
      changes: { fields: Object.keys(updatePatch) },
      metadata: { vendorId: String(product.vendorId?._id || product.vendorId || '') || null },
    });
    const costCenterCount = await costCenterRepository.countByProduct(product._id || product.id);
    return toVendorProductDto(product, { detail: true, costCenterCount });
  } catch (error) {
    await mapDuplicate(error, 'Vendor product code already exists for this vendor');
  }
}

function cloneMetadata(metadata = {}) {
  const result = { ...metadata };
  delete result.legacyId;
  delete result.externalProductId;
  return result;
}

function cloneVariantForOtherVendor(center) {
  // Attributes can contain remote IDs, production lines and supplier pricing.
  const attributes = Object.fromEntries(Object.entries(center.attributes || {}).filter(([key, value]) =>
    /^(size|color|material|style|fit|finish|pattern)$/i.test(key) && ['string', 'number', 'boolean'].includes(typeof value)));
  return {
    code: center.code,
    name: center.name,
    standardSize: center.standardSize,
    standardColor: center.standardColor,
    printMethod: center.printMethod,
    attributes,
    status: recordStatuses.INACTIVE,
    metadata: {},
  };
}

async function cloneVendorProduct(productId, payload, authContext) {
  const source = await getVendorProductById(productId);
  if (!source) throw notFound('Vendor product not found');
  const targetVendor = await assertVendorActive(payload.vendorId);
  const targetVendorId = targetVendor._id || targetVendor.id;
  const sourceVendorId = source.vendorId?._id || source.vendorId;
  const vendorChanged = String(sourceVendorId) !== String(targetVendorId);
  const requestedCode = normalizeCode(payload.code || `${source.code}-COPY`);
  let code = requestedCode;
  let suffix = 1;
  while (await productRepository.findByCode({ vendorId: targetVendorId, code, includeInactive: true })) {
    code = `${requestedCode}-${suffix}`;
    suffix += 1;
  }

  const productPayload = {
    vendorId: targetVendorId,
    productTypeGroupId: source.productTypeGroupId?._id || source.productTypeGroupId || null,
    code,
    name: payload.name || `${source.name} Copy`,
    externalProductId: null,
    ...(vendorChanged ? { status: recordStatuses.INACTIVE, metadata: {} } : {
      imageUrl: source.imageUrl || null,
      productUrl: source.productUrl || null,
      designTemplateUrl: source.designTemplateUrl || null,
      minProductionDays: source.minProductionDays ?? null,
      maxProductionDays: source.maxProductionDays ?? null,
      baseCostAmount: source.baseCostAmount,
      unitSurchargeAmount: source.unitSurchargeAmount ?? null,
      currency: source.currency,
      status: source.status,
      metadata: cloneMetadata(source.metadata),
    }),
  };
  let createdProduct;
  try {
    createdProduct = await productRepository.create(productPayload);
    const costCenters = await costCenterRepository.listByProduct(productId);
    await costCenterRepository.createMany(costCenters.map(({ _id, id, vendorProductId, vendorId, createdAt, updatedAt, __v, metadata, ...costCenter }) => ({
      ...(vendorChanged ? cloneVariantForOtherVendor(costCenter) : { ...costCenter, metadata: cloneMetadata(metadata) }),
      vendorProductId: createdProduct._id || createdProduct.id,
      vendorId: targetVendorId,
    })));
  } catch (error) {
    if (createdProduct?._id || createdProduct?.id) {
      await costCenterRepository.deleteByProduct(createdProduct._id || createdProduct.id).catch(() => {});
      await productRepository.deleteById(createdProduct._id || createdProduct.id).catch(() => {});
    }
    await mapDuplicate(error, 'Vendor product or cost center code already exists');
    throw error;
  }
  await recordVendorOperation({
    action: 'VENDOR_PRODUCT_CLONED', entityType: 'VENDOR_PRODUCT', entity: createdProduct, authContext,
    metadata: { sourceProductId: String(productId), vendorId: String(targetVendorId) },
  });
  const costCenterCount = await costCenterRepository.countByProduct(createdProduct._id || createdProduct.id);
  return toVendorProductDto(createdProduct, { detail: true, costCenterCount });
}

async function getVendorProductById(productId, { includeInactive = false } = {}) {
  assertValidObjectId(productId, 'vendorProductId');
  const product = await productRepository.findById(productId);
  if (!product) return null;
  if (!includeInactive && product.status !== recordStatuses.ACTIVE) return null;
  if (!includeInactive && product.vendorId && product.vendorId.status !== recordStatuses.ACTIVE) return null;
  return product;
}

async function findVendorProductByCode({ vendorId, code } = {}, { includeInactive = false } = {}) {
  assertValidObjectId(vendorId, 'vendorId');
  const product = await productRepository.findByCode({
    vendorId,
    code: normalizeCode(code),
    includeInactive,
  });
  if (!product) return null;
  if (!includeInactive && product.vendorId && product.vendorId.status !== recordStatuses.ACTIVE) return null;
  return product;
}

function toMigrationReviewDto(review) {
  return {
    id: String(review._id),
    vendorCode: review.vendorCode || null,
    vendorName: review.vendorName || null,
    code: review.code,
    name: review.name,
    externalProductId: review.externalProductId || null,
    imageUrl: review.imageUrl || null,
    variantCount: review.variantCount || 0,
  };
}

async function listVendorMigrationReviews(query = {}) {
  const [result, orphaned] = await Promise.all([
    productRepository.listUnassignedForMigration(query),
    migrationReviewRepository.countPending(),
  ]);
  return {
    ...toPaginatedResponse(result, toMigrationReviewDto),
    summary: { pending: result.total, ready: 0, orphaned },
  };
}

async function assignVendorMigrationProductTypeGroup(productIds, productTypeGroupId, authContext) {
  await assertProductTypeGroupActive(productTypeGroupId);
  const updated = await productRepository.assignProductTypeGroupByIds(productIds, productTypeGroupId);
  await recordVendorOperation({
    action: 'VENDOR_MIGRATION_PRODUCT_TYPE_GROUP_ASSIGNED',
    entityType: 'VENDOR_MIGRATION_REVIEW',
    entity: `product-type-group:${productTypeGroupId}:${productIds.join(',')}`,
    authContext,
    metadata: { productTypeGroupId, productIds, updated },
  });
  return { updated };
}

async function stageVendorMigrationReviews(rows = []) {
  for (const row of rows) await migrationReviewRepository.upsert(row);
}

async function findVendorProductByLegacyId(legacyId) {
  return productRepository.findByLegacyId(legacyId);
}

async function listActiveVendorProductsByProductTypeGroup(productTypeGroupId) {
  assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  const products = await productRepository.listActiveByProductTypeGroup(productTypeGroupId);
  return products.filter((product) => product.vendorId && product.vendorId.status === recordStatuses.ACTIVE);
}

async function assertActiveVendorProduct(productId) {
  const product = await getVendorProductById(productId);
  if (!product) throw notFound('Vendor product not found');
  return product;
}

async function listVendorCostCenters(productId, { freshStock, ...query } = {}) {
  const product = await assertActiveVendorProduct(productId);
  const result = await costCenterRepository.list({
    ...query,
    vendorProductId: productId,
  });
  if (isBeefulVendor(product.vendorId)) {
    const stock = await beefulStock(product.vendorId._id || product.vendorId.id, freshStock);
    return toPaginatedResponse(result, row => ({
      ...toVendorCostCenterDto(row), stock: stock.get(normalizeCode(row.sku)) ?? null, priceMissing: !(row.baseCostAmount > 0),
    }));
  }
  return toPaginatedResponse(result, toVendorCostCenterDto);
}

async function syncBurgerprintsShipping(product, adapter) {
  const centers = (await costCenterRepository.listByProduct(product._id))
    .filter((center) => center.status !== recordStatuses.INACTIVE);
  const partnerIds = [...new Set(centers.map((center) => center.metadata?.burgerprints?.partnerId).filter(Boolean))];
  const shippingByPartner = new Map();
  let failed = 0;
  for (let i = 0; i < partnerIds.length; i += 6) {
    const batch = partnerIds.slice(i, i + 6);
    await Promise.all(batch.map(async (partnerId) => {
      try {
        shippingByPartner.set(partnerId, await adapter.fetchFacilityShipping(product.code, partnerId));
      } catch (error) {
        if (error?.code === errorCodes.OUTBOUND_BLOCKED) throw error;
        failed += 1;
      }
    }));
  }
  if (failed && failed === partnerIds.length) {
    throw validationError('BurgerPrints shipping rates are unavailable');
  }

  const now = new Date();
  const updates = [];
  const result = { total: centers.length, matched: 0, updated: 0, missing: [], items: [] };
  for (const center of centers) {
    const shipping = shippingByPartner.get(center.metadata?.burgerprints?.partnerId);
    if (!Array.isArray(shipping)) {
      result.missing.push(center.sku || center.code);
      continue;
    }
    result.matched += 1;
    if (center.costRateHistory?.some((rate) => new Date(rate.effectiveFrom) >= now)) continue;
    const current = selectCostRate(center, now);
    const standard = shipping.find((rate) => rate.countryCode === 'US' && rate.method === 'standard');
    const domesticShipping = standard ? { economyAmount: standard.economyAmount, additionalAmount: standard.additionalAmount } : { economyAmount: 0, additionalAmount: 0 };
    if (isDeepStrictEqual(current.shippingRates, shipping) && isDeepStrictEqual(current.domesticShipping, domesticShipping)) continue;
    updates.push({
      id: center._id,
      version: center.__v,
      domesticShipping,
      shippingRates: shipping,
      costRateHistory: appendCostRate(center, { effectiveFrom: now, domesticShipping, shippingRates: shipping }),
    });
  }
  if (updates.length) result.updated = await costCenterRepository.bulkAppendBurgerprintsShipping(updates);
  return result;
}

async function syncVendorProductFromIntegration(productId, authContext, { usePaidSecondSide = false, usePaidSleeveArea = false } = {}) {
  const product = await assertActiveVendorProduct(productId);
  const provider = String(product.vendorId?.providerKey || product.vendorId?.code || '').toUpperCase();
  const adapter = integrationAdapterRegistry.getAdapter(provider);
  if (provider === 'TWINKLPRINT' && product.externalProductId) {
    const vendorId = String(product.vendorId._id || product.vendorId);
    const credential = await twinklprintCredential(vendorId);
    const { rows } = await adapter.fetchProduct(credential, product.externalProductId);
    const result = await saveTwinklprintRows(vendorId, productId, rows, { pricesOnly: true, usePaidSecondSide, usePaidSleeveArea });
    await recordVendorOperation({ action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT', entity: product, authContext,
      metadata: { ...result, usePaidSecondSide, usePaidSleeveArea, missing: result.missing.slice(0, 100) } });
    return { ...result, items: [] };
  }
  if (provider === 'BEEFUL') {
    const style = product.externalProductId || /^PRODUCT_(.+)$/.exec(product.code)?.[1];
    if (!style) throw validationError('Set the BeeFul style as the external product ID before syncing');
    const result = await importBeefulCatalogProducts({ vendorId: String(product.vendorId._id || product.vendorId.id),
      styles: [style] }, authContext);
    return { total: result.total, matched: result.total, updated: result.total, missing: [], items: [] };
  }
  if (provider === 'BURGERPRINTS') {
    const result = await syncBurgerprintsShipping(product, adapter);
    await recordVendorOperation({ action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT', entity: product, authContext,
      metadata: { ...result, missing: result.missing.slice(0, 100) } });
    return result;
  }
  if (!adapter?.fetchVariations || !product.externalProductId) {
    throw validationError(`Catalog sync is not supported for ${provider || 'vendor'}`);
  }
  const credential = await getVendorIntegrationCredential(String(product.vendorId._id || product.vendorId), provider);
  if (!credential) throw validationError('Vendor credentials are not configured');
  const variations = [];
  for (let page = 1; page <= 100; page += 1) {
    const data = await adapter.fetchVariations({ credential, productId: product.externalProductId, productName: product.name, page, limit: 200 });
    variations.push(...(data.items || []));
    if (page >= Number(data.pagination?.pages || page) || !(data.items || []).length) break;
  }
  const bySku = new Map(variations.map((row) => [String(row.sku || '').trim().toUpperCase(), row]));
  const centers = await costCenterRepository.listByProduct(productId);
  const result = { total: centers.length, matched: 0, updated: 0, missing: [], items: [] };
  for (const center of centers) {
    const row = bySku.get(String(center.sku || '').trim().toUpperCase());
    if (!row) { result.missing.push(center.sku || center.code); continue; }
    const vendorPrice = Number(row.price);
    const patch = {
      vendorSize: row.size || center.vendorSize,
      vendorColor: row.color || center.vendorColor,
      baseCostAmount: Number.isFinite(vendorPrice) ? Math.round(vendorPrice * 100) + 100 : center.baseCostAmount,
      currency: row.currency || center.currency || 'USD',
      status: row.is_available === false ? 'INACTIVE' : 'ACTIVE',
      ...(provider === 'MANGOTEE' && typeof row.production_line === 'string'
        ? { 'attributes.production_line': mangoteeLineName(row.production_line) || null }
        : {}),
      metadata: {
        ...(center.metadata || {}),
        vendorSync: { source: provider, sourceSku: row.sku, vendorPrice, isAvailable: row.is_available !== false, syncedAt: new Date() },
      },
    };
    const updated = await costCenterRepository.update(center._id, patch);
    result.matched += 1;
    result.updated += updated ? 1 : 0;
    result.items.push({ id: String(center._id), sku: row.sku, vendorPrice, systemBaseCostAmount: patch.baseCostAmount, status: patch.status });
  }
  await recordVendorOperation({ action: 'VENDOR_CATALOG_SYNCED', entityType: 'VENDOR_PRODUCT', entity: product, authContext, metadata: { ...result, missing: result.missing.slice(0, 100) } });
  return result;
}

async function createVendorCostCenter(productId, payload, authContext) {
  const product = await assertActiveVendorProduct(productId);

  try {
    const costCenter = await costCenterRepository.create({
      ...payload,
      vendorProductId: productId,
      vendorId: product.vendorId._id || product.vendorId,
      code: normalizeCode(payload.code),
    });
    await recordVendorOperation({
      action: 'VENDOR_COST_CENTER_CREATED', entityType: 'VENDOR_COST_CENTER', entity: costCenter, authContext,
      metadata: { vendorId: String(product.vendorId._id || product.vendorId), vendorProductId: String(productId) },
    });
    return toVendorCostCenterDto(costCenter, { detail: true });
  } catch (error) {
    await mapDuplicate(error, 'Vendor cost center code already exists for this product');
  }
}

async function updateVendorCostCenter(productId, costCenterId, patch, authContext) {
  await assertActiveVendorProduct(productId);
  assertValidObjectId(costCenterId, 'vendorCostCenterId');
  const existing = await costCenterRepository.findById(costCenterId);
  if (!existing || String(existing.vendorProductId) !== String(productId)) {
    throw notFound('Vendor cost center not found');
  }

  try {
    const directCostFields = Object.keys(pickCostRateFields(patch));
    if (directCostFields.length) throw validationError('COST_RATE_APPEND_REQUIRED');

    const updatePatch = mutablePatch(patch, [
      'name',
      'sku',
      'lngCode',
      'vendorSize',
      'vendorColor',
      'standardSize',
      'standardColor',
      'printMethod',
      'attributes',
      'weight',
      'weightUnit',
      'width',
      'length',
      'height',
      'dimensionUnit',
      'status',
      'metadata',
    ]);
    if (patch.costRate) {
      const costRateHistory = appendCostRate(existing, patch.costRate);
      const latestCostRate = costRateHistory.at(-1);
      Object.assign(updatePatch, pickCostRateFields(latestCostRate), { costRateHistory });
    }
    const costCenter = patch.costRate
      ? await costCenterRepository.updateIfVersion(costCenterId, existing.__v, updatePatch)
      : await costCenterRepository.update(costCenterId, updatePatch);
    if (!costCenter && patch.costRate) throw conflict('Vendor cost center changed. Reload before adding a cost rate');
    await recordVendorOperation({
      action: 'VENDOR_COST_CENTER_UPDATED', entityType: 'VENDOR_COST_CENTER', entity: costCenter, authContext,
      changes: { fields: Object.keys(updatePatch) },
      metadata: { vendorId: String(existing.vendorId || '') || null, vendorProductId: String(productId) },
    });
    return toVendorCostCenterDto(costCenter, { detail: true });
  } catch (error) {
    await mapDuplicate(error, 'Vendor cost center code already exists for this product');
  }
}

async function cloneVendorCostCenter(productId, costCenterId, authContext, payload = {}) {
  const product = await assertActiveVendorProduct(productId);
  assertValidObjectId(costCenterId, 'vendorCostCenterId');
  const source = await costCenterRepository.findById(costCenterId);
  if (!source || String(source.vendorProductId) !== String(productId)) {
    throw notFound('Vendor cost center not found');
  }

  const requestedCode = normalizeCode(payload.code || `${source.code}-COPY`);
  let code = requestedCode;
  let suffix = 1;
  while (await costCenterRepository.findByProductAndCode({ vendorProductId: productId, code })) {
    if (payload.code) throw conflict('Vendor cost center code already exists');
    code = `${requestedCode}-${suffix}`;
    suffix += 1;
  }
  const {
    _id, id, vendorProductId, vendorId, createdAt, updatedAt, __v, metadata, ...fields
  } = source;
  const costCenter = await costCenterRepository.create({
    ...fields,
    vendorProductId: productId,
    vendorId: product.vendorId._id || product.vendorId,
    code,
    name: payload.name || `${source.name} Copy`,
    metadata: cloneMetadata(metadata),
  }).catch(error => mapDuplicate(error, 'Vendor cost center code already exists'));
  await recordVendorOperation({
    action: 'VENDOR_COST_CENTER_CLONED', entityType: 'VENDOR_COST_CENTER', entity: costCenter, authContext,
    metadata: { sourceCostCenterId: String(costCenterId), vendorProductId: String(productId) },
  });
  return toVendorCostCenterDto(costCenter, { detail: true });
}

async function listActiveVendorCostCenters(productId) {
  const product = await assertActiveVendorProduct(productId);
  const vendorId = product.vendorId?._id || product.vendorId;
  const rows = await costCenterRepository.listActiveByProduct(productId);
  return rows.filter((row) => idEquals(row.vendorId, vendorId));
}

async function listActiveVendorCostCentersByProductIds(productIds = []) {
  return listActiveCostCentersForProducts(
    productIds,
    (activeProductIds) => costCenterRepository.listActiveByProducts(activeProductIds),
  );
}

async function listActiveCostCentersForProducts(productIds, listRows) {
  const uniqueProductIds = [...new Set((productIds || []).filter(Boolean).map(String))];
  uniqueProductIds.forEach((productId) => assertValidObjectId(productId, 'vendorProductId'));
  if (!uniqueProductIds.length) return [];

  const products = await productRepository.listActiveByIds(uniqueProductIds);
  const activeProductVendorById = new Map(products
    .filter((product) => product.vendorId && product.vendorId.status === recordStatuses.ACTIVE)
    .map((product) => [toId(product), toId(product.vendorId)]));
  const rows = await listRows([...activeProductVendorById.keys()]);
  return rows.filter((row) => idEquals(row.vendorId, activeProductVendorById.get(toId(row.vendorProductId))));
}

async function listActiveVendorCostCenterMatchProbesByProductIds(productIds = []) {
  return listActiveCostCentersForProducts(
    productIds,
    (activeProductIds) => costCenterRepository.listActiveMatchProbesByProducts(activeProductIds),
  );
}

async function listVendorCostCenterFacilitiesByIds(costCenterIds = []) {
  const ids = [...new Set(costCenterIds.filter(Boolean).map(String))];
  ids.forEach((id) => assertValidObjectId(id, 'vendorCostCenterId'));
  if (!ids.length) return [];
  const rows = await costCenterRepository.listFacilitiesByIds(ids);
  return rows.map((row) => ({
    id: toId(row),
    facilityName: row.metadata?.burgerprints?.partnerName || null,
  }));
}

async function listActiveVendorCostCentersByIds(costCenterIds = []) {
  const uniqueCostCenterIds = [...new Set((costCenterIds || []).filter(Boolean).map(String))];
  uniqueCostCenterIds.forEach((costCenterId) => assertValidObjectId(costCenterId, 'vendorCostCenterId'));
  return costCenterRepository.listActiveByIds(uniqueCostCenterIds);
}

function toVendorCostCenterCandidateDto(row, mangoLines) {
  const costCenter = toVendorCostCenterDto(row.vendorCostCenter);
  const productionLine = isMangoteeVendor(row.vendor)
    && (mangoteeLineName(costCenter?.attributes?.production_line) || mangoLines.get(normalizeCode(costCenter?.sku)));
  return {
    vendor: toCompactVendor(row.vendor),
    vendorProduct: toVendorProductDto(row.vendorProduct),
    vendorCostCenter: productionLine ? { ...costCenter, productionLine } : costCenter,
  };
}

async function searchVendorCostCenters({ localProductionLinesOnly = false, ...query } = {}) {
  ['vendorId', 'vendorProductId', 'productTypeGroupId'].forEach((field) => {
    if (query[field]) assertValidObjectId(query[field], field);
  });
  const products = await productRepository.listTwinklprintStockProducts(query);
  const stockFilters = await Promise.all(products
    .filter(product => isTwinklprintVendor(product.vendorId) && product.vendorId.status === recordStatuses.ACTIVE)
    .map(async product => ({ productId: product._id, skus: await twinklprintAvailableSkus(product) })));
  const beeIds = await vendorRepository.listActiveBeefulIds(query.vendorId);
  stockFilters.push(...await Promise.all(beeIds.map(async vendorId => ({
    vendorId, skus: await availableBeefulSkus(vendorId),
  }))));
  const result = await costCenterRepository.search({
    ...query,
    stockFilters,
    status: recordStatuses.ACTIVE,
  });
  const mangoRows = result.items.filter((row) => isMangoteeVendor(row.vendor) && row.vendorProduct);
  const first = mangoRows[0];
  const productIds = new Set(mangoRows.map(({ vendorProduct }) => String(vendorProduct._id || vendorProduct.id)));
  // Look up legacy SKU lines only when the result identifies a single MangoTee product.
  const mangoLines = !localProductionLinesOnly && productIds.size === 1
    ? await lookupMangoteeSkuLines({ ...first.vendorProduct, vendorId: first.vendor }, mangoRows.map((row) => row.vendorCostCenter))
    : new Map();
  return toPaginatedResponse(result, (row) => toVendorCostCenterCandidateDto(row, mangoLines));
}

async function findVendorCostCenterByCode({ vendorProductId, code } = {}, { includeInactive = false } = {}) {
  const product = await getVendorProductById(vendorProductId, { includeInactive });
  if (!product) return null;
  const costCenter = await costCenterRepository.findByProductAndCode({
    vendorProductId,
    code: normalizeCode(code),
  });
  if (!costCenter) return null;
  if (!includeInactive && costCenter.status !== recordStatuses.ACTIVE) return null;
  return costCenter;
}

async function findVendorCostCenterByLegacyId(legacyId) {
  return costCenterRepository.findByLegacyId(legacyId);
}

module.exports = {
  selectCostRate,
  listVendors,
  listVendorOptions,
  listVendorProductOptions,
  listVendorProductTypeOptions,
  getVendor,
  createVendor,
  updateVendor,
  getVendorIntegrationConfig,
  listManualVendorIds,
  getVendorIntegrationAssignment,
  testVendorIntegrationConnection,
  updateVendorIntegrationConfig,
  deleteVendorIntegrationConfig,
  getVendorIntegrationCredential,
  assertBeefulStock,
  createBeefulOrder,
  getBeefulSubmittedOrder,
  getBeefulProducts,
  importBeefulCatalogProducts,
  getBeefulCatalog,
  getBeefulOrder,
  getLenfulCatalog,
  getMerchizeCatalog,
  importMerchizeCatalogProducts,
  getMangoteeCatalog,
  importMangoteeCatalogProducts,
  backfillMangoteeProductionLines,
  getTwinklprintCatalog,
  importTwinklprintCatalogProducts,
  syncTwinklprintShipping,
  getBurgerprintsCatalog,
  resolveBurgerprintsCatalogSkus,
  importBurgerprintsCatalogProducts,
  getPrintwayCatalog,
  importPrintwayCatalogProducts,
  getLenfulTracking,
  getLenfulOrder,
  getVendorProductionLines,
  refreshVendorIntegrationCredential,
  refreshVendorIntegrationCredentialForVendor,
  getVendorById,
  findVendorByCode,
  findVendorByLegacyId,
  listVendorProducts,
  exportVendorCatalog,
  importVendorProductCsv,
  importVendorProductsUnified,
  parseMoneyAmount,
  listVendorMigrationReviews,
  assignVendorMigrationProductTypeGroup,
  stageVendorMigrationReviews,
  searchActiveVendors,
  listActiveVendorProductsByVendor,
  getVendorProductOptions,
  isBurgerprintsVendor,
  filterAvailableVendorCostCenters,
  assertTwinklprintStock,
  getBurgerprintsStandardShipping,
  getBurgerprintsShipping,
  getVendorProduct,
  createVendorProduct,
  updateVendorProduct,
  cloneVendorProduct,
  getVendorProductById,
  findVendorProductByCode,
  findVendorProductByLegacyId,
  listActiveVendorProductsByProductTypeGroup,
  listVendorCostCenters,
  syncVendorProductFromIntegration,
  createVendorCostCenter,
  updateVendorCostCenter,
  cloneVendorCostCenter,
  listActiveVendorCostCenters,
  listActiveVendorCostCentersByProductIds,
  listActiveVendorCostCenterMatchProbesByProductIds,
  listActiveVendorCostCentersByIds,
  listVendorCostCenterFacilitiesByIds,
  searchVendorCostCenters,
  findVendorCostCenterByCode,
  findVendorCostCenterByLegacyId,
  assertVendorActive,
  assertProductTypeGroupActive,
};
