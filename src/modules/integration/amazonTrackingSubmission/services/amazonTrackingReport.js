function readCount(lines, label) {
  const line = lines.find(columns => columns.some(value => value.toLowerCase() === label));
  const count = line?.at(-1);
  return count && /^\d+$/.test(count) ? Number(count) : null;
}

function findRowIndex(rows, recordNumber, orderId, itemId) {
  const matches = row => row
    && (!orderId || row.externalOrderId === orderId)
    && (!itemId || row.externalItemId === itemId);
  const index = recordNumber && /^\d+$/.test(recordNumber) ? Number(recordNumber) - 1 : -1;
  if (matches(rows[index])) return index;
  if (!orderId) return -1;
  const candidates = rows.flatMap((row, rowIndex) => matches(row) ? [rowIndex] : []);
  return candidates.length === 1 ? candidates[0] : -1;
}

function getSubmittedRows(submission) {
  const [header = '', ...lines] = (submission.tsv || '').split(/\r?\n/);
  const columns = header.split('\t').map(column => column.trim());
  if (!columns.includes('order-id') || !columns.includes('tracking-number')) return submission.rows || [];
  const orderId = columns.indexOf('order-id');
  const itemId = columns.indexOf('order-item-id');
  const tracking = columns.indexOf('tracking-number');
  const carrierCode = columns.indexOf('carrier-code');
  const carrierName = columns.indexOf('carrier-name');
  return lines.filter(line => line.trim()).map(line => {
    const values = line.split('\t');
    return {
      externalOrderId: values[orderId],
      externalItemId: values[itemId],
      trackingNumber: values[tracking],
      carrierCode: values[carrierCode],
      carrierName: values[carrierName],
    };
  });
}

function getAmazonTrackingOutcomes(submission) {
  const rows = getSubmittedRows(submission);
  const result = submission.result || {};
  const diagnostics = (result.diagnostics || []).filter(Boolean);
  const report = result.processingReport || diagnostics[0] || '';
  const lines = report.split(/\r?\n/).map(line => line.split('\t').map(field => field.trim()));
  const processed = readCount(lines, 'number of records processed');
  const confirmed = readCount(lines, 'number of records successful');
  const importedCount = confirmed ?? result.importedCount ?? 0;
  const failedCount = processed != null && confirmed != null && processed >= confirmed
    ? processed - confirmed : result.failedCount ?? 0;
  const issues = [];
  const rowIssues = rows.map(() => []);
  const headerIndex = lines.findIndex(columns => columns.includes('original-record-number')
    && columns.includes('error-type') && columns.includes('error-message'));

  if (headerIndex >= 0) {
    const header = lines[headerIndex];
    const field = (line, name) => line[header.indexOf(name)];
    for (const line of lines.slice(headerIndex + 1)) {
      const severity = field(line, 'error-type')?.toUpperCase();
      const message = field(line, 'error-message');
      if (!message || !['ERROR', 'WARNING'].includes(severity)) continue;
      const issue = { severity, code: field(line, 'error-code') || null, message };
      const index = findRowIndex(rows, field(line, 'original-record-number'), field(line, 'order-id'), field(line, 'order-item-id'));
      const list = rowIssues[index] || issues;
      if (!list.some(entry => entry.code === issue.code && entry.message === issue.message && entry.severity === issue.severity)) {
        list.push(issue);
      }
    }
  } else if (failedCount || submission.status === 'FAILED') {
    const messages = diagnostics.length ? diagnostics : [submission.errorMessage || report];
    for (const message of new Set(messages.filter(Boolean))) {
      issues.push({ severity: 'ERROR', code: null, message });
    }
  }

  const failedRows = rowIssues.filter(list => list.some(issue => issue.severity === 'ERROR')).length;
  const terminal = ['SUCCEEDED', 'FAILED'].includes(submission.status);
  // A complete reconciliation is required before marking rows omitted from the report as confirmed.
  const confirmedRemainder = terminal
    && (processed ?? submission.rowCount) === rows.length
    && importedCount + failedCount === rows.length
    && failedRows === failedCount
    && !issues.some(issue => issue.severity === 'ERROR');
  const outcomes = rowIssues.map(list => ({
    issues: list,
    status: list.some(issue => issue.severity === 'ERROR') ? 'FAILED'
      : confirmedRemainder ? 'CONFIRMED' : terminal ? 'UNREPORTED' : 'PENDING',
  }));
  return { importedCount, failedCount, issues, rows, outcomes };
}

module.exports = { getAmazonTrackingOutcomes };
