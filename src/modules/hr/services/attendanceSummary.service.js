const { reportDateKey } = require('../../../shared/utils/reportTimeZone');
const { hrLeaveTypes } = require('../constants/hr.constants');
const { toLeaveBalanceDto } = require('../dtos/leave.dto');
const leaveRepository = require('../repositories/leave.repository');
const payrollRepository = require('../repositories/payroll.repository');
const { calculateAttendanceSummary, calculateStandardWorkDays, rotationOffDateKeys } = require('./payrollCalculation.service');
const { getPayrollSettings } = require('./payrollConfig.service');

async function getAttendanceSummary(profile, { month, year }) {
  const profileId = String(profile._id || profile.id);
  const [inputs, annualBalance, settings] = await Promise.all([
    payrollRepository.loadTimeInputs({ month, year, profileIds: [profileId] }),
    leaveRepository.findBalance(profileId, year, hrLeaveTypes.ANNUAL),
    getPayrollSettings(),
  ]);
  const summary = calculateAttendanceSummary({
    month,
    year,
    profile,
    attendance: inputs.attendance,
    approvedLeave: inputs.leave,
    approvedOvertime: inputs.overtime,
    holidays: inputs.holidays,
    leaveThroughDate: reportDateKey(new Date(), 'Asia/Ho_Chi_Minh'),
  }, settings);
  const { standardWorkDays, daysInMonth, sundayCount, offSaturdayDates } = calculateStandardWorkDays(
    year, month, rotationOffDateKeys(profileId, inputs.rotations),
  );
  const balance = toLeaveBalanceDto(annualBalance);
  return {
    ...summary,
    standardWorkDays,
    standardWorkDayBreakdown: { daysInMonth, sundayCount, offSaturdayCount: offSaturdayDates.length },
    annualLeaveDays: balance ? balance.availableUnits / 2 : null,
  };
}

module.exports = { getAttendanceSummary };
