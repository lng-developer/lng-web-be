function normalizeSearchTerm(value, { maxLength = 80 } = {}) {
  if (value === undefined || value === null) {
    return '';
  }

  return String(value).trim().slice(0, maxLength);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPrefixRegex(value) {
  const normalizedValue = normalizeSearchTerm(value);

  if (!normalizedValue) {
    return null;
  }

  return new RegExp(`^${escapeRegex(normalizedValue)}`);
}

function buildCaseInsensitivePrefixRegex(value) {
  const normalizedValue = normalizeSearchTerm(value);

  if (!normalizedValue) {
    return null;
  }

  return new RegExp(`^${escapeRegex(normalizedValue)}`, 'i');
}

function buildCaseInsensitiveContainsRegex(value) {
  const normalizedValue = normalizeSearchTerm(value);

  if (!normalizedValue) {
    return null;
  }

  return new RegExp(escapeRegex(normalizedValue), 'i');
}

function buildCodePrefixRegex(codes = []) {
  const escaped = [...new Set(
    (codes || []).map((code) => escapeRegex(String(code || '').trim())).filter(Boolean),
  )];
  if (!escaped.length) return null;
  return new RegExp(`^(?:${escaped.join('|')})(?:-|$)`, 'i');
}

function matchesCodePrefix(value, codes = []) {
  const upper = String(value || '').trim().toUpperCase();
  if (!upper || !codes?.length) return false;
  return codes.some((code) => {
    const prefix = String(code || '').trim().toUpperCase();
    return Boolean(prefix) && (upper === prefix || upper.startsWith(`${prefix}-`));
  });
}

module.exports = {
  normalizeSearchTerm,
  escapeRegex,
  buildPrefixRegex,
  buildCaseInsensitivePrefixRegex,
  buildCaseInsensitiveContainsRegex,
  buildCodePrefixRegex,
  matchesCodePrefix,
};
