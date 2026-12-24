const mongoose = require('mongoose');

jest.mock('../../../src/modules/auth/public', () => ({
  listAssignableRoles: jest.fn(),
  findAccountByEmail: jest.fn(),
  createProvisionedAccount: jest.fn(),
  canAccessScope: jest.fn(() => false),
}));
jest.mock('../../../src/modules/organization/public', () => ({
  listRoleAssignmentSource: jest.fn(),
  listDepartmentsByIds: jest.fn(),
  listTeamsByIds: jest.fn(),
  syncTeamMembership: jest.fn(),
  deactivateTeamMembership: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/employeeProfile.repository', () => ({
  listByEmployeeCodes: jest.fn(),
  listForExport: jest.fn(),
  findByAccountId: jest.fn(),
  findByEmployeeCode: jest.fn(),
  create: jest.fn(),
  updateById: jest.fn(),
}));
jest.mock('../../../src/modules/hr/repositories/leave.repository', () => ({
  ensureBalance: jest.fn(),
}));
jest.mock('../../../src/modules/hr/services/employeeProfile.service', () => ({
  assertCanAccessProfile: jest.fn(),
  recordProfileAudit: jest.fn(),
}));

const authPublic = require('../../../src/modules/auth/public');
const organizationPublic = require('../../../src/modules/organization/public');
const employeeProfileRepository = require('../../../src/modules/hr/repositories/employeeProfile.repository');
const leaveRepository = require('../../../src/modules/hr/repositories/leave.repository');
const employeeProfileService = require('../../../src/modules/hr/services/employeeProfile.service');
const service = require('../../../src/modules/hr/services/employeeImport.service');

const DEPT_ID = '660000000000000000000001';
const TEAM_ID = '660000000000000000000002';
const ROLE_ID = '660000000000000000000003';
const EXISTING_PROFILE_ID = '660000000000000000000010';
const EXISTING_ACCOUNT_ID = '660000000000000000000011';
const NEW_ACCOUNT_ID = '660000000000000000000020';
const NEW_PROFILE_ID = '660000000000000000000021';

describe('employeeImport.service', () => {
  let mockSession;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSession = {
      withTransaction: jest.fn(async (fn) => fn()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(mockSession);

    organizationPublic.listRoleAssignmentSource.mockResolvedValue({
      departments: [{ id: DEPT_ID, code: 'SALE', name: 'Sale' }],
      teams: [{ id: TEAM_ID, code: 'SALE1', name: 'Sale Team 1', departmentId: DEPT_ID }],
      memberships: [],
    });
    authPublic.listAssignableRoles.mockResolvedValue([
      { _id: ROLE_ID, code: 'EMPLOYEE', name: 'Employee', description: 'Standard staff' },
    ]);
    authPublic.findAccountByEmail.mockResolvedValue(null);
    employeeProfileRepository.listByEmployeeCodes.mockResolvedValue([]);
    employeeProfileRepository.findByAccountId.mockResolvedValue(null);
    employeeProfileRepository.findByEmployeeCode.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('previews create, update, and validation errors in dryRun mode without writing to DB', async () => {
    employeeProfileRepository.listByEmployeeCodes.mockResolvedValue([
      {
        _id: EXISTING_PROFILE_ID,
        accountId: EXISTING_ACCOUNT_ID,
        employeeCode: 'NV002',
        fullName: 'Existing User',
        workEmail: 'existing@lng.co',
        departmentId: DEPT_ID,
        teamId: null,
        isDeleted: false,
      },
    ]);

    const csv = [
      'Mã NV,Họ và tên,Email công việc,Phòng ban,Nhóm,Chức danh,Ngày vào làm',
      'NV001,Nguyễn Văn Mới,new@lng.co,SALE,SALE1,Sale Executive,2026-04-01',
      'NV002,,,SALE,,Senior Sale,',
      'NV003,Thiếu Email,,SALE,,,',
      'NV001,Trùng Mã,dup@lng.co,SALE,,,',
    ].join('\n');

    const result = await service.importEmployees(
      {
        file: { originalname: 'staff.csv', buffer: Buffer.from(csv, 'utf8') },
        defaultRoleId: ROLE_ID,
        dryRun: true,
      },
      { accountId: 'admin-1', permissions: ['HR_EMPLOYEES:WRITE'] },
    );

    expect(result.dryRun).toBe(true);
    expect(result.summary).toEqual({
      totalRows: 4,
      createdCount: 1,
      updatedCount: 1,
      errorCount: 2,
    });
    expect(result.created[0]).toMatchObject({
      row: 2,
      action: 'CREATE',
      employeeCode: 'NV001',
      fullName: 'Nguyễn Văn Mới',
      workEmail: 'new@lng.co',
      departmentName: 'Sale',
      teamName: 'Sale Team 1',
      roleName: 'Employee',
    });
    expect(result.updated[0]).toMatchObject({
      row: 3,
      action: 'UPDATE',
      employeeCode: 'NV002',
      changedFields: ['departmentId', 'jobTitle'],
    });
    expect(result.errors.map((item) => item.row)).toEqual([4, 5]);
    expect(authPublic.createProvisionedAccount).not.toHaveBeenCalled();
    expect(employeeProfileRepository.create).not.toHaveBeenCalled();
    expect(employeeProfileRepository.updateById).not.toHaveBeenCalled();
  });

  test('executes create and update rows with transaction, team sync, leave balance, and audit', async () => {
    employeeProfileRepository.listByEmployeeCodes.mockResolvedValue([
      {
        _id: EXISTING_PROFILE_ID,
        accountId: EXISTING_ACCOUNT_ID,
        employeeCode: 'NV002',
        fullName: 'Existing User',
        workEmail: 'existing@lng.co',
        departmentId: DEPT_ID,
        teamId: null,
        allowances: { lunch: 500000, fuel: 200000, other: 0 },
        isDeleted: false,
      },
    ]);
    authPublic.createProvisionedAccount.mockResolvedValue({
      _id: NEW_ACCOUNT_ID,
      email: 'new@lng.co',
    });
    employeeProfileRepository.create.mockResolvedValue({
      _id: NEW_PROFILE_ID,
      accountId: NEW_ACCOUNT_ID,
      employeeCode: 'NV001',
      fullName: 'Nguyễn Văn Mới',
      workEmail: 'new@lng.co',
      departmentId: DEPT_ID,
      teamId: TEAM_ID,
    });
    employeeProfileRepository.updateById.mockResolvedValue({
      _id: EXISTING_PROFILE_ID,
      accountId: EXISTING_ACCOUNT_ID,
      employeeCode: 'NV002',
      fullName: 'Existing User',
      workEmail: 'existing@lng.co',
      departmentId: DEPT_ID,
      teamId: TEAM_ID,
    });

    const csv = [
      'Mã NV,Họ và tên,Email công việc,Phòng ban,Nhóm,Chức danh,Ngày vào làm,Phụ cấp ăn trưa',
      'NV001,Nguyễn Văn Mới,new@lng.co,SALE,SALE1,Sale Executive,2026-04-01,',
      'NV002,,,,SALE1,Lead Sale,,730000',
    ].join('\n');

    const result = await service.importEmployees(
      {
        file: { originalname: 'staff.csv', buffer: Buffer.from(csv, 'utf8') },
        defaultRoleId: ROLE_ID,
        dryRun: false,
      },
      { accountId: 'admin-1', permissions: ['HR_EMPLOYEES:WRITE', 'HR_COMPENSATION:WRITE'] },
      { requestId: 'req-1' },
    );

    expect(result.summary).toEqual({
      totalRows: 2,
      createdCount: 1,
      updatedCount: 1,
      errorCount: 0,
    });
    expect(authPublic.createProvisionedAccount).toHaveBeenCalledWith(expect.objectContaining({
      email: 'new@lng.co',
      assignments: [expect.objectContaining({
        roleId: ROLE_ID,
        scopeType: 'team',
        scopeId: TEAM_ID,
      })],
    }));
    expect(organizationPublic.syncTeamMembership).toHaveBeenCalledTimes(2);
    expect(leaveRepository.ensureBalance).toHaveBeenCalledWith(NEW_PROFILE_ID, 2026, 'ANNUAL', { session: mockSession });
    expect(employeeProfileRepository.updateById).toHaveBeenCalledWith(
      EXISTING_PROFILE_ID,
      expect.objectContaining({
        departmentId: DEPT_ID,
        teamId: TEAM_ID,
        jobTitle: 'Lead Sale',
        allowances: { lunch: 730000, fuel: 200000, other: 0 },
      }),
      { session: mockSession },
    );
    expect(employeeProfileService.recordProfileAudit).toHaveBeenCalledTimes(2);
  });

  test('blocks updating sensitive fields without HR_COMPENSATION:WRITE', async () => {
    employeeProfileRepository.listByEmployeeCodes.mockResolvedValue([
      {
        _id: EXISTING_PROFILE_ID,
        accountId: EXISTING_ACCOUNT_ID,
        employeeCode: 'NV002',
        fullName: 'Existing User',
        workEmail: 'existing@lng.co',
        isDeleted: false,
      },
    ]);

    const csv = 'Mã NV,Lương cơ bản\nNV002,25000000\n';

    const result = await service.importEmployees(
      {
        file: { originalname: 'staff.csv', buffer: Buffer.from(csv, 'utf8') },
        dryRun: false,
      },
      { accountId: 'admin-1', permissions: ['HR_EMPLOYEES:WRITE'] },
    );

    expect(result.summary.errorCount).toBe(1);
    expect(result.errors[0].message).toMatch(/compensation write permission/i);
    expect(employeeProfileRepository.updateById).not.toHaveBeenCalled();
  });

  test('exports employees into an import-compatible xlsx workbook', async () => {
    employeeProfileRepository.listForExport.mockResolvedValue([
      {
        _id: EXISTING_PROFILE_ID,
        employeeCode: 'NV002',
        fullName: 'Existing User',
        workEmail: 'existing@lng.co',
        departmentId: DEPT_ID,
        teamId: TEAM_ID,
        jobTitle: 'Sale Lead',
        employmentType: 'FULL_TIME',
        workMode: 'HYBRID',
        status: 'ACTIVE',
        startDate: new Date('2026-01-15T00:00:00.000Z'),
        baseSalary: 18000000,
      },
    ]);
    organizationPublic.listDepartmentsByIds.mockResolvedValue([{ id: DEPT_ID, name: 'Sale' }]);
    organizationPublic.listTeamsByIds.mockResolvedValue([{ id: TEAM_ID, name: 'Sale Team 1' }]);

    const exported = await service.exportEmployees(
      { ids: EXISTING_PROFILE_ID, includeSensitive: true },
      { accountId: 'admin-1', permissions: ['HR_EMPLOYEES:READ', 'HR_COMPENSATION:READ'] },
    );

    expect(exported.filename).toMatch(/^Bang_quan_ly_nhan_vien_\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(Buffer.isBuffer(exported.content)).toBe(true);
    expect(employeeProfileRepository.listForExport).toHaveBeenCalledWith(
      expect.objectContaining({ profileIds: [EXISTING_PROFILE_ID] }),
      { includeSensitive: true },
    );
  });
});
