const AppError = require('../errors/appError');
const errorCodes = require('../constants/errorCodes');
const httpStatus = require('../constants/httpStatus');

const MAX_REPORT_ROWS = 5000;

function assertReportSize(rows) {
  const count = typeof rows === 'number' ? rows : rows.length;
  if (count > MAX_REPORT_ROWS) {
    throw new AppError(
      'Export exceeds 5000 rows. Narrow the filters and try again.',
      httpStatus.BAD_REQUEST,
      true,
      errorCodes.VALIDATION_ERROR,
    );
  }
}

function csvCell(value) {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(text) ? "'" + text : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function reportCsv(filename, headers, rows) {
  return {
    filename,
    contentType: 'text/csv; charset=utf-8',
    content: '\uFEFF' + [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n',
  };
}

module.exports = { MAX_REPORT_ROWS, assertReportSize, reportCsv };
