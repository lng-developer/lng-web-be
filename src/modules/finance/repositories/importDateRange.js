const { reportDateKey } = require('../../../shared/utils/reportTimeZone');
const { calendarDate } = require('../importDates');

const postedDateEvidence = {
  $or: [
    { 'rawReference.postedDateOnly': true },
    { 'rawReference.raw.date/time': calendarDate },
    { 'rawReference.raw.posted-date-time': calendarDate },
    { 'rawReference.raw.posted-date-time': { $in: [null, ''] }, 'rawReference.raw.posted-date': calendarDate },
  ],
};

function withDateRange(filter, field, { dateFrom, dateTo, timeZone } = {}) {
  if (!dateFrom && !dateTo) return filter;
  const instants = {};
  if (dateFrom) instants.$gte = new Date(dateFrom);
  if (dateTo) instants.$lte = new Date(dateTo);
  if (!timeZone || field === 'createdAt') return { ...filter, [field]: instants };

  // Keep range predicates on the indexed Date fields, including for mixed-precision reports.
  const days = {};
  if (dateFrom) days.$gte = new Date(reportDateKey(dateFrom, timeZone));
  if (dateTo) days.$lte = new Date(`${reportDateKey(dateTo, timeZone)}T23:59:59.999Z`);
  if (field === 'reportDate') return { ...filter, [field]: days };
  const evidence = field === 'postedAt' ? postedDateEvidence : { 'rawReference.raw.deposit-date': calendarDate };
  return {
    ...filter,
    $or: [
      { [field]: days, ...evidence },
      { [field]: instants, $nor: [evidence] },
    ],
  };
}

module.exports = { withDateRange };
