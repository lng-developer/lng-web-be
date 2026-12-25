const auth = require('../../auth/public');

// Totals can combine multiple shops. Release them only if all contributing scopes allow it.
function toVisibleReport(data, reader) {
  if (!reader?.actionRbac || auth.canAction(reader, 'REPORTS:READ_PROFIT', { scopeType: 'global' })) return data;
  if (!reader.permissions?.includes('REPORTS:READ') && reader.scopes?.length
      && reader.scopes.every(scope => auth.canAction(reader, 'REPORTS:READ_PROFIT', scope))) return data;

  function mask(value) {
    if (Array.isArray(value)) return value.map(mask);
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [
      key, /profit|margin|pnl|cost|rank|roi|earnings/i.test(key) ? null : mask(field),
    ]));
  }
  return mask(data);
}

module.exports = { toVisibleReport };
