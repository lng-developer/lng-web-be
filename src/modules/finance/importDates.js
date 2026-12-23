// The parser anchors calendar-only source values at UTC midnight. An instant can also be midnight.
const calendarDate = /^(?:\d{4}-\d{2}-\d{2}|[A-Za-z]+\s+\d{1,2},\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4})$/;

// All Statements labels use the V2 UTC calendar day, even for timestamps before midnight PT.
const statementDate = new RegExp(calendarDate.source + '|^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC$');

function isPostedDateOnly(reference) {
  const raw = reference?.raw;
  return reference?.postedDateOnly === true
    || calendarDate.test(raw?.['date/time'] || raw?.['posted-date-time'] || raw?.['posted-date']);
}

module.exports = { calendarDate, statementDate, isPostedDateOnly };
