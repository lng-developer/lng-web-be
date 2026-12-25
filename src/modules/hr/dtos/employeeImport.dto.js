function toImportRowResultDto(item = {}) {
  return {
    row: item.row,
    action: item.action,
    employeeCode: item.employeeCode || null,
    fullName: item.fullName || null,
    workEmail: item.workEmail || null,
    departmentName: item.departmentName || null,
    teamName: item.teamName || null,
    roleName: item.roleName || null,
    profileId: item.profileId ? String(item.profileId) : null,
    accountId: item.accountId ? String(item.accountId) : null,
    changedFields: Array.isArray(item.changedFields) ? item.changedFields : [],
  };
}

function toImportRowErrorDto(item = {}) {
  return {
    row: item.row,
    employeeCode: item.employeeCode || null,
    fullName: item.fullName || null,
    workEmail: item.workEmail || null,
    message: item.message,
  };
}

function toEmployeeImportResultDto({
  dryRun = false,
  totalRows = 0,
  created = [],
  updated = [],
  errors = [],
} = {}) {
  return {
    dryRun: Boolean(dryRun),
    summary: {
      totalRows,
      createdCount: created.length,
      updatedCount: updated.length,
      errorCount: errors.length,
    },
    created: created.map(toImportRowResultDto),
    updated: updated.map(toImportRowResultDto),
    errors: errors.map(toImportRowErrorDto),
  };
}

module.exports = {
  toEmployeeImportResultDto,
};
