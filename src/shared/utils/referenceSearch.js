const AppError = require('../errors/appError');
const errorCodes = require('../constants/errorCodes');
const { referenceFilter, matchedReferences } = require('./batchSearch');
const { escapeRegex } = require('./search');

// A source document may share both foreign keys with a sibling document.
// Keep the source ID so exact matches stay attached to the right row.
async function findFieldReferences({ field, values, partial }, fieldPaths, findRows, recordKey = '_id') {
  const paths = field ? fieldPaths[field] : Object.values(fieldPaths).flat();
  if (!paths?.length) return [];
  const term = partial ? new RegExp(escapeRegex(values[0]), 'i') : { $in: values };
  const filter = { $or: paths.map(path => ({ [path]: term })) };
  const limit = partial ? 50001 : 0;
  const rows = await findRows(filter, partial ? [] : paths, limit);
  if (limit && rows.length >= limit) {
    throw new AppError('Too many matches. Please narrow your search.', 400, true, errorCodes.VALIDATION_ERROR);
  }
  const requested = new Set(values);
  const references = [];
  for (const row of rows) {
    if (!row[recordKey]) continue;
    const matches = partial ? values : new Set(paths
      .map(path => path.split('.').reduce((object, key) => object?.[key], row))
      .filter(value => requested.has(value)));
    for (const value of matches) {
      references.push({ value, recordId: row[recordKey], orderId: row.orderId, orderItemId: row.orderItemId });
    }
  }
  return references;
}

function searchFilter({ searchReferences, sourceReferences }, fields, id = '_id') {
  const byReference = referenceFilter(searchReferences, fields);
  if (!sourceReferences.length) return byReference;
  return { $or: [byReference, { [id]: { $in: sourceReferences.map(ref => ref.recordId) } }] };
}

function matchedValues({ searchReferences, sourceReferences, batchSearch }, rows) {
  const matched = new Set(matchedReferences(searchReferences, rows));
  const ids = new Set(rows.map(row => String(row._id)));
  for (const ref of sourceReferences) {
    if (ids.has(String(ref.recordId))) matched.add(ref.value);
  }
  return batchSearch.values.filter(value => matched.has(value));
}

module.exports = { findFieldReferences, searchFilter, matchedValues };
