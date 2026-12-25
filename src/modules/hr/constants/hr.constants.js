const hrEmployeeStatuses = Object.freeze({
  ACTIVE: 'ACTIVE',
  PROBATION: 'PROBATION',
  RESIGNED: 'RESIGNED',
  SUSPENDED: 'SUSPENDED',
  ON_LEAVE: 'ON_LEAVE',
});

const hrEmploymentTypes = Object.freeze({
  FULL_TIME: 'FULL_TIME',
  PART_TIME: 'PART_TIME',
  INTERNSHIP: 'INTERNSHIP',
  CONTRACT: 'CONTRACT',
});

const hrWorkModes = Object.freeze({
  ONSITE: 'ONSITE',
  REMOTE: 'REMOTE',
  HYBRID: 'HYBRID',
});

const hrTimePermissions = Object.freeze({
  SCHEDULE_READ: 'HR_SCHEDULE:READ',
  SCHEDULE_WRITE: 'HR_SCHEDULE:WRITE',
  ATTENDANCE_READ: 'HR_ATTENDANCE:READ',
  ATTENDANCE_WRITE: 'HR_ATTENDANCE:WRITE',
  ATTENDANCE_MANAGE: 'HR_ATTENDANCE:MANAGE',
  LEAVE_READ: 'HR_LEAVE:READ',
  LEAVE_WRITE: 'HR_LEAVE:WRITE',
  LEAVE_APPROVE: 'HR_LEAVE:APPROVE',
  OVERTIME_READ: 'HR_OVERTIME:READ',
  OVERTIME_WRITE: 'HR_OVERTIME:WRITE',
  OVERTIME_APPROVE: 'HR_OVERTIME:APPROVE',
});

const hrAttendanceStatuses = Object.freeze({
  PRESENT: 'PRESENT',
  ABSENT: 'ABSENT',
  ERROR: 'ERROR',
  PAID_LEAVE: 'PAID_LEAVE',
  UNPAID_LEAVE: 'UNPAID_LEAVE',
  SICK_LEAVE: 'SICK_LEAVE',
  MATERNITY_LEAVE: 'MATERNITY_LEAVE',
  PATERNITY_LEAVE: 'PATERNITY_LEAVE',
  MIXED_LEAVE: 'MIXED_LEAVE',
  HALF_DAY: 'HALF_DAY',
  HOLIDAY: 'HOLIDAY',
  REST_DAY: 'REST_DAY',
});

const hrAttendanceExceptions = Object.freeze({
  LATE: 'LATE',
  ABSENT: 'ABSENT',
  MISSING_CHECK_OUT: 'MISSING_CHECK_OUT',
});

const hrRequestStatuses = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
});

const hrLeaveRequestStatuses = Object.freeze({
  ...hrRequestStatuses,
  CHANGES_REQUESTED: 'CHANGES_REQUESTED',
});

const hrLeaveReviewStatuses = Object.freeze({
  OVERDUE: 'OVERDUE',
  VOID: 'VOID',
  RECONCILE: 'RECONCILE',
});

const editableLeaveRequestStatuses = Object.freeze([
  hrLeaveRequestStatuses.PENDING,
  hrLeaveRequestStatuses.CHANGES_REQUESTED,
]);

const hrLeaveTypes = Object.freeze({
  ANNUAL: 'ANNUAL',
  SICK: 'SICK',
  MATERNITY: 'MATERNITY',
  PATERNITY: 'PATERNITY',
  BEREAVEMENT: 'BEREAVEMENT',
  WEDDING: 'WEDDING',
  UNPAID: 'UNPAID',
  PERSONAL_PAID: 'PERSONAL_PAID',
  PERSONAL_UNPAID: 'PERSONAL_UNPAID',
});

const hrCalendarOverrideKinds = Object.freeze({
  HOLIDAY: 'HOLIDAY',
  REST_DAY: 'REST_DAY',
  WORKING_DAY: 'WORKING_DAY',
});

const hrHolidayTypes = Object.freeze({
  PUBLIC_HOLIDAY: 'PUBLIC_HOLIDAY',
  SUBSTITUTE_WORK_DAY: 'SUBSTITUTE_WORK_DAY',
});

const hrPermissions = Object.freeze({
  EMPLOYEE_READ: 'HR_EMPLOYEES:READ',
  EMPLOYEE_WRITE: 'HR_EMPLOYEES:WRITE',
  COMPENSATION_READ: 'HR_COMPENSATION:READ',
  COMPENSATION_WRITE: 'HR_COMPENSATION:WRITE',
  CALENDAR_READ: 'HR_CALENDAR:READ',
  CALENDAR_WRITE: 'HR_CALENDAR:WRITE',
  SATURDAY_ROTATION_WRITE: 'HR_SATURDAY_ROTATION:WRITE',
  PAYROLL_READ: 'HR_PAYROLL:READ',
  PAYROLL_WRITE: 'HR_PAYROLL:WRITE',
  PAYROLL_FINALIZE: 'HR_PAYROLL:FINALIZE',
  PAYROLL_PAY: 'HR_PAYROLL:PAY',
  ANNOUNCEMENTS_READ: 'HR_ANNOUNCEMENTS:READ',
  ANNOUNCEMENTS_WRITE: 'HR_ANNOUNCEMENTS:WRITE',
  INTEGRATIONS_MANAGE: 'HR_INTEGRATIONS:MANAGE',
});

const employeeAvatarReadPermissions = Object.freeze([
  hrPermissions.EMPLOYEE_READ, hrPermissions.EMPLOYEE_WRITE,
  'DESIGN:READ', 'DESIGN:WRITE', 'DESIGN:WORK', 'DESIGN:REVIEW',
  'PRODUCTION:READ', 'PRODUCTION:WRITE', 'PRODUCTION:SCALE_WORK',
  'PRODUCTION:SCALE_ASSIGN', 'PRODUCTION:QC_REVIEW',
]);

const leaveAttachmentMaxBytes = 10 * 1024 * 1024;

module.exports = {
  employeeAvatarReadPermissions,
  hrAttendanceExceptions,
  hrEmployeeStatuses,
  hrEmploymentTypes,
  hrAttendanceStatuses,
  hrCalendarOverrideKinds,
  hrHolidayTypes,
  hrLeaveTypes,
  hrPermissions,
  hrRequestStatuses,
  hrLeaveRequestStatuses,
  hrLeaveReviewStatuses,
  editableLeaveRequestStatuses,
  hrTimePermissions,
  hrWorkModes,
  leaveAttachmentMaxBytes,
};
