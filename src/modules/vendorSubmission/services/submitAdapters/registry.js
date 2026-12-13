const twinklprint = require('./twinklprint.adapter');
const beeful = require('./beeful.adapter');
const merchize = require('./merchize.adapter');
const burgerprints = require('./burgerprints.adapter');
const printway = require('./printway.adapter');
const lenful = require('./lenful.adapter');
const merchfox = require('./merchfox.adapter');
const lngGroup = require('./lngGroup.adapter');
const mangotee = require('./mangotee.adapter');
const AppError = require('../../../../shared/errors/appError');
const errorCodes = require('../../../../shared/constants/errorCodes');
const httpStatus = require('../../../../shared/constants/httpStatus');

const adapters = new Map([
  [twinklprint.provider, twinklprint],
  [beeful.provider, beeful],
  [merchize.provider, merchize],
  [burgerprints.provider, burgerprints],
  [printway.provider, printway],
  [lenful.provider, lenful],
  [merchfox.provider, merchfox],
  [lngGroup.provider, lngGroup],
  [mangotee.provider, mangotee],
]);

function getAdapter(provider) {
  const key = String(provider || '').trim().toUpperCase();
  const adapter = adapters.get(key);
  if (!adapter) {
    throw new AppError('Unsupported vendor submit provider', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, {
      provider,
    });
  }
  return adapter;
}

module.exports = {
  getAdapter,
};
