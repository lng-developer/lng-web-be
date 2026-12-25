const mongoose = require('mongoose');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const logger = require('../../../shared/utils/logger');
const { isDuplicateKeyError } = require('../../../shared/utils/mongo');
const authPublic = require('../../auth/public');
const organizationPublic = require('../../organization/public');
const employeeProfileService = require('./employeeProfile.service');
const employeeProfileRepository = require('../repositories/employeeProfile.repository');
const leaveRepository = require('../repositories/leave.repository');
const {
  hrEmployeeStatuses,
  hrEmploymentTypes,
  hrPermissions,
  hrWorkModes,
} = require('../constants/hr.constants');
const { toEmployeeImportResultDto } = require('../dtos/employeeImport.dto');
const {
  buildEmployeeExportWorkbook,
  buildEmployeeImportTemplate,
  normalizeKey,
  parseDateValue,
  parseEmployeeImportFile,
  parseEmploymentType,
  parseGender,
  parseNonNegativeInteger,
  parseSmartNumber,
  parseStatus,
  parseWorkMode,
} = require('./employeeImport.parser');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

const UPDATE_SENSITIVE_FIELDS = new Set([
  'identityCard',
  'taxIdentification',
  'socialInsuranceNumber',
  'bankAccount',
  'baseCurrency',
  'baseSalary',
  'allowances',
  'responsibilityAllowance',
]);

const CREATE_EXTRA_SENSITIVE_FIELDS = new Set([
  'identityCard',
  'taxIdentification',
  'socialInsuranceNumber',
  'bankAccount',
  'allowances',
  'responsibilityAllowance',
]);

const DUPLICATE_FIELD_LABELS = Object.freeze({
  accountId: 'Account',
  employeeCode: 'Employee code',
  identityCard: 'Identity card',
  personalEmail: 'Personal email',
  socialInsuranceNumber: 'Social insurance number',
  taxIdentification: 'Tax identification',
  workEmail: 'Work email',
});

function hasPermission(authContext, permission) {
  return (authContext?.permissions || []).includes(permission);
}

function toId(value) {
  return value ? String(value._id || value.id || value) : null;
}

function buildLookupCatalogs(departments = [], teams = [], roles = []) {
  const departmentsById = new Map();
  const departmentsByKey = new Map();

  departments.forEach((department) => {
    const id = toId(department);
    if (!id) return;
    departmentsById.set(id, department);
    if (department.code) departmentsByKey.set(normalizeKey(department.code), department);
    if (department.name) departmentsByKey.set(normalizeKey(department.name), department);
    departmentsByKey.set(normalizeKey(id), department);
  });

  const teamsById = new Map();
  const teamsByKey = new Map();
  teams.forEach((team) => {
    const id = toId(team);
    if (!id) return;
    teamsById.set(id, team);
    const keys = [team.code, team.name, id].filter(Boolean).map(normalizeKey);
    keys.forEach((key) => {
      if (!teamsByKey.has(key)) teamsByKey.set(key, []);
      teamsByKey.get(key).push(team);
    });
  });

  const rolesById = new Map();
  const rolesByKey = new Map();
  roles.forEach((role) => {
    const id = toId(role);
    if (!id) return;
    rolesById.set(id, role);
    if (role.code) rolesByKey.set(normalizeKey(role.code), role);
    if (role.name) rolesByKey.set(normalizeKey(role.name), role);
    rolesByKey.set(normalizeKey(id), role);
  });

  return {
    departmentsById,
    departmentsByKey,
    teamsById,
    teamsByKey,
    rolesById,
    rolesByKey,
  };
}

function resolveDepartment(rawValue, catalogs) {
  if (!rawValue) return { department: null };
  const found = catalogs.departmentsByKey.get(normalizeKey(rawValue));
  if (!found) return { error: `Department "${rawValue}" not found` };
  return { department: found };
}

function resolveTeam(rawValue, resolvedDepartment, catalogs) {
  if (!rawValue) return { team: null };
  const candidates = catalogs.teamsByKey.get(normalizeKey(rawValue)) || [];
  if (!candidates.length) return { error: `Team "${rawValue}" not found` };

  if (resolvedDepartment) {
    const departmentId = toId(resolvedDepartment);
    const matchingInDept = candidates.find((team) => toId(team.departmentId) === departmentId);
    if (!matchingInDept) {
      return { error: `Team "${rawValue}" does not belong to department "${resolvedDepartment.name}"` };
    }
    return { team: matchingInDept };
  }

  if (candidates.length > 1) {
    return { error: `Team "${rawValue}" is ambiguous; please specify Department as well` };
  }
  return { team: candidates[0] };
}

function resolveRole(rawValue, defaultRole, catalogs) {
  if (!rawValue) return { role: defaultRole || null };
  const found = catalogs.rolesByKey.get(normalizeKey(rawValue));
  if (!found) return { error: `Role "${rawValue}" is not assignable or was not found` };
  return { role: found };
}

function parseRowPayload(rawFields, { date1904, catalogs, defaultRole }) {
  const errors = [];
  const parsed = {};

  const employeeCode = String(rawFields.employeeCode || '').trim().toUpperCase();
  if (!employeeCode) {
    return { errors: ['Employee code is required'] };
  }
  if (employeeCode.length > 80) {
    errors.push('Employee code must be 80 characters or fewer');
  }
  parsed.employeeCode = employeeCode;

  if (rawFields.fullName !== undefined) {
    const fullName = rawFields.fullName.trim();
    if (fullName.length > 160) errors.push('Full name must be 160 characters or fewer');
    else if (fullName) parsed.fullName = fullName;
  }

  if (rawFields.workEmail !== undefined) {
    const workEmail = rawFields.workEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(workEmail) || workEmail.length > 320) {
      errors.push(`Invalid work email "${rawFields.workEmail}"`);
    } else {
      parsed.workEmail = workEmail;
    }
  }

  if (rawFields.personalEmail !== undefined) {
    const personalEmail = rawFields.personalEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(personalEmail) || personalEmail.length > 320) {
      errors.push(`Invalid personal email "${rawFields.personalEmail}"`);
    } else {
      parsed.personalEmail = personalEmail;
    }
  }

  if (rawFields.gender !== undefined) {
    const gender = parseGender(rawFields.gender);
    if (gender.error) errors.push(gender.error);
    else if (gender.value) parsed.gender = gender.value;
  }

  if (rawFields.employmentType !== undefined) {
    const employmentType = parseEmploymentType(rawFields.employmentType);
    if (employmentType.error) errors.push(employmentType.error);
    else if (employmentType.value) parsed.employmentType = employmentType.value;
  } else if (rawFields.contractType !== undefined) {
    const legacyEmploymentType = parseEmploymentType(rawFields.contractType);
    if (legacyEmploymentType.value) {
      parsed.employmentType = legacyEmploymentType.value;
    }
  }

  if (rawFields.workMode !== undefined) {
    const workMode = parseWorkMode(rawFields.workMode);
    if (workMode.error) errors.push(workMode.error);
    else if (workMode.value) parsed.workMode = workMode.value;
  }

  if (rawFields.status !== undefined) {
    const status = parseStatus(rawFields.status);
    if (status.error) errors.push(status.error);
    else if (status.value) parsed.status = status.value;
  }

  const dateFields = [
    'birthDate',
    'startDate',
    'probationEndDate',
    'endDate',
    'contractStartDate',
    'contractEndDate',
    'promotionDate',
    'transferDate',
  ];
  dateFields.forEach((field) => {
    if (rawFields[field] === undefined) return;
    const result = parseDateValue(rawFields[field], { date1904 });
    if (result.error) errors.push(`${field}: ${result.error}`);
    else if (result.value) parsed[field] = result.value;
  });

  const stringFields = [
    ['phoneNumber', 40],
    ['address', 500],
    ['jobTitle', 160],
    ['jobLevel', 80],
    ['contractType', 80],
    ['contractNumber', 120],
    ['identityCard', 500],
    ['taxIdentification', 500],
    ['socialInsuranceNumber', 500],
  ];
  stringFields.forEach(([field, maxLength]) => {
    if (rawFields[field] === undefined) return;
    const text = rawFields[field].trim();
    if (text.length > maxLength) errors.push(`${field} exceeds ${maxLength} characters`);
    else if (text) parsed[field] = text;
  });

  if (rawFields.baseCurrency !== undefined) {
    const currency = rawFields.baseCurrency.trim().toUpperCase();
    if (!CURRENCY_PATTERN.test(currency)) {
      errors.push(`Invalid currency "${rawFields.baseCurrency}" (expected 3-letter code like VND)`);
    } else {
      parsed.baseCurrency = currency;
    }
  }

  if (rawFields.dependants !== undefined) {
    const dependants = parseNonNegativeInteger(rawFields.dependants);
    if (dependants.error) errors.push(`dependants: ${dependants.error}`);
    else if (dependants.value !== undefined) parsed.dependants = dependants.value;
  }

  const numericFields = [
    ['baseSalary', 'baseSalary'],
    ['responsibilityAllowance', 'responsibilityAllowance'],
  ];
  numericFields.forEach(([rawKey, targetKey]) => {
    if (rawFields[rawKey] === undefined) return;
    const result = parseSmartNumber(rawFields[rawKey]);
    if (result.error) errors.push(`${targetKey}: ${result.error}`);
    else if (result.value !== undefined) parsed[targetKey] = result.value;
  });

  const allowances = {};
  [
    ['lunchAllowance', 'lunch'],
    ['fuelAllowance', 'fuel'],
    ['otherAllowance', 'other'],
  ].forEach(([rawKey, subKey]) => {
    if (rawFields[rawKey] === undefined) return;
    const result = parseSmartNumber(rawFields[rawKey]);
    if (result.error) errors.push(`allowances.${subKey}: ${result.error}`);
    else if (result.value !== undefined) allowances[subKey] = result.value;
  });
  if (Object.keys(allowances).length) parsed.allowances = allowances;

  const bankAccount = {};
  if (rawFields.bankName !== undefined) bankAccount.bankName = rawFields.bankName.trim();
  if (rawFields.bankAccountNumber !== undefined) bankAccount.accountNumber = rawFields.bankAccountNumber.trim();
  if (Object.keys(bankAccount).length) parsed.bankAccount = bankAccount;

  const emergencyContact = {};
  if (rawFields.emergencyContactName !== undefined) emergencyContact.name = rawFields.emergencyContactName.trim();
  if (rawFields.emergencyContactPhone !== undefined) emergencyContact.phone = rawFields.emergencyContactPhone.trim();
  if (rawFields.emergencyContactRelation !== undefined) emergencyContact.relation = rawFields.emergencyContactRelation.trim();
  if (Object.keys(emergencyContact).length) parsed.emergencyContact = emergencyContact;

  const departmentResult = resolveDepartment(rawFields.department, catalogs);
  if (departmentResult.error) errors.push(departmentResult.error);

  const teamResult = resolveTeam(rawFields.team, departmentResult.department, catalogs);
  if (teamResult.error) errors.push(teamResult.error);

  let resolvedDepartment = departmentResult.department;
  const resolvedTeam = teamResult.team;
  if (!resolvedDepartment && resolvedTeam?.departmentId) {
    resolvedDepartment = catalogs.departmentsById.get(toId(resolvedTeam.departmentId)) || null;
  }

  if (resolvedDepartment) parsed.departmentId = toId(resolvedDepartment);
  if (resolvedTeam) parsed.teamId = toId(resolvedTeam);

  const roleResult = resolveRole(rawFields.role, defaultRole, catalogs);
  if (roleResult.error) errors.push(roleResult.error);

  return {
    errors,
    parsed,
    resolvedDepartment,
    resolvedTeam,
    resolvedRole: roleResult.role,
    hasExplicitRole: Boolean(rawFields.role),
  };
}

function validateDateRanges(candidate) {
  const pairs = [
    ['startDate', 'probationEndDate', 'Probation end date cannot be earlier than start date'],
    ['startDate', 'endDate', 'End date cannot be earlier than start date'],
    ['contractStartDate', 'contractEndDate', 'Contract end date cannot be earlier than contract start date'],
  ];
  for (const [startField, endField, message] of pairs) {
    if (candidate[startField] && candidate[endField]
      && new Date(candidate[endField]) < new Date(candidate[startField])) {
      return message;
    }
  }
  return null;
}

function formatRowError(error) {
  if (isDuplicateKeyError(error)) {
    const field = Object.keys(error.keyPattern || error.keyValue || {})[0];
    const label = DUPLICATE_FIELD_LABELS[field];
    return label ? `${label} is already in use` : 'Employee profile has duplicate fields';
  }
  return error?.message || 'Unable to import row';
}

function buildUpdatePayload(parsed, existing) {
  const update = {};
  Object.entries(parsed).forEach(([key, value]) => {
    if (key === 'employeeCode' || key === 'workEmail') return;
    if (key === 'allowances') {
      update.allowances = {
        lunch: existing.allowances?.lunch ?? 0,
        fuel: existing.allowances?.fuel ?? 0,
        other: existing.allowances?.other ?? 0,
        ...value,
      };
    } else if (key === 'bankAccount') {
      update.bankAccount = {
        bankName: existing.bankAccount?.bankName ?? null,
        accountNumber: existing.bankAccount?.accountNumber ?? null,
        ...value,
      };
    } else if (key === 'emergencyContact') {
      update.emergencyContact = {
        name: existing.emergencyContact?.name ?? null,
        phone: existing.emergencyContact?.phone ?? null,
        relation: existing.emergencyContact?.relation ?? null,
        ...value,
      };
    } else {
      update[key] = value;
    }
  });
  return update;
}

function buildRoleAssignment(role, { departmentId, teamId }) {
  const isSuperAdminRole = String(role.code || '').toUpperCase() === 'SUPER_ADMIN';
  const scopeType = isSuperAdminRole
    ? 'global'
    : teamId
      ? 'team'
      : departmentId
        ? 'department'
        : 'global';
  const scopeId = scopeType === 'team'
    ? teamId
    : scopeType === 'department'
      ? departmentId
      : null;

  return [{
    roleId: toId(role),
    scopeType,
    scopeId,
    customPermissionIds: [],
    overridePermissionIds: null,
  }];
}

async function generateImportTemplate(authContext = {}) {
  const [{ departments = [], teams = [] }, roles = []] = await Promise.all([
    organizationPublic.listRoleAssignmentSource({ includeInactive: false }),
    authPublic.listAssignableRoles(authContext),
  ]);
  return buildEmployeeImportTemplate({ departments, teams, roles });
}

function parseProfileIdsFilter(rawIds) {
  if (!rawIds) return undefined;
  const list = Array.isArray(rawIds)
    ? rawIds
    : String(rawIds).split(',').map((item) => item.trim()).filter(Boolean);
  if (!list.length) return undefined;
  const invalid = list.find((id) => !mongoose.isValidObjectId(id));
  if (invalid) {
    throw new AppError('Invalid profile ID filter', httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
  }
  return [...new Set(list)];
}

function exportScopeFilters(authContext, permissions) {
  return (authContext.scopes || []).flatMap((scope) => {
    if (!permissions.some((permission) => (scope.permissions || []).includes(permission))) return [];
    if (scope.scopeType === 'team' && scope.scopeId) return [{ teamId: String(scope.scopeId) }];
    if (scope.scopeType === 'department' && scope.scopeId) return [{ departmentId: String(scope.scopeId) }];
    return [];
  });
}

async function exportEmployees(query = {}, authContext = {}) {
  if (query.includeDeleted && !hasPermission(authContext, hrPermissions.EMPLOYEE_WRITE)) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }
  const canReadSensitive = hasPermission(authContext, hrPermissions.COMPENSATION_READ)
    || hasPermission(authContext, hrPermissions.COMPENSATION_WRITE);
  if (query.includeSensitive && !canReadSensitive) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  const readPermissions = [hrPermissions.EMPLOYEE_READ, hrPermissions.EMPLOYEE_WRITE];
  const hasGlobalRead = readPermissions.some((permission) => hasPermission(authContext, permission));
  const scopeFilters = hasGlobalRead ? [] : exportScopeFilters(authContext, readPermissions);
  if (!hasGlobalRead && !scopeFilters.length) {
    throw new AppError('Forbidden', httpStatus.FORBIDDEN, true, errorCodes.AUTHORIZATION_ERROR);
  }

  const profileIds = parseProfileIdsFilter(query.ids);
  const profiles = await employeeProfileRepository.listForExport(
    {
      status: query.status,
      departmentId: query.departmentId,
      teamId: query.teamId,
      q: query.q,
      includeDeleted: Boolean(query.includeDeleted),
      profileIds,
      scopeFilters,
    },
    { includeSensitive: Boolean(query.includeSensitive) },
  );

  const departmentIds = [...new Set(profiles.map((p) => toId(p.departmentId)).filter(Boolean))];
  const teamIds = [...new Set(profiles.map((p) => toId(p.teamId)).filter(Boolean))];
  const [departments, teams] = await Promise.all([
    organizationPublic.listDepartmentsByIds(departmentIds),
    organizationPublic.listTeamsByIds(teamIds),
  ]);
  const deptById = new Map(departments.map((d) => [toId(d), d]));
  const teamById = new Map(teams.map((t) => [toId(t), t]));

  const enriched = profiles.map((profile) => ({
    ...profile,
    departmentName: deptById.get(toId(profile.departmentId))?.name || '',
    teamName: teamById.get(toId(profile.teamId))?.name || '',
  }));

  return buildEmployeeExportWorkbook(enriched, {
    includeSensitive: Boolean(query.includeSensitive),
  });
}

async function importEmployees(
  { file, defaultRoleId = null, dryRun = false } = {},
  authContext = {},
  httpContext,
) {
  const { date1904, rows } = await parseEmployeeImportFile(file);

  const [{ departments = [], teams = [] }, assignableRoles = []] = await Promise.all([
    organizationPublic.listRoleAssignmentSource({ includeInactive: false }),
    authPublic.listAssignableRoles(authContext),
  ]);
  const catalogs = buildLookupCatalogs(departments, teams, assignableRoles);

  let defaultRole = null;
  if (defaultRoleId) {
    defaultRole = catalogs.rolesById.get(String(defaultRoleId)) || null;
    if (!defaultRole) {
      throw new AppError(
        'Selected default role is not assignable or was not found',
        httpStatus.BAD_REQUEST,
        true,
        errorCodes.VALIDATION_ERROR,
      );
    }
  }

  const candidateCodes = rows
    .map((entry) => String(entry.fields.employeeCode || '').trim().toUpperCase())
    .filter(Boolean);
  const existingProfiles = await employeeProfileRepository.listByEmployeeCodes(candidateCodes, {
    includeDeleted: true,
    includeSensitive: true,
  });
  const existingByCode = new Map(
    existingProfiles.map((profile) => [String(profile.employeeCode || '').toUpperCase(), profile]),
  );

  const canWriteSensitive = hasPermission(authContext, hrPermissions.COMPENSATION_WRITE);
  const seenEmployeeCodes = new Set();
  const seenWorkEmails = new Set();

  const created = [];
  const updated = [];
  const errors = [];

  for (const entry of rows) {
    const { rowNumber, fields: rawFields } = entry;
    const rawCode = String(rawFields.employeeCode || '').trim().toUpperCase() || null;
    const rawName = rawFields.fullName?.trim() || null;
    const rawEmail = rawFields.workEmail?.trim().toLowerCase() || null;

    const parsedRow = parseRowPayload(rawFields, { date1904, catalogs, defaultRole });
    if (parsedRow.errors.length) {
      errors.push({
        row: rowNumber,
        employeeCode: rawCode,
        fullName: rawName,
        workEmail: rawEmail,
        message: parsedRow.errors.join('; '),
      });
      continue;
    }

    const { parsed, resolvedDepartment, resolvedTeam, resolvedRole } = parsedRow;
    const { employeeCode } = parsed;

    if (seenEmployeeCodes.has(employeeCode)) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName || rawName,
        workEmail: parsed.workEmail || rawEmail,
        message: `Duplicate employee code "${employeeCode}" in import file`,
      });
      continue;
    }
    seenEmployeeCodes.add(employeeCode);

    if (parsed.workEmail) {
      if (seenWorkEmails.has(parsed.workEmail)) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || rawName,
          workEmail: parsed.workEmail,
          message: `Duplicate work email "${parsed.workEmail}" in import file`,
        });
        continue;
      }
      seenWorkEmails.add(parsed.workEmail);
    }

    const existing = existingByCode.get(employeeCode);

    if (existing) {
      if (existing.isDeleted) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: parsed.workEmail || existing.workEmail,
          message: 'Employee code belongs to an archived profile. Restore it before importing.',
        });
        continue;
      }

      if (parsed.workEmail && existing.workEmail
        && parsed.workEmail !== String(existing.workEmail).trim().toLowerCase()) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: parsed.workEmail,
          message: 'Work email cannot be changed for an existing employee',
        });
        continue;
      }

      const updatePayload = buildUpdatePayload(parsed, existing);
      const changedFields = Object.keys(updatePayload);
      if (!changedFields.length) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: existing.fullName,
          workEmail: existing.workEmail,
          message: 'No updatable fields provided for existing employee',
        });
        continue;
      }

      if (!canWriteSensitive && changedFields.some((key) => UPDATE_SENSITIVE_FIELDS.has(key))) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: existing.workEmail,
          message: 'Missing compensation write permission to update sensitive or salary fields',
        });
        continue;
      }

      const targetDepartmentId = Object.hasOwn(updatePayload, 'departmentId')
        ? updatePayload.departmentId
        : toId(existing.departmentId);
      const targetTeamId = Object.hasOwn(updatePayload, 'teamId')
        ? updatePayload.teamId
        : toId(existing.teamId);

      // If department changed without providing a new team, ensure existing team still belongs to new department.
      if (Object.hasOwn(updatePayload, 'departmentId') && !Object.hasOwn(updatePayload, 'teamId') && existing.teamId) {
        const currentTeam = catalogs.teamsById.get(toId(existing.teamId));
        if (currentTeam && toId(currentTeam.departmentId) !== targetDepartmentId) {
          updatePayload.teamId = null;
        }
      }

      const finalTeamId = Object.hasOwn(updatePayload, 'teamId') ? updatePayload.teamId : targetTeamId;
      const dateOrderError = validateDateRanges({ ...existing, ...updatePayload });
      if (dateOrderError) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: existing.workEmail,
          message: dateOrderError,
        });
        continue;
      }

      try {
        employeeProfileService.assertCanAccessProfile(authContext, existing, [hrPermissions.EMPLOYEE_WRITE]);
        employeeProfileService.assertCanAccessProfile(
          authContext,
          { ...existing, departmentId: targetDepartmentId, teamId: finalTeamId },
          [hrPermissions.EMPLOYEE_WRITE],
        );
      } catch (accessError) {
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: existing.workEmail,
          message: accessError.message || 'Forbidden',
        });
        continue;
      }

      const departmentObj = targetDepartmentId ? catalogs.departmentsById.get(targetDepartmentId) : null;
      const teamObj = finalTeamId ? catalogs.teamsById.get(finalTeamId) : null;

      if (dryRun) {
        updated.push({
          row: rowNumber,
          action: 'UPDATE',
          employeeCode,
          fullName: updatePayload.fullName || existing.fullName,
          workEmail: existing.workEmail,
          departmentName: departmentObj?.name || null,
          teamName: teamObj?.name || null,
          profileId: existing._id,
          accountId: existing.accountId,
          changedFields: Object.keys(updatePayload).sort(),
        });
        continue;
      }

      const teamChanged = Object.hasOwn(updatePayload, 'teamId')
        && String(existing.teamId || '') !== String(finalTeamId || '');
      let savedProfile;
      try {
        if (teamChanged) {
          const session = await mongoose.startSession();
          try {
            await session.withTransaction(async () => {
              savedProfile = await employeeProfileRepository.updateById(existing._id, updatePayload, { session });
              if (finalTeamId) {
                await organizationPublic.syncTeamMembership({
                  accountId: existing.accountId,
                  teamId: finalTeamId,
                }, { session });
              } else {
                await organizationPublic.deactivateTeamMembership(existing.accountId, { session });
              }
            });
          } finally {
            await session.endSession();
          }
        } else {
          savedProfile = await employeeProfileRepository.updateById(existing._id, updatePayload);
        }

        await employeeProfileService.recordProfileAudit('HR_EMPLOYEE_PROFILE_UPDATED', savedProfile, authContext, {
          importSource: 'BULK_IMPORT',
          changedFields: Object.keys(updatePayload).sort(),
        });
        existingByCode.set(employeeCode, savedProfile);
        updated.push({
          row: rowNumber,
          action: 'UPDATE',
          employeeCode,
          fullName: savedProfile.fullName,
          workEmail: savedProfile.workEmail,
          departmentName: departmentObj?.name || null,
          teamName: teamObj?.name || null,
          profileId: savedProfile._id,
          accountId: savedProfile.accountId,
          changedFields: Object.keys(updatePayload).sort(),
        });
      } catch (rowError) {
        logger.warn('hr_employee_import_update_row_failed', { rowNumber, employeeCode, error: rowError });
        errors.push({
          row: rowNumber,
          employeeCode,
          fullName: parsed.fullName || existing.fullName,
          workEmail: existing.workEmail,
          message: formatRowError(rowError),
        });
      }
      continue;
    }

    // CREATE new employee + provisioned account
    const missingRequired = [];
    if (!parsed.fullName) missingRequired.push('Full name');
    if (!parsed.workEmail) missingRequired.push('Work email');
    if (!resolvedRole) missingRequired.push('Role (column or default role)');
    if (missingRequired.length) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName || rawName,
        workEmail: parsed.workEmail || rawEmail,
        message: `Missing required fields for new employee: ${missingRequired.join(', ')}`,
      });
      continue;
    }

    const createKeys = Object.keys(parsed);
    if (!canWriteSensitive && createKeys.some((key) => CREATE_EXTRA_SENSITIVE_FIELDS.has(key))) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        message: 'Missing compensation write permission to set sensitive or allowance fields',
      });
      continue;
    }

    const createDoc = {
      employeeCode,
      fullName: parsed.fullName,
      workEmail: parsed.workEmail,
      departmentId: parsed.departmentId || null,
      teamId: parsed.teamId || null,
      jobTitle: parsed.jobTitle || null,
      jobLevel: parsed.jobLevel || null,
      employmentType: parsed.employmentType || hrEmploymentTypes.FULL_TIME,
      workMode: parsed.workMode || hrWorkModes.ONSITE,
      status: parsed.status || hrEmployeeStatuses.PROBATION,
      startDate: parsed.startDate || new Date(),
      probationEndDate: parsed.probationEndDate || null,
      endDate: parsed.endDate || null,
      gender: parsed.gender || null,
      birthDate: parsed.birthDate || null,
      phoneNumber: parsed.phoneNumber || null,
      personalEmail: parsed.personalEmail || undefined,
      address: parsed.address || null,
      contractType: parsed.contractType || null,
      contractNumber: parsed.contractNumber || null,
      contractStartDate: parsed.contractStartDate || null,
      contractEndDate: parsed.contractEndDate || null,
      promotionDate: parsed.promotionDate || null,
      transferDate: parsed.transferDate || null,
      dependants: parsed.dependants ?? 0,
      baseCurrency: parsed.baseCurrency || 'VND',
      baseSalary: parsed.baseSalary ?? 0,
      ...(parsed.emergencyContact ? { emergencyContact: parsed.emergencyContact } : {}),
      ...(parsed.identityCard ? { identityCard: parsed.identityCard } : {}),
      ...(parsed.taxIdentification ? { taxIdentification: parsed.taxIdentification } : {}),
      ...(parsed.socialInsuranceNumber ? { socialInsuranceNumber: parsed.socialInsuranceNumber } : {}),
      ...(parsed.bankAccount ? { bankAccount: parsed.bankAccount } : {}),
      ...(parsed.allowances ? { allowances: parsed.allowances } : {}),
      ...(parsed.responsibilityAllowance !== undefined
        ? { responsibilityAllowance: parsed.responsibilityAllowance }
        : {}),
      isProfileUpdated: false,
    };

    const dateOrderError = validateDateRanges(createDoc);
    if (dateOrderError) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        message: dateOrderError,
      });
      continue;
    }

    try {
      employeeProfileService.assertCanAccessProfile(authContext, createDoc, [hrPermissions.EMPLOYEE_WRITE]);
    } catch (accessError) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        message: accessError.message || 'Forbidden',
      });
      continue;
    }

    const existingAccountByEmail = await authPublic.findAccountByEmail(parsed.workEmail);
    if (existingAccountByEmail) {
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        message: 'Work email is already in use',
      });
      continue;
    }

    if (dryRun) {
      created.push({
        row: rowNumber,
        action: 'CREATE',
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        departmentName: resolvedDepartment?.name || null,
        teamName: resolvedTeam?.name || null,
        roleName: resolvedRole.name || resolvedRole.code || null,
      });
      continue;
    }

    const assignments = buildRoleAssignment(resolvedRole, {
      departmentId: createDoc.departmentId,
      teamId: createDoc.teamId,
    });
    const session = await mongoose.startSession();
    try {
      let provisioned;
      await session.withTransaction(async () => {
        const account = await authPublic.createProvisionedAccount({
          email: parsed.workEmail,
          assignments,
          session,
          authContext,
          httpContext,
        });

        const [existingAccountProfile, existingCodeProfile] = await Promise.all([
          employeeProfileRepository.findByAccountId(account._id, { includeDeleted: true, session }),
          employeeProfileRepository.findByEmployeeCode(employeeCode, { includeDeleted: true, session }),
        ]);
        if (existingAccountProfile) {
          throw new AppError('Account already has an HR profile', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
        }
        if (existingCodeProfile) {
          throw new AppError('Employee code already exists', httpStatus.CONFLICT, true, errorCodes.CONFLICT_ERROR);
        }

        const profile = await employeeProfileRepository.create({
          ...createDoc,
          accountId: account._id,
        }, { session });

        if (createDoc.teamId) {
          await organizationPublic.syncTeamMembership({
            accountId: account._id,
            teamId: createDoc.teamId,
          }, { session });
        }

        const startYear = new Date(createDoc.startDate).getUTCFullYear();
        await leaveRepository.ensureBalance(profile._id, startYear, 'ANNUAL', { session });
        await employeeProfileService.recordProfileAudit('HR_STAFF_PROVISIONED', profile, authContext, {
          importSource: 'BULK_IMPORT',
        }, { required: true, session });

        provisioned = { account, profile };
      });

      existingByCode.set(employeeCode, provisioned.profile);
      created.push({
        row: rowNumber,
        action: 'CREATE',
        employeeCode,
        fullName: provisioned.profile.fullName,
        workEmail: provisioned.profile.workEmail,
        departmentName: resolvedDepartment?.name || null,
        teamName: resolvedTeam?.name || null,
        roleName: resolvedRole.name || resolvedRole.code || null,
        profileId: provisioned.profile._id,
        accountId: provisioned.account._id,
      });
    } catch (rowError) {
      logger.warn('hr_employee_import_create_row_failed', { rowNumber, employeeCode, error: rowError });
      errors.push({
        row: rowNumber,
        employeeCode,
        fullName: parsed.fullName,
        workEmail: parsed.workEmail,
        message: formatRowError(rowError),
      });
    } finally {
      await session.endSession();
    }
  }

  return toEmployeeImportResultDto({
    dryRun,
    totalRows: rows.length,
    created,
    updated,
    errors,
  });
}

module.exports = {
  exportEmployees,
  generateImportTemplate,
  importEmployees,
};
