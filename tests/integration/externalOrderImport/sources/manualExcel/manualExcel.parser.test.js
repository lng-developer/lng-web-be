const { parseUploadedOrderReport } = require('../../../../../src/modules/integration/externalOrderImport/sources/manualExcel/manualExcel.parser');

describe('manualExcel.parser', () => {
  test('parses TSV report and preserves values as strings', () => {
    const result = parseUploadedOrderReport(
      Buffer.from('order-id\torder-item-id\tsku\n113-1\t000123456789012345\tSKU-1'),
      { originalFilename: 'orders.txt', mimeType: 'text/plain' },
    );

    expect(result.headers).toEqual(['order-id', 'order-item-id', 'sku']);
    expect(result.rows).toEqual([{ 'order-id': '113-1', 'order-item-id': '000123456789012345', sku: 'SKU-1' }]);
    expect(result.rowCount).toBe(1);
  });

  test('trims BOM from first header', () => {
    const result = parseUploadedOrderReport(Buffer.from('\uFEFForder-id\torder-item-id\n113-1\tITEM-1'), {
      originalFilename: 'orders.tsv',
      mimeType: 'text/tab-separated-values',
    });

    expect(result.headers[0]).toBe('order-id');
  });

  test('parses simple quoted CSV report', () => {
    const result = parseUploadedOrderReport(Buffer.from('order-id,product-name\n113-1,"Mug, Blue"'), {
      originalFilename: 'orders.csv',
      mimeType: 'text/csv',
    });

    expect(result.rows[0]['product-name']).toBe('Mug, Blue');
  });

  test('parses quoted CSV values that contain line breaks', () => {
    const result = parseUploadedOrderReport(
      Buffer.from('Order ID,Variations,SKU\n4101302696,"Custom:Dilenia & Milton \n20 Years",J2614'),
      { originalFilename: 'etsy.csv', mimeType: 'text/csv' },
    );

    expect(result.rowCount).toBe(1);
    expect(result.rows[0]).toEqual({
      'Order ID': '4101302696',
      Variations: 'Custom:Dilenia & Milton \n20 Years',
      SKU: 'J2614',
    });
  });

  test('preserves a literal quote in TSV delivery instructions and the following orders', () => {
    const result = parseUploadedOrderReport(Buffer.from([
      'order-id\torder-item-id\tdelivery-Instructions\tcustomized-url\tcustomized-page',
      'order-1\titem-1\tLeave by the 12" sign\tzip-1\tpage-1',
      'order-2\titem-2\t\tzip-2\tpage-2',
      'order-3\titem-3\t\tzip-3\tpage-3',
    ].join('\r\n')), { originalFilename: 'orders.txt' });

    expect(result.rowCount).toBe(3);
    expect(result.rows).toEqual([
      { 'order-id': 'order-1', 'order-item-id': 'item-1', 'delivery-Instructions': 'Leave by the 12" sign', 'customized-url': 'zip-1', 'customized-page': 'page-1' },
      { 'order-id': 'order-2', 'order-item-id': 'item-2', 'delivery-Instructions': '', 'customized-url': 'zip-2', 'customized-page': 'page-2' },
      { 'order-id': 'order-3', 'order-item-id': 'item-3', 'delivery-Instructions': '', 'customized-url': 'zip-3', 'customized-page': 'page-3' },
    ]);
  });

  test('parses quoted TSV cells with embedded tabs, newlines, and escaped quotes', () => {
    const result = parseUploadedOrderReport(
      Buffer.from('\uFEFF"order-id"\t"delivery-Instructions"\norder-1\t"Call ""A""\tthen\nring bell"'),
      { originalFilename: 'orders.tsv' },
    );

    expect(result.headers).toEqual(['order-id', 'delivery-Instructions']);
    expect(result.rows).toEqual([{ 'order-id': 'order-1', 'delivery-Instructions': 'Call "A"\tthen\nring bell' }]);
  });

  test('rejects unsupported file type', () => {
    expect(() => parseUploadedOrderReport(Buffer.from('x'), {
      originalFilename: 'orders.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })).toThrow('Unsupported file type');
  });
});
