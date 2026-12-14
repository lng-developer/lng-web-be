const { buildOrderCreatePayload, buildOrderUpdatePayload } = require('../../src/modules/order/services/orderImport.payloads');
const { computeAddressKey } = require('../../src/modules/order/repositories/addressValidationCache.repository');

const raw = { addressLine1: '100 Main Street', city: 'Dallas', postalCode: '75001', countryCode: 'US' };
const normalized = { ...raw, addressLine1: '100 Main St', postalCode: '75001-1234' };

test.each(['VALID', 'OVERRIDDEN'])('reimport keeps %s evidence and normalized address when unchanged', (status) => {
  const validation = { status, inputKey: computeAddressKey(raw) };
  const order = { shippingAddress: normalized, addressValidationStatus: status, externalData: { addressValidation: validation } };
  const dto = { source: 'MANUAL_EXCEL', shippingAddress: { ...raw, name: 'New recipient' }, externalData: { source: 'new' } };
  const { set } = buildOrderUpdatePayload(dto, new Date(), order);
  expect(set.shippingAddress).toMatchObject({ ...normalized, name: 'New recipient' });
  expect(set.externalData).toEqual({ source: 'new', addressValidation: validation });
  expect(set).not.toHaveProperty('addressValidationStatus');
});

test('changed apartment clears prior validation on reimport', () => {
  const order = { shippingAddress: raw, addressValidationStatus: 'VALID', externalData: { addressValidation: { status: 'VALID' } } };
  const dto = { source: 'MANUAL_EXCEL', shippingAddress: { ...raw, addressLine2: 'Apt 2' } };
  const { set } = buildOrderUpdatePayload(dto, new Date(), order);
  expect(set.addressValidationStatus).toBe('NOT_CHECKED');
  expect(set.shippingAddress).toEqual(dto.shippingAddress);
  expect(set.externalData?.addressValidation).toBeFalsy();
});

test('persists explicit imported payment state without changing internal order lifecycle', () => {
  const dto = { source: 'MANUAL_EXCEL', paymentStatus: 'PAID', externalStatus: 'Completed' };
  expect(buildOrderCreatePayload(dto, {}, new Date())).toMatchObject({ paymentStatus: 'PAID', externalStatus: 'Completed', status: 'IMPORTED' });
  expect(buildOrderUpdatePayload(dto, new Date()).set).toMatchObject({ paymentStatus: 'PAID' });
  expect(buildOrderUpdatePayload({ source: 'MANUAL_EXCEL' }, new Date()).set).not.toHaveProperty('paymentStatus');
});
