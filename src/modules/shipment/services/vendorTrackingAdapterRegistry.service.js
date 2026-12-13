const { normalizeProviderKey } = require('./vendorTrackingNormalizer.service');
const twinklprintAdapter = require('./vendorTrackingAdapters/twinklprint.adapter');
const beefulAdapter = require('./vendorTrackingAdapters/beeful.adapter');
const genericAdapter = require('./vendorTrackingAdapters/generic.adapter');
const lenfulAdapter = require('./vendorTrackingAdapters/lenful.adapter');
const merchfoxAdapter = require('./vendorTrackingAdapters/merchfox.adapter');
const merchizeAdapter = require('./vendorTrackingAdapters/merchize.adapter');
const printwayAdapter = require('./vendorTrackingAdapters/printway.adapter');
const mangoteeAdapter = require('./vendorTrackingAdapters/mangotee.adapter');
const burgerprintsAdapter = require('./vendorTrackingAdapters/burgerprints.adapter');
const lngGroupAdapter = require('./vendorTrackingAdapters/lngGroup.adapter');

function getTrackingAdapter(provider) {
  const providerKey = normalizeProviderKey(provider);
  if (providerKey === 'TWINKLPRINT') return twinklprintAdapter;
  if (providerKey === 'BEEFUL') return beefulAdapter;
  if (providerKey === 'LENFUL') return lenfulAdapter;
  if (providerKey === 'MERCHFOX') return merchfoxAdapter;
  if (providerKey === 'MERCHIZE') return merchizeAdapter;
  if (providerKey === 'PRINTWAY') return printwayAdapter;
  if (providerKey === 'MANGOTEE') return mangoteeAdapter;
  if (providerKey === 'BURGERPRINTS') return burgerprintsAdapter;
  if (providerKey === 'LNG_GROUP') return lngGroupAdapter;
  return genericAdapter;
}

async function fetchTrackingByExternalOrderId(provider, externalOrderId, options = {}) {
  const adapter = getTrackingAdapter(provider);
  if (!adapter || typeof adapter.fetchTrackingByExternalOrderId !== 'function') {
    const error = new Error('Unsupported vendor tracking provider');
    error.unsupportedProvider = true;
    throw error;
  }
  return adapter.fetchTrackingByExternalOrderId(externalOrderId, options);
}

module.exports = {
  fetchTrackingByExternalOrderId,
  getTrackingAdapter,
  normalizeLenfulTracking: lenfulAdapter.normalizeLenfulTracking,
  normalizePrintwayTracking: printwayAdapter.normalizePrintwayTracking,
};
