const writeExcelFile = require('write-excel-file/node');
const { zipSync } = require('fflate');
const { readTrackingXlsx } = require('../../../src/modules/shipment/services/manualTrackingXlsx.service');

const headers = ['Order ID', 'Vendor Order ID', 'Carrier', 'Shipping Method', 'Tracking Number', 'Ship Date'];
const invalid = { name: 'AppError', statusCode: 400, code: 'VALIDATION_ERROR' };

function workbook(rows, extra = {}) {
  return Buffer.from(zipSync({
    'xl/workbook.xml': Buffer.from('<workbook><sheets><sheet r:id="rId2"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': Buffer.from('<Relationships><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': Buffer.from('<worksheet><sheetData><row><c><v>9</v></c></row></sheetData></worksheet>'),
    'xl/worksheets/sheet2.xml': Buffer.from(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
    ...extra,
  }));
}

test('reads real Excel output with headers, sparse cells, date serials and no data from other sheets', async () => {
  const buffer = await writeExcelFile([
    { sheet: 'Pending', data: [
      headers.map((value) => ({ value })),
      [{ value: 'A&B' }, null, { value: 'USPS' }, { value: 'Ground' },
        { value: '000000123456789123456789' }, { type: Date, value: new Date('2026-12-16T00:00:00Z'), format: 'yyyy-mm-dd' }],
    ] },
    { sheet: 'Private', data: [[{ value: 'another vendor' }]] },
  ]).toBuffer();

  await expect(readTrackingXlsx(buffer)).resolves.toEqual([
    headers, ['A&B', '', 'USPS', 'Ground', '000000123456789123456789', '2026-12-16'],
  ]);
});

test('does not strip display-only leading zeros from formatted numeric identifiers', async () => {
  const buffer = await writeExcelFile([
    headers.map(value => ({ value })),
    [{ value: 'A' }, null, { value: 'FedEx' }, { value: 'FedEx Home Delivery' },
      { type: Number, value: 1234567890, format: '000000000000' }],
  ]).toBuffer();
  await expect(readTrackingXlsx(buffer)).rejects.toMatchObject(invalid);
});

test('uses workbook order, decodes rich text and retains empty cells', async () => {
  const buffer = workbook(`<row r="2">
    <c r="A2" t="s"><v>1</v></c><c r="B2"/><c r="C2" t="inlineStr"><is><t>USPS</t></is></c>
    <c r="E2" t="inlineStr"><is><r><t>000</t></r><r><t>987</t></r></is></c></row>`, {
    'xl/sharedStrings.xml': Buffer.from('<sst><si/><si><r><t>A&amp;B</t></r><r><t>&#x2D;1</t></r></si></sst>'),
  });
  await expect(readTrackingXlsx(buffer)).resolves.toEqual([['A&B-1', '', 'USPS', '', '000987', '']]);
});

test('respects 1904-based workbooks and ignores the time component', async () => {
  const buffer = workbook('<row><c r="F1"><v>44910.75</v></c></row>', {
    'xl/workbook.xml': Buffer.from('<workbook><workbookPr date1904="1"/><sheets><sheet r:id="rId2"/></sheets></workbook>'),
  });
  await expect(readTrackingXlsx(buffer)).resolves.toEqual([['', '', '', '', '', '2026-12-16']]);
});

test('a named five-column sheet keeps the date and tracking safeguards when vendor ID is omitted', async () => {
  const compact = (tracking) => writeExcelFile([
    headers.filter((_, i) => i !== 1).map((value) => ({ value })),
    [{ value: 'A' }, { value: 'USPS' }, { value: 'Ground' }, { value: tracking },
      { type: Date, value: new Date('2026-12-16T00:00:00Z'), format: 'yyyy-mm-dd' }],
  ]).toBuffer();
  const rows = await readTrackingXlsx(await compact('0001'));
  expect(rows[1]).toEqual(['A', 'USPS', 'Ground', '0001', '2026-12-16', '']);
  await expect(readTrackingXlsx(await compact(1234567890123456))).rejects.toMatchObject(invalid);
});

test.each([
  ['truncated cell', '<row><c r="E1"><v>123</v></row>'],
  ['invalid XML declaration', '<!DOCTYPE worksheet><row/>'],
  ['cached formula', '<row><c r="E1"><f>1+1</f><v>2</v></c></row>'],
  ['precision loss', '<row><c r="E1"><v>940012345678912345000</v></c></row>'],
  ['scientific notation', '<row><c r="E1"><v>9.4E+21</v></c></row>'],
  ['missing shared string', '<row><c r="E1" t="s"><v>3</v></c></row>'],
  ['duplicate column', '<row><c r="A1"/><c r="A1"/></row>'],
  ['oversize cell', '<row><c r="A1" t="inlineStr"><is><t>' + 'a'.repeat(4096) + '</t></is></c></row>'],
  ['out of range column', '<row><c r="XFD1"><v>1</v></c></row>'],
  ['too many rows', '<row><c><v>1</v></c></row>'.repeat(102)],
])('rejects %s', async (_, rows) => {
  await expect(readTrackingXlsx(workbook(rows))).rejects.toMatchObject(invalid);
});

test('rejects invalid and oversized ZIP inputs before returning data', async () => {
  for (const buffer of [
    Buffer.from('not a spreadsheet'),
    Buffer.alloc(2 * 1024 * 1024 + 1),
    workbook('<row/>', { 'xl/sharedStrings.xml': Buffer.alloc(9 * 1024 * 1024) }),
    workbook('<row/>', Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`extra${i}`, Buffer.alloc(0)]))),
  ]) {
    await expect(readTrackingXlsx(buffer)).rejects.toMatchObject(invalid);
  }
});
