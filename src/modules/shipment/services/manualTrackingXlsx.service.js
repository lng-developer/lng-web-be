const { buffer: readBuffer } = require('node:stream/consumers');
const { Parser } = require('htmlparser2');
const { fromBufferPromise } = require('yauzl');
const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');

const MIB = 1024 * 1024;
const MAX_CELL = 1024;

function invalid() {
  throw new AppError('Invalid tracking workbook. Use plain text for IDs and tracking numbers.',
    httpStatus.BAD_REQUEST, true, errorCodes.VALIDATION_ERROR);
}

function parseXml(xml, open, text, close) {
  const stack = [];
  let count = 0;
  const parser = new Parser({
    onattribute() {
      if (++count > 50000) invalid();
    },
    onprocessinginstruction(name) {
      if (name !== '?xml') invalid();
    },
    onopentag(name, attributes) {
      if (++count > 50000 || stack.length >= 32) invalid();
      const tag = name.split(':').pop();
      stack.push(tag);
      open(tag, attributes);
    },
    ontext(value) {
      if (!stack.includes('rPh')) text?.(stack.at(-1), value);
    },
    onclosetag(_, implied) {
      // The parser also synthesizes closing tags on truncated or mismatched input.
      if (implied && xml.slice(parser.endIndex - 1, parser.endIndex + 1) !== '/>') invalid();
      close?.(stack.pop());
    },
  }, { xmlMode: true });
  parser.end(xml);
}

function sharedStrings(xml) {
  const strings = [];
  let current = '';
  parseXml(xml, (tag) => {
    if (tag === 'si') current = '';
  }, (tag, value) => {
    if (tag === 't') current += value;
    if (current.length > MAX_CELL) invalid();
  }, (tag) => {
    if (tag === 'si') strings.push(current);
  });
  return strings;
}

function cellValue(value, type, column, strings, date1904) {
  if (!value || type === 'inlineStr' || type === 'str') return value;
  if (type === 's') {
    if (!/^\d+$/.test(value) || strings[Number(value)] === undefined) invalid();
    return strings[Number(value)];
  }
  if (type === 'd' && column === 5) return value.split('T')[0];
  if (type && type !== 'n') invalid();
  if (column === 5) {
    if (!/^\d{1,7}(?:\.\d+)?$/.test(value)) invalid();
    const days = Math.floor(Number(value));
    if (!date1904 && days === 60) invalid(); // Excel's fictitious 1900-02-29.
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
    return new Date(epoch + days * 86400000).toISOString().slice(0, 10);
  }
  // Numeric cells can hide leading zeroes or round long identifiers even in valid workbooks.
  if ([0, 1, 4].includes(column)) invalid();
  return value;
}

function worksheetRows(xml, strings, date1904) {
  const rows = [];
  let row;
  let column;
  let omitVendor = false;
  let type;
  let raw;
  parseXml(xml, (tag, attrs) => {
    if (tag === 'row') {
      if (row || rows.length >= 101) invalid();
      row = Array(6).fill('');
      column = -1;
    } else if (tag === 'c') {
      if (!row || raw !== undefined || (attrs.r && !/^[A-F][1-9]\d*$/.test(attrs.r))) invalid();
      const index = attrs.r ? attrs.r.charCodeAt(0) - 65 : column + 1;
      if (index <= column || index >= 6) invalid();
      column = index;
      type = attrs.t;
      raw = '';
    } else if (tag === 'f') invalid();
  }, (tag, value) => {
    if (raw === undefined || tag !== (type === 'inlineStr' ? 't' : 'v')) return;
    raw += value;
    if (raw.length > MAX_CELL) invalid();
  }, (tag) => {
    if (tag === 'c') {
      const field = omitVendor && column > 0 ? column + 1 : column;
      row[column] = cellValue(raw, type, field, strings, date1904);
      raw = undefined;
    } else if (tag === 'row') {
      if (!rows.length && row[0].trim().toLowerCase() === 'order id' && row[1].trim().toLowerCase() === 'carrier') {
        omitVendor = true;
      }
      rows.push(row);
      row = undefined;
    }
  });
  if (!rows.length) invalid();
  return rows;
}

async function readTrackingXlsx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > 2 * MIB) invalid();
  let zip;
  try {
    zip = await fromBufferPromise(buffer, { validateEntrySizes: true, strictFileNames: true });
    if (zip.entryCount > 128) invalid();
    const files = new Map();
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      total += entry.uncompressedSize;
      if (total > 8 * MIB || files.has(entry.fileName) || entry.isEncrypted()) invalid();
      files.set(entry.fileName, entry);
    }

    async function xml(name) {
      const entry = files.get(name);
      if (!entry) invalid();
      const stream = await zip.openReadStreamPromise(entry);
      return new TextDecoder('utf-8', { fatal: true }).decode(await readBuffer(stream));
    }

    let sheetId;
    let date1904 = false;
    parseXml(await xml('xl/workbook.xml'), (tag, attrs) => {
      if (tag === 'sheet') sheetId ??= attrs['r:id'];
      if (tag === 'workbookPr') date1904 = ['1', 'true'].includes(attrs.date1904);
    });
    let sheet;
    parseXml(await xml('xl/_rels/workbook.xml.rels'), (tag, attrs) => {
      if (tag !== 'Relationship' || attrs.Id !== sheetId) return;
      if (!sheetId || sheet || attrs.TargetMode === 'External') invalid();
      sheet = attrs.Target.startsWith('/') ? attrs.Target.slice(1) : 'xl/' + attrs.Target;
    });
    if (!sheet || !/^xl\/worksheets\/[^/]+\.xml$/.test(sheet)) invalid();
    const strings = files.has('xl/sharedStrings.xml') ? sharedStrings(await xml('xl/sharedStrings.xml')) : [];
    return worksheetRows(await xml(sheet), strings, date1904);
  } catch {
    invalid();
  } finally {
    zip?.close();
  }
}

module.exports = { readTrackingXlsx };
