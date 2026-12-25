const writeExcelFile = require('write-excel-file/node');
const {
  buildEmployeeImportTemplate,
  parseDateValue,
  parseEmployeeImportFile,
  parseEmploymentType,
  parseGender,
  parseSmartNumber,
  parseStatus,
  parseWorkMode,
} = require('../../../src/modules/hr/services/employeeImport.parser');

describe('employeeImport.parser', () => {
  test('parses CSV with Vietnamese headers and strips BOM', async () => {
    const csv = '\uFEFFMã NV*,Họ và tên*,Email công việc*,Phòng ban,Ngày vào làm,Lương cơ bản\n'
      + 'NV001,Nguyễn Văn A,nva@lng.co,SALE,15/01/2026,"15,000,000"\n'
      + 'NV002,Trần Thị B,ttb@lng.co,DEV,2026-02-01,20.500.000\n';

    const parsed = await parseEmployeeImportFile({
      originalname: 'staff.csv',
      mimetype: 'text/csv',
      buffer: Buffer.from(csv, 'utf8'),
    });

    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      rowNumber: 2,
      fields: {
        employeeCode: 'NV001',
        fullName: 'Nguyễn Văn A',
        workEmail: 'nva@lng.co',
        department: 'SALE',
        startDate: '15/01/2026',
        baseSalary: '15,000,000',
      },
    });
    expect(parsed.rows[1].fields.baseSalary).toBe('20.500.000');
  });

  test('generates an xlsx template and parses generated xlsx workbooks cleanly', async () => {
    const template = await buildEmployeeImportTemplate({
      departments: [{ id: 'dep-1', code: 'SALE', name: 'Sale' }],
      teams: [{ id: 'team-1', code: 'SALE1', name: 'Sale Team 1', departmentId: 'dep-1' }],
      roles: [{ id: 'role-1', code: 'EMPLOYEE', name: 'Employee', description: 'Staff role' }],
    });

    expect(template.filename).toBe('employee-import-template.xlsx');
    expect(Buffer.isBuffer(template.content)).toBe(true);
    expect(template.content.length).toBeGreaterThan(1000);

    const sampleWorkbook = await writeExcelFile([
      {
        sheet: 'NhanVien',
        data: [
          [
            { value: 'Mã NV*' },
            { value: 'Họ và tên*' },
            { value: 'Email công việc*' },
            { value: 'Giới tính' },
            { value: 'Trạng thái' },
            { value: 'Lương cơ bản' },
          ],
          [
            { value: 'NV100', type: String },
            { value: 'Lê Minh C', type: String },
            { value: 'lmc@lng.co', type: String },
            { value: 'Nam', type: String },
            { value: 'Đang làm việc', type: String },
            { value: 18000000, type: Number },
          ],
        ],
      },
    ]).toBuffer();

    const parsed = await parseEmployeeImportFile({
      originalname: 'employees.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: sampleWorkbook,
    });

    expect(parsed.rows).toEqual([
      {
        rowNumber: 2,
        fields: {
          employeeCode: 'NV100',
          fullName: 'Lê Minh C',
          workEmail: 'lmc@lng.co',
          gender: 'Nam',
          status: 'Đang làm việc',
          baseSalary: '18000000',
        },
      },
    ]);
  });

  test('parses dates, numbers, and enums in Vietnamese and English', () => {
    expect(parseDateValue('2026-03-15').value.toISOString().slice(0, 10)).toBe('2026-03-15');
    expect(parseDateValue('15/03/2026').value.toISOString().slice(0, 10)).toBe('2026-03-15');
    expect(parseDateValue('46096').value.toISOString().slice(0, 10)).toBe('2026-03-15');
    expect(parseDateValue('31/02/2026').error).toBeDefined();

    expect(parseSmartNumber('15.000.000 VND').value).toBe(15000000);
    expect(parseSmartNumber('12,500,000').value).toBe(12500000);
    expect(parseSmartNumber('-500').error).toBeDefined();

    expect(parseGender('Nữ').value).toBe('FEMALE');
    expect(parseEmploymentType('Toàn thời gian').value).toBe('FULL_TIME');
    expect(parseWorkMode('Kết hợp').value).toBe('HYBRID');
    expect(parseStatus('Thử việc').value).toBe('PROBATION');
  });

  test('rejects unsupported file extensions and missing employee code header', async () => {
    await expect(parseEmployeeImportFile({
      originalname: 'staff.txt',
      buffer: Buffer.from('hello', 'utf8'),
    })).rejects.toThrow('Unsupported file type');

    await expect(parseEmployeeImportFile({
      originalname: 'staff.csv',
      buffer: Buffer.from('Họ và tên,Email\nA,a@lng.co\n', 'utf8'),
    })).rejects.toThrow('Employee Code');
  });
});
