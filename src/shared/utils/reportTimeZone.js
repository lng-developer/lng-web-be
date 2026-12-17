const DEFAULT_REPORT_TIMEZONE = 'America/Los_Angeles';
const ALLOWED_REPORT_TIMEZONES = Object.freeze(['Asia/Ho_Chi_Minh', 'America/Los_Angeles']);
const dateFormatters = new Map(ALLOWED_REPORT_TIMEZONES.map(timeZone => [
  timeZone, new Intl.DateTimeFormat('en-CA', { timeZone }),
]));

function resolveReportTimeZone(timeZone) {
  return typeof timeZone === 'string' && ALLOWED_REPORT_TIMEZONES.includes(timeZone)
    ? timeZone
    : DEFAULT_REPORT_TIMEZONE;
}

function reportDateKey(value, timeZone) {
  return dateFormatters.get(resolveReportTimeZone(timeZone)).format(new Date(value));
}

function reportDayStart(dateKey, timeZone) {
  const wallTime = new Date(`${dateKey}T00:00:00.000Z`);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: resolveReportTimeZone(timeZone), timeZoneName: 'longOffset',
  });
  const offsetAt = date => formatter.formatToParts(date)
    .find(part => part.type === 'timeZoneName').value.slice(3) || '+00:00';
  // The offset at UTC midnight can differ from the offset at local midnight on a DST boundary.
  const candidate = new Date(`${dateKey}T00:00:00${offsetAt(wallTime)}`);
  return new Date(`${dateKey}T00:00:00${offsetAt(candidate)}`);
}

function reportDayEnd(dateKey, timeZone) {
  const nextDay = new Date(Date.parse(dateKey) + 86400000).toISOString().slice(0, 10);
  return new Date(reportDayStart(nextDay, timeZone).getTime() - 1);
}

module.exports = {
  ALLOWED_REPORT_TIMEZONES,
  DEFAULT_REPORT_TIMEZONE,
  resolveReportTimeZone,
  reportDateKey,
  reportDayStart,
  reportDayEnd,
};
