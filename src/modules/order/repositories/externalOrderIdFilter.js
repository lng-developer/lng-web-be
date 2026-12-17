const { escapeRegex } = require('../../../shared/utils/search');

function isCompleteAmazonOrderId(value) {
  return /^\d{3}-\d{7}-\d{7}(?:-R\d+)?$/.test(value);
}

function externalOrderIdFilter(value) {
  const term = String(value).trim();
  if (isCompleteAmazonOrderId(term)) return term;
  return { $regex: escapeRegex(value), $options: 'i' };
}

module.exports = { externalOrderIdFilter, isCompleteAmazonOrderId };
