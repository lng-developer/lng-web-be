const path = require('path');
const { buffer: readBuffer } = require('node:stream/consumers');
const { Parser } = require('htmlparser2');
const { fromBufferPromise } = require('yauzl');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const {
  hrEmployeeStatuses,
  hrEmploymentTypes,
  hrWorkModes,
} = require('../constants/hr.constants');

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 500;
const MAX_CELL_LENGTH = 2048;
const MAX_COLUMNS = 64;
const MAX_XML_TOKENS = 200000;
const HEADER_SCAN_ROWS = 10;

const SUPPORTED_EXTENSIONS = new Set(['.xlsx', '.csv', '.tsv']);

const HEADER_ALIASES = Object.freeze({
  employeeCode: [
    'manv', 'manhanvien', 'employeecode', 'staffcode', 'empcode', 'code', 'idnv',
  ],
  fullName: [
    'hovaten', 'hoten', 'tennhanvien', 'fullname', 'name', 'employeename', 'staffname',
  ],
  workEmail: [
    'emailcongviec', 'emailcongty', 'workemail', 'companyemail', 'email',
  ],
  role: [
    'vaitro', 'vaitrobandau', 'role', 'rolename', 'rolecode', 'initialrole',
  ],
  gender: [
    'gioitinh', 'gender', 'sex',
  ],
  birthDate: [
    'ngaysinh', 'birthdate', 'dateofbirth', 'dob',
  ],
  phoneNumber: [
    'sodienthoai', 'sdt', 'dienthoai', 'phone', 'phonenumber', 'mobile',
  ],
  personalEmail: [
    'emailcanhan', 'personalemail',
  ],
  address: [
    'diachi', 'address',
  ],
  department: [
    'phongban', 'bophan', 'department', 'departmentcode', 'departmentname', 'dept', 'deptcode',
  ],
  team: [
    'nhom', 'team', 'teamcode', 'teamname', 'to',
  ],
  jobTitle: [
    'chucdanh', 'chucvu', 'vitri', 'jobtitle', 'position', 'title',
  ],
  jobLevel: [
    'capbac', 'level', 'joblevel',
  ],
  employmentType: [
    'loaihinhlamviec', 'loaihinhcongviec', 'loainv', 'loainhanvien', 'employmenttype',
  ],
  workMode: [
    'hinhthuclamviec', 'chedolamviec', 'workmode',
  ],
  status: [
    'trangthai', 'trangthailamviec', 'status',
  ],
  startDate: [
    'ngayvaolam', 'ngaybatdau', 'startdate', 'hiredate', 'hireddate',
  ],
  probationEndDate: [
    'ngayketthucthuviec', 'ngaycthuc', 'ngaychinhthuc', 'probationenddate',
  ],
  endDate: [
    'ngaynghiviec', 'ngayketthuc', 'enddate', 'resigneddate',
  ],
  contractType: [
    'loaihopdong', 'contracttype',
  ],
  contractNumber: [
    'sohopdong', 'contractnumber', 'contractno',
  ],
  contractStartDate: [
    'ngaybatdauhd', 'ngaybatdauhopdong', 'contractstartdate',
  ],
  contractEndDate: [
    'ngayketthuchd', 'ngayketthuchopdong', 'contractenddate',
  ],
  promotionDate: [
    'ngaythangchuc', 'promotiondate',
  ],
  transferDate: [
    'ngaydieuchuyen', 'transferdate',
  ],
  dependants: [
    'songuoiphuthuoc', 'nguoiphuthuoc', 'dependants', 'dependents',
  ],
  baseCurrency: [
    'tiente', 'donvitiente', 'currency', 'basecurrency',
  ],
  baseSalary: [
    'luongcoban', 'luongchinh', 'basesalary', 'salary',
  ],
  lunchAllowance: [
    'phucapantrua', 'phucaptienan', 'lunchallowance', 'pcan',
  ],
  fuelAllowance: [
    'phucapxangxe', 'fuelallowance', 'travelallowance', 'pcxangxe',
  ],
  otherAllowance: [
    'phucapkhac', 'otherallowance', 'pckhac',
  ],
  responsibilityAllowance: [
    'phucaptrachnhiem', 'phucapquanly', 'pctrachnhiem', 'responsibilityallowance',
  ],
  identityCard: [
    'cmndcccd', 'cccd', 'cmnd', 'identitycard', 'idcard', 'cancuoc',
  ],
  taxIdentification: [
    'masothue', 'mst', 'taxidentification', 'taxid',
  ],
  socialInsuranceNumber: [
    'sobhxh', 'bhxh', 'socialinsurancenumber', 'socialinsurance',
  ],
  bankName: [
    'nganhang', 'tennganhang', 'bankname', 'bank',
  ],
  bankAccountNumber: [
    'sotaikhoan', 'stk', 'sotaikhoannganhang', 'accountnumber', 'bankaccountnumber',
    'tknganhangvpbank', 'tknganhang',
  ],
  emergencyContactName: [
    'nguoilienhekhancap', 'tennguoilienhekhancap', 'emergencycontactname', 'emergencyname',
  ],
  emergencyContactPhone: [
    'sdtkhancap', 'sodienthoaikhancap', 'emergencycontactphone', 'emergencyphone',
  ],
  emergencyContactRelation: [
    'quanhekhancap', 'quanhe', 'emergencycontactrelation', 'emergencyrelation', 'relation',
  ],
});

const TEMPLATE_COLUMNS = Object.freeze([
  { key: 'employeeCode', header: 'Mã NV*', width: 16 },
  { key: 'fullName', header: 'Họ và tên*', width: 24 },
  { key: 'workEmail', header: 'Email công việc*', width: 28 },
  { key: 'role', header: 'Vai trò', width: 18 },
  { key: 'department', header: 'Phòng ban', width: 20 },
  { key: 'team', header: 'Nhóm', width: 20 },
  { key: 'jobTitle', header: 'Chức danh', width: 22 },
  { key: 'jobLevel', header: 'Cấp bậc', width: 14 },
  { key: 'employmentType', header: 'Loại hình làm việc', width: 20 },
  { key: 'workMode', header: 'Hình thức làm việc', width: 20 },
  { key: 'status', header: 'Trạng thái', width: 16 },
  { key: 'startDate', header: 'Ngày vào làm', width: 16 },
  { key: 'probationEndDate', header: 'Ngày kết thúc thử việc', width: 22 },
  { key: 'endDate', header: 'Ngày nghỉ việc', width: 16 },
  { key: 'gender', header: 'Giới tính', width: 12 },
  { key: 'birthDate', header: 'Ngày sinh', width: 15 },
  { key: 'phoneNumber', header: 'Số điện thoại', width: 16 },
  { key: 'personalEmail', header: 'Email cá nhân', width: 26 },
  { key: 'address', header: 'Địa chỉ', width: 30 },
  { key: 'contractType', header: 'Loại hợp đồng', width: 18 },
  { key: 'contractNumber', header: 'Số hợp đồng', width: 18 },
  { key: 'contractStartDate', header: 'Ngày bắt đầu HĐ', width: 18 },
  { key: 'contractEndDate', header: 'Ngày kết thúc HĐ', width: 18 },
  { key: 'dependants', header: 'Số người phụ thuộc', width: 20 },
  { key: 'baseCurrency', header: 'Tiền tệ', width: 10 },
  { key: 'baseSalary', header: 'Lương cơ bản', width: 16 },
  { key: 'lunchAllowance', header: 'Phụ cấp ăn trưa', width: 18 },
  { key: 'fuelAllowance', header: 'Phụ cấp xăng xe', width: 18 },
  { key: 'otherAllowance', header: 'Phụ cấp khác', width: 16 },
  { key: 'responsibilityAllowance', header: 'Phụ cấp trách nhiệm', width: 20 },
  { key: 'identityCard', header: 'CMND/CCCD', width: 18 },
  { key: 'taxIdentification', header: 'Mã số thuế', width: 16 },
  { key: 'socialInsuranceNumber', header: 'Số BHXH', width: 16 },
  { key: 'bankName', header: 'Ngân hàng', width: 16 },
  { key: 'bankAccountNumber', header: 'Số tài khoản', width: 20 },
  { key: 'emergencyContactName', header: 'Người liên hệ khẩn cấp', width: 24 },
  { key: 'emergencyContactPhone', header: 'SĐT khẩn cấp', width: 16 },
  { key: 'emergencyContactRelation', header: 'Quan hệ khẩn cấp', width: 18 },
]);

const GENDER_MAP = Object.freeze({
  nam: 'MALE',
  male: 'MALE',
  m: 'MALE',
  nu: 'FEMALE',
  female: 'FEMALE',
  f: 'FEMALE',
  khac: 'OTHER',
  other: 'OTHER',
});

const EMPLOYMENT_TYPE_MAP = Object.freeze({
  fulltime: hrEmploymentTypes.FULL_TIME,
  toanthoigian: hrEmploymentTypes.FULL_TIME,
  chinhthuc: hrEmploymentTypes.FULL_TIME,
  parttime: hrEmploymentTypes.PART_TIME,
  banthoigian: hrEmploymentTypes.PART_TIME,
  internship: hrEmploymentTypes.INTERNSHIP,
  intern: hrEmploymentTypes.INTERNSHIP,
  thuctap: hrEmploymentTypes.INTERNSHIP,
  thuctapsinh: hrEmploymentTypes.INTERNSHIP,
  contract: hrEmploymentTypes.CONTRACT,
  hopdong: hrEmploymentTypes.CONTRACT,
  congtacvien: hrEmploymentTypes.CONTRACT,
});

const WORK_MODE_MAP = Object.freeze({
  onsite: hrWorkModes.ONSITE,
  taivanphong: hrWorkModes.ONSITE,
  vanphong: hrWorkModes.ONSITE,
  remote: hrWorkModes.REMOTE,
  tuxa: hrWorkModes.REMOTE,
  hybrid: hrWorkModes.HYBRID,
  kethop: hrWorkModes.HYBRID,
});

const STATUS_MAP = Object.freeze({
  active: hrEmployeeStatuses.ACTIVE,
  danglamviec: hrEmployeeStatuses.ACTIVE,
  hoatdong: hrEmployeeStatuses.ACTIVE,
  probation: hrEmployeeStatuses.PROBATION,
  thuviec: hrEmployeeStatuses.PROBATION,
  dangthuviec: hrEmployeeStatuses.PROBATION,
  onleave: hrEmployeeStatuses.ON_LEAVE,
  dangnghiphep: hrEmployeeStatuses.ON_LEAVE,
  nghiphep: hrEmployeeStatuses.ON_LEAVE,
  suspended: hrEmployeeStatuses.SUSPENDED,
  tamdinhchi: hrEmployeeStatuses.SUSPENDED,
  tamngung: hrEmployeeStatuses.SUSPENDED,
  resigned: hrEmployeeStatuses.RESIGNED,
  danghiviec: hrEmployeeStatuses.RESIGNED,
  nghiviec: hrEmployeeStatuses.RESIGNED,
  danghi: hrEmployeeStatuses.RESIGNED,
  terminated: hrEmployeeStatuses.RESIGNED,
  dasathai: hrEmployeeStatuses.RESIGNED,
});

function validationError(message, details) {
  return new AppError(message, httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR, details);
}

function removeAccents(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function normalizeKey(value = '') {
  return removeAccents(String(value).normalize('NFC'))
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

const ALIAS_TO_FIELD = new Map(
  Object.entries(HEADER_ALIASES).flatMap(([field, aliases]) => (
    aliases.map((alias) => [normalizeKey(alias), field])
  )),
);

function mapHeaderToField(header) {
  const cleaned = normalizeKey(header);
  if (!cleaned) return null;
  return ALIAS_TO_FIELD.get(cleaned) || null;
}

function columnLettersToIndex(ref = '') {
  const match = /^([A-Za-z]+)/.exec(String(ref));
  if (!match) return -1;
  return match[1]
    .toUpperCase()
    .split('')
    .reduce((acc, ch) => (acc * 26) + (ch.charCodeAt(0) - 64), 0) - 1;
}

function parseXml(xml, open, text, close) {
  const stack = [];
  let tokenCount = 0;
  const parser = new Parser({
    onattribute() {
      if (++tokenCount > MAX_XML_TOKENS) throw validationError('Spreadsheet XML exceeds allowed complexity');
    },
    onprocessinginstruction(name) {
      if (name !== '?xml') throw validationError('Invalid spreadsheet XML');
    },
    onopentag(name, attributes) {
      if (++tokenCount > MAX_XML_TOKENS || stack.length >= 32) {
        throw validationError('Spreadsheet XML exceeds allowed complexity');
      }
      const tag = name.split(':').pop();
      stack.push(tag);
      open(tag, attributes);
    },
    ontext(value) {
      if (!stack.includes('rPh')) text?.(stack.at(-1), value);
    },
    onclosetag(_, implied) {
      if (implied && xml.slice(parser.endIndex - 1, parser.endIndex + 1) !== '/>') {
        throw validationError('Malformed spreadsheet XML');
      }
      close?.(stack.pop());
    },
  }, { xmlMode: true });
  parser.end(xml);
}

function parseSharedStrings(xml) {
  const strings = [];
  let current = '';
  parseXml(xml, (tag) => {
    if (tag === 'si') current = '';
  }, (tag, value) => {
    if (tag === 't') {
      current += value;
      if (current.length > MAX_CELL_LENGTH) {
        throw validationError('Spreadsheet cell exceeds maximum allowed length');
      }
    }
  }, (tag) => {
    if (tag === 'si') strings.push(current);
  });
  return strings;
}

function decodeXlsxCell(raw, type, strings) {
  if (raw === '' || raw === undefined) return '';
  if (type === 'inlineStr' || type === 'str' || type === 'd') return raw;
  if (type === 's') {
    const idx = Number(raw);
    if (!Number.isInteger(idx) || idx < 0 || strings[idx] === undefined) {
      throw validationError('Invalid shared string reference in workbook');
    }
    return strings[idx];
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  if (type === 'e') return '';
  return raw;
}

function parseWorksheetXml(xml, strings) {
  const rows = [];
  let currentRow = null;
  let currentColumn = -1;
  let cellType;
  let cellRaw;

  parseXml(xml, (tag, attrs) => {
    if (tag === 'row') {
      currentRow = [];
      currentColumn = -1;
    } else if (tag === 'c' && currentRow) {
      const idx = attrs.r ? columnLettersToIndex(attrs.r) : currentColumn + 1;
      if (idx < 0 || idx >= MAX_COLUMNS) return;
      currentColumn = idx;
      cellType = attrs.t || '';
      cellRaw = '';
    }
  }, (tag, value) => {
    if (cellRaw === undefined) return;
    if (cellType === 'inlineStr' && tag === 't') {
      cellRaw += value;
    } else if (cellType !== 'inlineStr' && tag === 'v') {
      cellRaw += value;
    }
    if (cellRaw.length > MAX_CELL_LENGTH) {
      throw validationError('Spreadsheet cell exceeds maximum allowed length');
    }
  }, (tag) => {
    if (tag === 'c' && currentRow && cellRaw !== undefined) {
      currentRow[currentColumn] = decodeXlsxCell(cellRaw, cellType, strings);
      cellRaw = undefined;
    } else if (tag === 'row' && currentRow) {
      for (let i = 0; i < currentRow.length; i += 1) {
        if (currentRow[i] === undefined) currentRow[i] = '';
      }
      rows.push(currentRow);
      currentRow = null;
    }
  });

  return rows;
}

async function readXlsxGrid(buffer) {
  let zip;
  try {
    zip = await fromBufferPromise(buffer, { validateEntrySizes: true, strictFileNames: true });
    if (zip.entryCount > 256) throw validationError('Invalid Excel workbook');
    const entries = new Map();
    let totalSize = 0;
    for await (const entry of zip.eachEntry()) {
      totalSize += entry.uncompressedSize;
      if (totalSize > 20 * 1024 * 1024 || entries.has(entry.fileName) || entry.isEncrypted()) {
        throw validationError('Invalid Excel workbook');
      }
      entries.set(entry.fileName, entry);
    }

    async function readXml(name) {
      const entry = entries.get(name);
      if (!entry) throw validationError('Invalid Excel workbook structure');
      const stream = await zip.openReadStreamPromise(entry);
      return new TextDecoder('utf-8', { fatal: true }).decode(await readBuffer(stream));
    }

    let firstSheetRelId = null;
    let date1904 = false;
    parseXml(await readXml('xl/workbook.xml'), (tag, attrs) => {
      if (tag === 'sheet' && !firstSheetRelId) firstSheetRelId = attrs['r:id'] || attrs.id || null;
      if (tag === 'workbookPr') date1904 = ['1', 'true'].includes(String(attrs.date1904 || '').toLowerCase());
    });

    let sheetPath = null;
    parseXml(await readXml('xl/_rels/workbook.xml.rels'), (tag, attrs) => {
      if (tag !== 'Relationship' || attrs.Id !== firstSheetRelId) return;
      if (attrs.TargetMode === 'External') throw validationError('External workbook links are not allowed');
      const target = String(attrs.Target || '').replace(/^\/+/, '');
      sheetPath = target.startsWith('xl/') ? target : `xl/${target}`;
    });

    if (!sheetPath || !entries.has(sheetPath)) {
      throw validationError('Unable to locate worksheet in Excel file');
    }

    const strings = entries.has('xl/sharedStrings.xml')
      ? parseSharedStrings(await readXml('xl/sharedStrings.xml'))
      : [];
    const rows = parseWorksheetXml(await readXml(sheetPath), strings);
    return { rows, date1904 };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw validationError('Unable to read Excel file. Please upload a valid .xlsx or .csv file.');
  } finally {
    zip?.close();
  }
}

function detectDelimiter(text, extension) {
  if (extension === '.tsv') return '\t';
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = [
    { delimiter: ',', count: (firstLine.match(/,/g) || []).length },
    { delimiter: ';', count: (firstLine.match(/;/g) || []).length },
    { delimiter: '\t', count: (firstLine.match(/\t/g) || []).length },
  ].sort((a, b) => b.count - a.count);
  return counts[0].count > 0 ? counts[0].delimiter : ',';
}

function parseDelimitedGrid(buffer, extension) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(text, extension);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (quoted) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return { rows, date1904: false };
}

function isRowEmpty(row = []) {
  return !row.some((cell) => String(cell ?? '').trim() !== '');
}

async function parseEmployeeImportFile(file = {}) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw validationError('Import file is required');
  }
  if (file.buffer.length > MAX_IMPORT_BYTES) {
    throw validationError('Import file exceeds the 5MB size limit');
  }

  const extension = path.extname(file.originalname || '').toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(extension)) {
    throw validationError('Unsupported file type. Please upload an .xlsx, .csv, or .tsv file.');
  }

  const { rows: grid, date1904 } = extension === '.xlsx'
    ? await readXlsxGrid(file.buffer)
    : parseDelimitedGrid(file.buffer, extension);

  if (!grid.length) {
    throw validationError('Import file has no data');
  }

  let headerRowIndex = -1;
  let columnFieldMap = new Map();

  for (let i = 0; i < Math.min(grid.length, HEADER_SCAN_ROWS); i += 1) {
    const candidate = grid[i] || [];
    const mapped = new Map();
    let hasEmployeeCode = false;
    candidate.forEach((headerCell, colIndex) => {
      const field = mapHeaderToField(headerCell);
      if (field && !mapped.has(colIndex)) {
        mapped.set(colIndex, field);
        if (field === 'employeeCode') hasEmployeeCode = true;
      }
    });
    if (hasEmployeeCode) {
      headerRowIndex = i;
      columnFieldMap = mapped;
      break;
    }
  }

  if (headerRowIndex === -1) {
    throw validationError(
      'Header row with an Employee Code column (e.g. "Mã NV" or "Employee Code") was not found.',
    );
  }

  const records = [];
  for (let i = headerRowIndex + 1; i < grid.length; i += 1) {
    const rowValues = grid[i] || [];
    if (isRowEmpty(rowValues)) continue;

    const fields = {};
    columnFieldMap.forEach((fieldName, colIndex) => {
      const value = rowValues[colIndex] === undefined ? '' : String(rowValues[colIndex]).trim();
      if (value !== '' && fields[fieldName] === undefined) {
        fields[fieldName] = value;
      }
    });

    if (Object.keys(fields).length === 0) continue;
    records.push({ rowNumber: i + 1, fields });

    if (records.length > MAX_IMPORT_ROWS) {
      throw validationError(`Import file exceeds the maximum of ${MAX_IMPORT_ROWS} employee rows per batch`);
    }
  }

  if (!records.length) {
    throw validationError('Import file contains headers only and no employee rows');
  }

  return {
    date1904,
    headers: [...new Set(columnFieldMap.values())],
    rows: records,
  };
}

function parseDateValue(raw, { date1904 = false } = {}) {
  const value = String(raw ?? '').trim();
  if (!value) return { value: undefined };

  // Excel serial date (e.g., 45306 -> 2024-01-15)
  if (/^\d{4,6}(?:\.\d+)?$/.test(value)) {
    const serial = Number(value);
    if (serial >= 1 && serial <= 100000) {
      const days = Math.floor(serial);
      if (!date1904 && days === 60) return { error: `Invalid date "${value}"` };
      const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
      const date = new Date(epoch + days * 86400000);
      if (Number.isFinite(date.getTime())) return { value: date };
    }
  }

  // ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T.*)?$/.exec(value);
  if (isoMatch) {
    const [, yearStr, monthStr, dayStr] = isoMatch;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year
      && date.getUTCMonth() === month - 1
      && date.getUTCDate() === day
    ) {
      return { value: date };
    }
    return { error: `Invalid date "${value}"` };
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const dmyMatch = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(value);
  if (dmyMatch) {
    const [, dayStr, monthStr, yearStr] = dmyMatch;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year
      && date.getUTCMonth() === month - 1
      && date.getUTCDate() === day
    ) {
      return { value: date };
    }
    return { error: `Invalid date "${value}"` };
  }

  return { error: `Invalid date "${value}". Use YYYY-MM-DD or DD/MM/YYYY.` };
}

function parseSmartNumber(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: undefined };

  let cleaned = text.replace(/[₫đ$VND\s]/gi, '');
  if (!cleaned) return { value: undefined };

  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(/,/g, '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    cleaned = parts.length > 1 && parts[parts.length - 1].length === 3
      ? cleaned.replace(/,/g, '')
      : cleaned.replace(/,/g, '.');
  } else if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length > 1 && parts[parts.length - 1].length === 3) {
      cleaned = cleaned.replace(/\./g, '');
    }
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { error: `Invalid non-negative number "${text}"` };
  }
  return { value: parsed };
}

function parseNonNegativeInteger(raw) {
  const result = parseSmartNumber(raw);
  if (result.error || result.value === undefined) return result;
  if (!Number.isInteger(result.value)) {
    return { error: `Invalid whole number "${raw}"` };
  }
  return { value: result.value };
}

function parseEnum(raw, map, label) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: undefined };
  const resolved = map[normalizeKey(text)];
  if (!resolved) return { error: `Invalid ${label} "${text}"` };
  return { value: resolved };
}

function parseGender(raw) {
  return parseEnum(raw, GENDER_MAP, 'gender');
}

function parseEmploymentType(raw) {
  return parseEnum(raw, EMPLOYMENT_TYPE_MAP, 'employment type');
}

function parseWorkMode(raw) {
  return parseEnum(raw, WORK_MODE_MAP, 'work mode');
}

function parseStatus(raw) {
  return parseEnum(raw, STATUS_MAP, 'status');
}

async function buildEmployeeImportTemplate({ departments = [], teams = [], roles = [] } = {}) {
  const writeExcelFile = require('write-excel-file/node');
  const heading = (values) => values.map((value) => ({
    value,
    fontWeight: 'bold',
    backgroundColor: '#E8F0FE',
  }));
  const textCell = (value) => ({ value: String(value ?? ''), type: String });

  const sampleDepartment = departments[0]?.code || departments[0]?.name || 'SALE';
  const sampleTeam = teams.find((team) => String(team.departmentId) === String(departments[0]?.id))?.code
    || teams[0]?.code
    || teams[0]?.name
    || '';
  const sampleRole = roles[0]?.name || 'Employee';

  const exampleRows = [
    {
      employeeCode: 'NV001',
      fullName: 'Nguyễn Văn A',
      workEmail: 'nva@lng.co',
      role: sampleRole,
      department: sampleDepartment,
      team: sampleTeam,
      jobTitle: 'Nhân viên kinh doanh',
      jobLevel: 'Junior',
      employmentType: 'FULL_TIME',
      workMode: 'ONSITE',
      status: 'PROBATION',
      startDate: '2026-01-15',
      probationEndDate: '2026-03-15',
      endDate: '',
      gender: 'Nam',
      birthDate: '1998-05-20',
      phoneNumber: '0901234567',
      personalEmail: 'nguyenvana@gmail.com',
      address: '123 Nguyễn Trãi, Hà Nội',
      contractType: 'Hợp đồng thử việc',
      contractNumber: 'HD-2026-001',
      contractStartDate: '2026-01-15',
      contractEndDate: '2026-03-15',
      dependants: '0',
      baseCurrency: 'VND',
      baseSalary: '12000000',
      lunchAllowance: '730000',
      fuelAllowance: '300000',
      otherAllowance: '0',
      responsibilityAllowance: '0',
      identityCard: '001098001234',
      taxIdentification: '8123456789',
      socialInsuranceNumber: '0123456789',
      bankName: 'VCB',
      bankAccountNumber: '0011001234567',
      emergencyContactName: 'Nguyễn Văn B',
      emergencyContactPhone: '0912345678',
      emergencyContactRelation: 'Anh trai',
    },
    {
      employeeCode: 'NV002',
      fullName: 'Trần Thị B',
      workEmail: 'ttb@lng.co',
      role: sampleRole,
      department: sampleDepartment,
      team: sampleTeam,
      jobTitle: 'Trưởng nhóm',
      jobLevel: 'Senior',
      employmentType: 'FULL_TIME',
      workMode: 'HYBRID',
      status: 'ACTIVE',
      startDate: '2025-06-01',
      probationEndDate: '2025-08-01',
      endDate: '',
      gender: 'Nữ',
      birthDate: '1995-11-10',
      phoneNumber: '0987654321',
      personalEmail: 'tranthib@gmail.com',
      address: '456 Cầu Giấy, Hà Nội',
      contractType: 'Hợp đồng 1 năm',
      contractNumber: 'HD-2025-018',
      contractStartDate: '2025-08-01',
      contractEndDate: '2026-08-01',
      dependants: '1',
      baseCurrency: 'VND',
      baseSalary: '18000000',
      lunchAllowance: '730000',
      fuelAllowance: '500000',
      otherAllowance: '0',
      responsibilityAllowance: '1500000',
      identityCard: '001195009876',
      taxIdentification: '8987654321',
      socialInsuranceNumber: '0987654321',
      bankName: 'TCB',
      bankAccountNumber: '19031234567890',
      emergencyContactName: 'Trần Văn C',
      emergencyContactPhone: '0909888777',
      emergencyContactRelation: 'Chồng',
    },
  ];

  const guideRows = [
    [{ value: 'HƯỚNG DẪN IMPORT DANH SÁCH NHÂN SỰ THEO MÃ NHÂN VIÊN', fontWeight: 'bold' }],
    [textCell('1. Nhập dữ liệu ở sheet "NhanVien" và giữ nguyên dòng tiêu đề cột.')],
    [textCell('2. Mã NV là khóa định danh bắt buộc và không được trùng nhau trong cùng một file.')],
    [textCell('3. Nếu Mã NV chưa tồn tại: hệ thống tạo mới tài khoản đăng nhập (mật khẩu mặc định 123456, bắt buộc đổi khi đăng nhập) và hồ sơ nhân sự. Bắt buộc có: Mã NV, Họ và tên, Email công việc, và Vai trò (hoặc chọn Vai trò mặc định trên màn hình import).')],
    [textCell('4. Nếu Mã NV đã tồn tại: hệ thống chỉ cập nhật các cột có dữ liệu, bỏ qua các ô để trống. Không cho phép đổi Email công việc của nhân sự đã tồn tại.')],
    [textCell('5. Định dạng ngày: YYYY-MM-DD (VD: 2026-01-15) hoặc DD/MM/YYYY (VD: 15/01/2026).')],
    [textCell('6. Giá trị hợp lệ — Giới tính: Nam / Nữ / Khác (hoặc MALE / FEMALE / OTHER).')],
    [textCell('7. Giá trị hợp lệ — Loại hình làm việc: FULL_TIME / PART_TIME / INTERNSHIP / CONTRACT (hoặc Toàn thời gian / Bán thời gian / Thực tập / Hợp đồng).')],
    [textCell('8. Giá trị hợp lệ — Hình thức làm việc: ONSITE / REMOTE / HYBRID (hoặc Tại văn phòng / Từ xa / Kết hợp).')],
    [textCell('9. Giá trị hợp lệ — Trạng thái: ACTIVE / PROBATION / ON_LEAVE / SUSPENDED / RESIGNED (hoặc Đang làm việc / Thử việc / Đang nghỉ phép / Tạm đình chỉ / Đã nghỉ việc).')],
    [textCell('10. Các trường lương, phụ cấp, CCCD, MST, BHXH, ngân hàng yêu cầu quyền HR_COMPENSATION:WRITE khi cập nhật.')],
    [textCell('11. Tối đa 500 nhân sự / 1 lần import, dung lượng file tối đa 5MB (.xlsx hoặc .csv).')],
    [],
    heading(['Danh mục', 'Mã', 'Tên hiển thị', 'Ghi chú']),
    ...departments.map((department) => [
      textCell('Phòng ban'),
      textCell(department.code || ''),
      textCell(department.name || ''),
      textCell('Dùng cột Mã hoặc Tên ở cột Phòng ban'),
    ]),
    ...teams.map((team) => {
      const parentDepartment = departments.find((dept) => String(dept.id) === String(team.departmentId));
      return [
        textCell('Nhóm'),
        textCell(team.code || ''),
        textCell(team.name || ''),
        textCell(parentDepartment ? `Thuộc phòng ban: ${parentDepartment.name}` : ''),
      ];
    }),
    ...roles.map((role) => [
      textCell('Vai trò'),
      textCell(role.code || ''),
      textCell(role.name || ''),
      textCell(role.description || ''),
    ]),
  ];

  const content = await writeExcelFile([
    {
      sheet: 'NhanVien',
      data: [heading(TEMPLATE_COLUMNS.map((col) => col.header))],
      columns: TEMPLATE_COLUMNS.map(({ width }) => ({ width })),
      stickyRowsCount: 1,
    },
    {
      sheet: 'ViDu',
      data: [
        heading(TEMPLATE_COLUMNS.map((col) => col.header)),
        ...exampleRows.map((row) => TEMPLATE_COLUMNS.map(({ key }) => textCell(row[key]))),
      ],
      columns: TEMPLATE_COLUMNS.map(({ width }) => ({ width })),
      stickyRowsCount: 1,
    },
    {
      sheet: 'HuongDan',
      data: guideRows,
      columns: [{ width: 22 }, { width: 24 }, { width: 32 }, { width: 52 }],
    },
  ]).toBuffer();

  return {
    filename: 'employee-import-template.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    content,
  };
}

function formatDateIso(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
}

const EXPORT_BASE_COLUMNS = Object.freeze([
  { key: 'employeeCode', header: 'Mã NV*', width: 16 },
  { key: 'fullName', header: 'Họ và tên*', width: 24 },
  { key: 'workEmail', header: 'Email công việc*', width: 28 },
  { key: 'department', header: 'Phòng ban', width: 20 },
  { key: 'team', header: 'Nhóm', width: 20 },
  { key: 'jobTitle', header: 'Chức danh', width: 22 },
  { key: 'jobLevel', header: 'Cấp bậc', width: 14 },
  { key: 'employmentType', header: 'Loại hình làm việc', width: 20 },
  { key: 'workMode', header: 'Hình thức làm việc', width: 20 },
  { key: 'status', header: 'Trạng thái', width: 16 },
  { key: 'startDate', header: 'Ngày vào làm', width: 16 },
  { key: 'probationEndDate', header: 'Ngày kết thúc thử việc', width: 22 },
  { key: 'endDate', header: 'Ngày nghỉ việc', width: 16 },
  { key: 'gender', header: 'Giới tính', width: 12 },
  { key: 'birthDate', header: 'Ngày sinh', width: 15 },
  { key: 'phoneNumber', header: 'Số điện thoại', width: 16 },
  { key: 'personalEmail', header: 'Email cá nhân', width: 26 },
  { key: 'address', header: 'Địa chỉ', width: 30 },
  { key: 'contractType', header: 'Loại hợp đồng', width: 18 },
  { key: 'contractNumber', header: 'Số hợp đồng', width: 18 },
  { key: 'contractStartDate', header: 'Ngày bắt đầu HĐ', width: 18 },
  { key: 'contractEndDate', header: 'Ngày kết thúc HĐ', width: 18 },
  { key: 'dependants', header: 'Số người phụ thuộc', width: 20 },
  { key: 'emergencyContactName', header: 'Người liên hệ khẩn cấp', width: 24 },
  { key: 'emergencyContactPhone', header: 'SĐT khẩn cấp', width: 16 },
  { key: 'emergencyContactRelation', header: 'Quan hệ khẩn cấp', width: 18 },
]);

const EXPORT_SENSITIVE_COLUMNS = Object.freeze([
  { key: 'baseCurrency', header: 'Tiền tệ', width: 10 },
  { key: 'baseSalary', header: 'Lương cơ bản', width: 16 },
  { key: 'lunchAllowance', header: 'Phụ cấp ăn trưa', width: 18 },
  { key: 'fuelAllowance', header: 'Phụ cấp xăng xe', width: 18 },
  { key: 'otherAllowance', header: 'Phụ cấp khác', width: 16 },
  { key: 'responsibilityAllowance', header: 'Phụ cấp trách nhiệm', width: 20 },
  { key: 'identityCard', header: 'CMND/CCCD', width: 18 },
  { key: 'taxIdentification', header: 'Mã số thuế', width: 16 },
  { key: 'socialInsuranceNumber', header: 'Số BHXH', width: 16 },
  { key: 'bankName', header: 'Ngân hàng', width: 16 },
  { key: 'bankAccountNumber', header: 'Số tài khoản', width: 20 },
]);

async function buildEmployeeExportWorkbook(rows = [], { includeSensitive = false } = {}) {
  const writeExcelFile = require('write-excel-file/node');
  const columns = includeSensitive
    ? [...EXPORT_BASE_COLUMNS, ...EXPORT_SENSITIVE_COLUMNS]
    : EXPORT_BASE_COLUMNS;
  const heading = columns.map((col) => ({
    value: col.header,
    fontWeight: 'bold',
    backgroundColor: '#E8F0FE',
  }));
  const textCell = (value) => ({ value: String(value ?? ''), type: String });
  const numberCell = (value) => (
    typeof value === 'number' && Number.isFinite(value)
      ? { value, type: Number }
      : textCell('')
  );

  const dataRows = rows.map((item) => {
    const map = {
      employeeCode: textCell(item.employeeCode || ''),
      fullName: textCell(item.fullName || ''),
      workEmail: textCell(item.workEmail || ''),
      department: textCell(item.departmentName || ''),
      team: textCell(item.teamName || ''),
      jobTitle: textCell(item.jobTitle || ''),
      jobLevel: textCell(item.jobLevel || ''),
      employmentType: textCell(item.employmentType || ''),
      workMode: textCell(item.workMode || ''),
      status: textCell(item.status || ''),
      startDate: textCell(formatDateIso(item.startDate)),
      probationEndDate: textCell(formatDateIso(item.probationEndDate)),
      endDate: textCell(formatDateIso(item.endDate)),
      gender: textCell(item.gender || ''),
      birthDate: textCell(formatDateIso(item.birthDate)),
      phoneNumber: textCell(item.phoneNumber || ''),
      personalEmail: textCell(item.personalEmail || ''),
      address: textCell(item.address || ''),
      contractType: textCell(item.contractType || ''),
      contractNumber: textCell(item.contractNumber || ''),
      contractStartDate: textCell(formatDateIso(item.contractStartDate)),
      contractEndDate: textCell(formatDateIso(item.contractEndDate)),
      dependants: numberCell(item.dependants ?? 0),
      emergencyContactName: textCell(item.emergencyContact?.name || ''),
      emergencyContactPhone: textCell(item.emergencyContact?.phone || ''),
      emergencyContactRelation: textCell(item.emergencyContact?.relation || ''),
      baseCurrency: textCell(item.baseCurrency || 'VND'),
      baseSalary: numberCell(item.baseSalary ?? 0),
      lunchAllowance: numberCell(item.allowances?.lunch ?? 0),
      fuelAllowance: numberCell(item.allowances?.fuel ?? 0),
      otherAllowance: numberCell(item.allowances?.other ?? 0),
      responsibilityAllowance: numberCell(item.responsibilityAllowance ?? 0),
      identityCard: textCell(item.identityCard || ''),
      taxIdentification: textCell(item.taxIdentification || ''),
      socialInsuranceNumber: textCell(item.socialInsuranceNumber || ''),
      bankName: textCell(item.bankAccount?.bankName || ''),
      bankAccountNumber: textCell(item.bankAccount?.accountNumber || ''),
    };
    return columns.map((col) => map[col.key]);
  });

  const dateStamp = new Date().toISOString().slice(0, 10);
  const content = await writeExcelFile([
    {
      sheet: 'NhanVien',
      data: [heading, ...dataRows],
      columns: columns.map(({ width }) => ({ width })),
      stickyRowsCount: 1,
    },
  ]).toBuffer();

  return {
    filename: `Bang_quan_ly_nhan_vien_${dateStamp}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    content,
  };
}

module.exports = {
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  TEMPLATE_COLUMNS,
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
};
